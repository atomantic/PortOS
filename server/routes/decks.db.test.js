/** Deck designer over HTTP and PostgreSQL. Runs only against portos_test. */
import { afterAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { randomUUID } from 'node:crypto';
import { checkHealth, ensureSchema, query, close } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { toPgJson } from '../lib/pgJson.js';
import deckRoutes from './decks.js';
import { attachCardRender, markCardsRenderQueued, markCardRenderTerminal } from '../services/decks.js';
import { cardStatus } from '../lib/deckTemplates.js';
import * as mediaJobs from '../services/mediaJobQueue/index.js';
import { generateDeckCardPrompts } from '../services/deckPrompts.js';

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
});
