/** Deck designer over HTTP and PostgreSQL. Runs only against portos_test. */
import { afterAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import express from '../lib/http/index.js';
import { randomUUID } from 'node:crypto';
import { checkHealth, ensureSchema, query, close } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { toPgJson } from '../lib/pgJson.js';
import deckRoutes from './decks.js';
import { applyCardGenerations, attachCardRender, markCardsRenderQueued, markCardRenderTerminal } from '../services/decks.js';
import { cardStatus } from '../lib/deckTemplates.js';
import * as mediaJobs from '../services/mediaJobQueue/index.js';
import { castDeckFromUniverse, generateDeckCardPrompts } from '../services/deckPrompts.js';

const { makeProxy, cleanup } = await vi.hoisted(async () => {
  const { mockPathsDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return mockPathsDataRoot({ prefix: 'portos-decks-db-' });
});
vi.mock('../lib/fileUtils.js', async (importOriginal) => makeProxy(await importOriginal()));
vi.mock('../services/deckPrompts.js', () => ({
  PROMPTS_PER_CALL: 16,
  castDeckFromUniverse: vi.fn(),
  generateDeckCardPrompts: vi.fn(),
}));
vi.mock('../lib/pgFileFacade.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, isFileBackend: () => false,
    createPgFileFacade: (options) => actual.createPgFileFacade({ ...options, isFile: () => false }) };
});

const health = await checkHealth().catch((error) => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('routes/decks.db.test', health.connected, health.error);
if (ready) await ensureSchema();
const ids = [];
afterAll(async () => {
  if (ready && ids.length) await query('DELETE FROM decks WHERE id = ANY($1::uuid[])', [ids]);
  await close();
  cleanup();
});
const app = express();
app.use(express.json());
app.use('/decks', deckRoutes);
app.use(errorMiddleware);
const get = (path = '') => request(app).get(`/decks${path}`);
const post = (path, body) => request(app).post(`/decks${path}`).send(body);
const patch = (path, body) => request(app).patch(`/decks${path}`).send(body);
const del = (path) => request(app).delete(`/decks${path}`);

const create = async (body) => {
  const saved = await post('', body);
  expect(saved.status).toBe(201);
  ids.push(saved.body.id);
  return saved.body;
};

const countSqlQueries = async (fn) => {
  const statements = [];
  const originalQuery = pg.Client.prototype.query;
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (config, ...rest) {
    const text = typeof config === 'string' ? config : config?.text;
    if (typeof text === 'string') statements.push(text.trim());
    return originalQuery.call(this, config, ...rest);
  });
  try {
    const result = await fn();
    return {
      result,
      statements,
      transactions: statements.filter((sql) => sql === 'BEGIN').length,
      nonTxQueries: statements.filter((sql) => !/^(BEGIN|COMMIT|ROLLBACK)\b/.test(sql)),
    };
  } finally {
    spy.mockRestore();
  }
};

describe.skipIf(!ready)('decks over HTTP and PostgreSQL', () => {
  it.each([false, true])('applies generated prompts after a concurrent card edit with overwrite=%s', async (overwrite) => {
    const deck = await create({ name: 'Example Deck', kind: 'tarot' });
    const [edited, empty] = deck.cards;
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    generateDeckCardPrompts.mockImplementationOnce(async ({ onChunk }) => {
      started.resolve();
      await release.promise;
      await onChunk([
        { cardId: edited.id, prompt: 'generated for edited card' },
        { cardId: empty.id, prompt: 'generated for empty card' },
      ]);
      return { llm: {} };
    });
    const pending = post(`/${deck.id}/generate-prompts`, {
      cardIds: [edited.id, empty.id], overwrite,
    }).then((response) => response);
    try {
      await Promise.race([started.promise, pending.then((response) => {
        throw new Error(`Generation returned ${response.status} before calling the model`);
      })]);
      expect((await patch(`/${deck.id}/cards/${edited.id}`, { prompt: 'saved while generating' })).status).toBe(200);
    } finally {
      release.resolve();
    }
    const result = await pending;
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ requested: 2, written: overwrite ? 2 : 1 });
    expect(result.body.deck.cards.find((card) => card.id === edited.id).prompt)
      .toBe(overwrite ? 'generated for edited card' : 'saved while generating');
    expect(result.body.deck.cards.find((card) => card.id === empty.id).prompt)
      .toBe('generated for empty card');
  });

  it('creates a tarot deck with its full roster and default layout, lists it with completion', async () => {
    const deck = await create({ name: 'Example Deck', kind: 'tarot' });
    expect(deck.cards).toHaveLength(79);
    expect(deck.layoutPrompt).toMatch(/tarot card/);
    expect(deck.cardOrientation).toBe('one-way');
    expect(deck.cardOrientationPrompt).toBeNull();
    expect(deck.completion).toMatchObject({ total: 79, prompted: 0, rendered: 0, percent: 0 });
    const fool = deck.cards.find((c) => c.key === 'major-0');
    expect(fool).toMatchObject({ name: '0 · The Fool', imageRefs: [] });
    expect(cardStatus(fool)).toBe('empty');
    const list = await get();
    expect(list.status).toBe(200);
    expect(list.body).toContainEqual(expect.objectContaining({ id: deck.id, kind: 'tarot', completion: expect.objectContaining({ total: 79 }) }));
  });

  it('rejects an unknown kind and a linked universe that does not exist', async () => {
    expect((await post('', { name: 'Bad', kind: 'uno' })).status).toBe(400);
    const missing = await post('', { name: 'Orphan', kind: 'playing', universeId: 'no-such-universe' });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('DECK_UNIVERSE_NOT_FOUND');
  });

  it('only patches links to existing universes and allows unlinking', async () => {
    const deck = await create({ name: 'Example linked deck', kind: 'playing' });
    const path = `/${deck.id}`;
    const universeId = randomUUID();
    const name = 'Example universe';
    await query('INSERT INTO universes (id, name, data) VALUES ($1, $2, $3)', [
      universeId, name, toPgJson({ id: universeId, name }),
    ]);
    try {
      const linked = await patch(path, { universeId });
      expect(linked.status).toBe(200);
      expect(linked.body.universeId).toBe(universeId);

      const refused = await patch(path, { universeId: randomUUID(), name: 'Refused name' });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('DECK_UNIVERSE_NOT_FOUND');
      expect((await get(path)).body).toMatchObject({ universeId, name: deck.name });

      const cleared = await patch(path, { universeId: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body.universeId).toBeNull();
    } finally {
      await query('DELETE FROM universes WHERE id = $1', [universeId]);
    }
  });

  it('patches the style guide + pins and per-card prompts, then reflects completion', async () => {
    const deck = await create({ name: 'Style Deck', kind: 'playing' });
    const styled = await patch(`/${deck.id}`, {
      styleNotes: 'Engraved, sepia, celestial.',
      influences: { embrace: ['copperplate engraving', '  aged paper  '], avoid: ['blurry'] },
      layoutPrompt: 'Full playing card',
      cardOrientation: 'one-way',
      cardOrientationPrompt: 'Keep both indices upright in this custom deck',
      imageMode: 'codex',
      imageModelId: 'gpt-image-2',
      promptLlm: { providerId: 'p1', model: 'm1', effort: 'high' },
    });
    expect(styled.status).toBe(200);
    expect(styled.body).toMatchObject({
      styleNotes: 'Engraved, sepia, celestial.',
      influences: { embrace: ['copperplate engraving', 'aged paper'], avoid: ['blurry'] },
      layoutPrompt: 'Full playing card',
      cardOrientation: 'one-way',
      cardOrientationPrompt: 'Keep both indices upright in this custom deck',
      imageMode: 'codex',
      imageModelId: 'gpt-image-2',
      promptLlm: { providerId: 'p1', model: 'm1', effort: 'high' },
    });
    // Clearing the pin: key present with null.
    expect((await patch(`/${deck.id}`, { imageMode: null, imageModelId: null })).body).toMatchObject({ imageMode: null, imageModelId: null });
    expect((await patch(`/${deck.id}`, { cardOrientationPrompt: null })).body.cardOrientationPrompt).toBeNull();
    expect((await patch(`/${deck.id}`, { bogus: 1 })).status).toBe(400);
    expect((await get('/not-a-uuid')).status).toBe(400);

    const ace = deck.cards.find((c) => c.key === 'spades-A');
    const edited = await patch(`/${deck.id}/cards/${ace.id}`, { prompt: 'one great ornate spade', negativePrompt: 'text' });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ key: 'spades-A', prompt: 'one great ornate spade', negativePrompt: 'text' });
    expect(cardStatus(edited.body)).toBe('prompted');
    expect((await get(`/${deck.id}`)).body.completion).toMatchObject({ prompted: 1, rendered: 0 });
    expect((await patch(`/${deck.id}/cards/${randomUUID()}`, { prompt: 'x' })).status).toBe(404);
  });

  it('files a completed render onto the card, ignores a stale terminal event, and lets the drawer curate the history', async () => {
    const deck = await create({ name: 'Render Deck', kind: 'playing' });
    const card = deck.cards.find((c) => c.key === 'hearts-Q');
    await patch(`/${deck.id}/cards/${card.id}`, { prompt: 'a queen' });
    await markCardsRenderQueued(deck.id, [{ cardId: card.id, render: { jobId: 'job-1', status: 'queued', queuedAt: new Date().toISOString() } }]);
    const readCard = async () => (await get(`/${deck.id}`)).body.cards.find((c) => c.id === card.id);
    // job-1 is not in the media queue. A detail read treats that as interrupted
    // unless the job is still queued or running.
    const live = vi.spyOn(mediaJobs, 'getJob').mockImplementation((jobId) => (
      jobId === 'job-1' ? { id: jobId, status: 'queued' } : null
    ));
    try {
      expect(cardStatus(await readCard())).toBe('queued');
    } finally {
      live.mockRestore();
    }

    // A failure event for a superseded job must not flip the card.
    expect(await markCardRenderTerminal(deck.id, card.id, { jobId: 'job-0', status: 'failed' })).toBeNull();
    const stillQueued = vi.spyOn(mediaJobs, 'getJob').mockImplementation((jobId) => (
      jobId === 'job-1' ? { id: jobId, status: 'queued' } : null
    ));
    try {
      expect(cardStatus(await readCard())).toBe('queued');
    } finally {
      stillQueued.mockRestore();
    }

    const attached = await attachCardRender({ deckId: deck.id, cardId: card.id, filename: 'job-1.png', jobId: 'job-1' });
    expect(attached).toMatchObject({ imageRefs: ['job-1.png'], primaryImageRef: 'job-1.png' });
    expect(cardStatus(attached)).toBe('rendered');
    // A queued stamp that lands AFTER the hook filed the same job must not regress it.
    await markCardsRenderQueued(deck.id, [{ cardId: card.id, render: { jobId: 'job-1', status: 'queued' } }]);
    expect(cardStatus(await readCard())).toBe('rendered');
    const again = await attachCardRender({ deckId: deck.id, cardId: card.id, filename: 'job-2.png', jobId: 'job-2' });
    expect(again).toMatchObject({ imageRefs: ['job-1.png', 'job-2.png'], primaryImageRef: 'job-2.png' });
    expect((await get(`/${deck.id}`)).body.completion).toMatchObject({ rendered: 1, inFlight: 0 });

    // Drawer: pick the older render as primary, then drop it — primary falls back.
    expect((await patch(`/${deck.id}/cards/${card.id}`, { primaryImageRef: 'job-1.png' })).body.primaryImageRef).toBe('job-1.png');
    const curated = await patch(`/${deck.id}/cards/${card.id}`, { imageRefs: ['job-2.png'] });
    expect(curated.body).toMatchObject({ imageRefs: ['job-2.png'], primaryImageRef: null });
    expect(cardStatus(curated.body)).toBe('rendered');
    // A card that vanished returns null rather than throwing from the hook.
    expect(await attachCardRender({ deckId: deck.id, cardId: randomUUID(), filename: 'x.png', jobId: 'j' })).toBeNull();
  });

  it('fails a card whose render job the queue no longer knows without moving the deck clock', async () => {
    const deck = await create({ name: 'Interrupted Deck', kind: 'playing' });
    const card = deck.cards.find((c) => c.key === 'spades-K');
    await patch(`/${deck.id}/cards/${card.id}`, { prompt: 'a king' });
    const before = (await get(`/${deck.id}`)).body;
    const beforeCard = before.cards.find((c) => c.id === card.id);
    await markCardsRenderQueued(deck.id, [{ cardId: card.id, render: { jobId: 'job-dead', status: 'queued', queuedAt: '2026-01-01T00:00:00.000Z' } }]);
    const read = await get(`/${deck.id}`);
    const healed = read.body.cards.find((c) => c.id === card.id);
    expect(healed.render).toMatchObject({ jobId: 'job-dead', status: 'failed', error: expect.stringContaining('no longer exists') });
    expect(cardStatus(healed)).toBe('failed');
    expect(read.body.updatedAt).toBe(before.updatedAt);
    expect(healed.updatedAt).toBe(beforeCard.updatedAt);
    expect(cardStatus((await get(`/${deck.id}`)).body.cards.find((c) => c.id === card.id))).toBe('failed');
  });

  it('fails a queued card that never received a job id', async () => {
    const deck = await create({ name: 'Unstamped Deck', kind: 'playing' });
    const card = deck.cards.find((c) => c.key === 'clubs-A');
    await query(
      `UPDATE deck_cards SET definition = jsonb_set(COALESCE(definition, '{}'::jsonb), '{render}', $2::jsonb) WHERE id = $1`,
      [card.id, JSON.stringify({ status: 'queued', queuedAt: '2026-01-01T00:00:00.000Z' })],
    );
    const healed = (await get(`/${deck.id}`)).body.cards.find((c) => c.id === card.id);
    expect(healed.render).toMatchObject({ status: 'failed', error: expect.stringContaining('no longer exists') });
    expect(healed.render.jobId ?? null).toBeNull();
  });

  it('adds a sample with an adopted style guide in one write, removes it, and cascades on delete', async () => {
    const deck = await create({ name: 'Sample Deck', kind: 'tarot' });
    const sample = { id: 'deck-sample-1', title: 'Poster', prompt: 'a lighthouse poster', imageRef: 'upload-1.png' };
    const adopted = await post(`/${deck.id}/samples`, {
      sample,
      adopt: { styleNotes: 'From the poster.', influences: { embrace: ['art deco'], avoid: [] }, layoutPrompt: 'Framed' },
    });
    expect(adopted.status).toBe(200);
    expect(adopted.body).toMatchObject({ styleNotes: 'From the poster.', influences: { embrace: ['art deco'], avoid: [] }, layoutPrompt: 'Framed' });
    expect(adopted.body.samples).toHaveLength(1);
    expect(adopted.body.samples[0]).toMatchObject({ id: 'deck-sample-1', imageRef: 'upload-1.png' });
    // Idempotent on id — a re-sent add doesn't duplicate.
    expect((await post(`/${deck.id}/samples`, { sample })).body.samples).toHaveLength(1);
    expect((await del(`/${deck.id}/samples/deck-sample-1`)).body.samples).toHaveLength(0);

    // A delete tombstones the deck so the deletion can reach subscribed peers
    // (#decks federation). It reads as gone, and a second delete 404s — but the
    // card rows survive until the tombstone GC hard-removes the deck, which is
    // what lets a conflict-journal restore bring the roster back. The cascade
    // itself is covered by `services/decksSync.db.test.js`.
    expect((await del(`/${deck.id}`)).status).toBe(200);
    expect((await get(`/${deck.id}`)).status).toBe(404);
    expect((await get('')).body.some((d) => d.id === deck.id)).toBe(false);
    const { rows } = await query('SELECT deleted, deleted_at FROM decks WHERE id = $1', [deck.id]);
    expect(rows[0]).toMatchObject({ deleted: true });
    expect(rows[0].deleted_at).toBeTruthy();
    expect((await del(`/${deck.id}`)).status).toBe(404);
  });

  it('batches bulk universe casting and multi-card prompt chunks with constant SQL queries and transactions', async () => {
    const universeId = randomUUID();
    const universeName = 'Batch Test Universe';
    await query('INSERT INTO universes (id, name, data) VALUES ($1, $2, $3)', [
      universeId, universeName, toPgJson({ id: universeId, name: universeName, characters: [] }),
    ]);
    try {
      const deck = await create({ name: 'Cast & Prompt Deck', kind: 'playing', universeId });
      const [alreadyCast, ...rest] = deck.cards;
      const castTargets = rest.slice(0, 11);
      const promptTargets = rest.slice(0, 10);
      const keptRef = { kind: 'character', id: 'c-kept', name: 'Kept Hero' };
      expect((await patch(`/${deck.id}/cards/${alreadyCast.id}`, { canonRef: keptRef })).status).toBe(200);

      castDeckFromUniverse.mockResolvedValueOnce({
        assignments: [
          { cardId: alreadyCast.id, canonRef: { kind: 'character', id: 'c-other', name: 'Ignored' } },
          ...castTargets.map((card, i) => ({
            cardId: card.id,
            canonRef: { kind: 'character', id: `c-${i}`, name: `Character ${i}` },
          })),
        ],
        llm: {},
      });
      generateDeckCardPrompts.mockImplementationOnce(async ({ onChunk }) => {
        await onChunk(promptTargets.map((card, i) => ({ cardId: card.id, prompt: `  prompt ${i}  ` })));
        return { llm: {} };
      });

      const observed = await countSqlQueries(() => post(`/${deck.id}/generate-prompts`, {
        cardIds: promptTargets.map((card) => card.id),
        cast: true,
        overwrite: false,
      }));

      expect(observed.result.status).toBe(200);
      expect(observed.result.body).toMatchObject({ requested: 10, written: 10, cast: 12 });
      expect(observed.transactions).toBe(2);
      const cardUpdates = observed.nonTxQueries.filter((sql) => /^UPDATE deck_cards\b/i.test(sql));
      expect(cardUpdates).toHaveLength(2);
      expect(observed.nonTxQueries.filter((sql) => /^UPDATE decks\b/i.test(sql))).toHaveLength(2);

      const saved = observed.result.body.deck;
      expect(saved.cards.find((card) => card.id === alreadyCast.id).canonRef).toEqual(keptRef);
      for (const [i, card] of castTargets.entries()) {
        expect(saved.cards.find((c) => c.id === card.id).canonRef).toEqual({
          kind: 'character', id: `c-${i}`, name: `Character ${i}`,
        });
      }
      for (const [i, card] of promptTargets.entries()) {
        expect(saved.cards.find((c) => c.id === card.id).prompt).toBe(`prompt ${i}`);
      }
      const { rows: rawCards } = await query(
        'SELECT definition->>\'promptSource\' AS prompt_source FROM deck_cards WHERE id = ANY($1::uuid[])',
        [promptTargets.map((card) => card.id)],
      );
      expect(rawCards).toHaveLength(10);
      expect(rawCards.every((row) => row.prompt_source === 'generated')).toBe(true);
    } finally {
      await query('DELETE FROM universes WHERE id = $1', [universeId]);
    }
  });

  it('batches applyCardGenerations with overwrite=false/true, deduplication, unknown cards, empty input, and deleted decks', async () => {
    const deck = await create({ name: 'Apply Batch Deck', kind: 'playing' });
    const [existingA, existingB, ...emptyCards] = deck.cards;
    const targets = emptyCards.slice(0, 8);
    expect((await patch(`/${deck.id}/cards/${existingA.id}`, { prompt: 'manual A' })).status).toBe(200);
    expect((await patch(`/${deck.id}/cards/${existingB.id}`, { prompt: 'manual B' })).status).toBe(200);

    // Empty entries short-circuit with zero queries and zero transactions.
    const emptyRun = await countSqlQueries(() => applyCardGenerations(deck.id, []));
    expect(emptyRun.result).toBe(0);
    expect(emptyRun.transactions).toBe(0);
    expect(emptyRun.nonTxQueries).toHaveLength(0);

    // Fill-only batch: skips the 2 existing prompts, deduplicates duplicate cardId, ignores unknown cardId.
    const fillEntries = [
      { cardId: existingA.id, prompt: 'ignored A' },
      { cardId: existingB.id, prompt: 'ignored B' },
      ...targets.map((card, i) => ({ cardId: card.id, prompt: `  filled ${i}  ` })),
      { cardId: targets[0].id, prompt: 'duplicate ignored on fill-only', canonRef: { kind: 'place', id: 'p0', name: 'Place 0' } },
      { cardId: randomUUID(), prompt: 'unknown card' },
    ];
    const fillRun = await countSqlQueries(() => applyCardGenerations(deck.id, fillEntries, { overwrite: false }));
    expect(fillRun.result).toBe(8);
    expect(fillRun.transactions).toBe(1);
    expect(fillRun.nonTxQueries).toHaveLength(3);

    const afterFill = (await get(`/${deck.id}`)).body;
    expect(afterFill.cards.find((c) => c.id === existingA.id).prompt).toBe('manual A');
    expect(afterFill.cards.find((c) => c.id === existingB.id).prompt).toBe('manual B');
    expect(afterFill.cards.find((c) => c.id === targets[0].id)).toMatchObject({
      prompt: 'filled 0',
      canonRef: { kind: 'place', id: 'p0', name: 'Place 0' },
    });
    for (let i = 1; i < targets.length; i += 1) {
      expect(afterFill.cards.find((c) => c.id === targets[i].id).prompt).toBe(`filled ${i}`);
    }

    // Overwrite batch: rewrites all 10 cards in one transaction and 3 SQL statements.
    const overwriteCards = [existingA, existingB, ...targets];
    const overwriteRun = await countSqlQueries(() => applyCardGenerations(
      deck.id,
      [
        ...overwriteCards.map((card, i) => ({ cardId: card.id, prompt: `rewritten ${i}` })),
        { cardId: existingA.id, prompt: '  rewritten final A  ' },
      ],
      { overwrite: true },
    ));
    expect(overwriteRun.result).toBe(10);
    expect(overwriteRun.transactions).toBe(1);
    expect(overwriteRun.nonTxQueries).toHaveLength(3);

    const afterOverwrite = (await get(`/${deck.id}`)).body;
    expect(afterOverwrite.cards.find((c) => c.id === existingA.id).prompt).toBe('rewritten final A');
    expect(afterOverwrite.cards.find((c) => c.id === existingB.id).prompt).toBe('rewritten 1');

    // Deleted deck returns 0 without throwing or updating cards.
    expect((await del(`/${deck.id}`)).status).toBe(200);
    const deletedRun = await countSqlQueries(() => applyCardGenerations(
      deck.id,
      [{ cardId: existingA.id, prompt: 'should not write' }],
      { overwrite: true },
    ));
    expect(deletedRun.result).toBe(0);
    expect(deletedRun.transactions).toBe(1);
    expect(deletedRun.nonTxQueries).toHaveLength(1);
  });

  it('batches multi-card render reconciliation into one UNNEST update without moving clocks', async () => {
    const deck = await create({ name: 'Multi Reconcile Deck', kind: 'playing' });
    const deadCards = deck.cards.slice(0, 10);
    const unstampedCard = deck.cards[10];
    const liveCard = deck.cards[11];

    const before = (await get(`/${deck.id}`)).body;
    const beforeCardTimes = new Map(before.cards.map((card) => [card.id, card.updatedAt]));

    await markCardsRenderQueued(deck.id, [
      ...deadCards.map((card, i) => ({
        cardId: card.id,
        render: { jobId: `job-dead-${i}`, status: 'queued', queuedAt: '2026-01-01T00:00:00.000Z' },
      })),
      {
        cardId: liveCard.id,
        render: { jobId: 'job-live', status: 'queued', queuedAt: '2026-01-01T00:00:00.000Z' },
      },
    ]);
    await query(
      `UPDATE deck_cards SET definition = jsonb_set(COALESCE(definition, '{}'::jsonb), '{render}', $2::jsonb) WHERE id = $1`,
      [unstampedCard.id, JSON.stringify({ status: 'queued', queuedAt: '2026-01-01T00:00:00.000Z' })],
    );

    const liveSpy = vi.spyOn(mediaJobs, 'getJob').mockImplementation((jobId) => (
      jobId === 'job-live' ? { id: jobId, status: 'queued' } : null
    ));
    try {
      const observed = await countSqlQueries(() => get(`/${deck.id}`));
      expect(observed.result.status).toBe(200);
      expect(observed.transactions).toBe(0);
      const cardUpdates = observed.nonTxQueries.filter((sql) => /^UPDATE deck_cards\b/i.test(sql));
      expect(cardUpdates).toHaveLength(1);
      expect(observed.nonTxQueries).toHaveLength(4);

      const healedDeck = observed.result.body;
      expect(healedDeck.updatedAt).toBe(before.updatedAt);
      for (const [i, card] of deadCards.entries()) {
        const healed = healedDeck.cards.find((c) => c.id === card.id);
        expect(healed.render).toMatchObject({
          jobId: `job-dead-${i}`,
          status: 'failed',
          error: expect.stringContaining('no longer exists'),
        });
        expect(healed.updatedAt).toBe(beforeCardTimes.get(card.id));
      }
      const healedUnstamped = healedDeck.cards.find((c) => c.id === unstampedCard.id);
      expect(healedUnstamped.render).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('no longer exists'),
      });
      expect(healedUnstamped.updatedAt).toBe(beforeCardTimes.get(unstampedCard.id));

      const stillLive = healedDeck.cards.find((c) => c.id === liveCard.id);
      expect(stillLive.render).toMatchObject({ jobId: 'job-live', status: 'queued' });
      expect(cardStatus(stillLive)).toBe('queued');
    } finally {
      liveSpy.mockRestore();
    }
  });
});
