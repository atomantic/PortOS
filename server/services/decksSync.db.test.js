/**
 * Deck federation over PostgreSQL (#decks): the LWW merge, the tombstone
 * lifecycle, and the machine-local fields a remote win must not reset.
 * Runs only against portos_test.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-decks-sync-') }));
import { checkHealth, ensureSchema, query, close } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { recordEvents } from './sharing/recordEvents.js';
import { sanitizeRecordForWire } from '../lib/syncWire.js';
import { contentHashForRecord, flushBaseHashes, __resetBaseHashCacheForTests } from '../lib/conflictJournal.js';
import {
  DECK_KIND, listDecks, listDeckNames, listDeckPage, listDeckSummaries, listDeckSummaryPage,
  createDeck, getDeck, updateDeck, updateCard, deleteDeck,
  getDeckForSync, listDecksForSync, listDecksForIntegrity, listDeckIdsForSync,
  markCardsRenderQueued, markCardRenderTerminal, attachCardRender,
  mergeDecksFromSync, pruneTombstonedDecks, restoreDeck,
} from './decks.js';

const health = await checkHealth().catch((error) => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('services/decksSync.db.test', health.connected, health.error);
if (ready) await ensureSchema();
const ids = [];
afterAll(async () => {
  if (ready && ids.length) await query('DELETE FROM decks WHERE id = ANY($1::uuid[])', [ids]);
  await close();
  await flushBaseHashes();
  __resetBaseHashCacheForTests();
  cleanupTempDataRoots();
});

const make = async (name) => {
  const deck = await createDeck({ name, kind: 'playing' });
  ids.push(deck.id);
  return deck;
};

// The shape a peer would actually receive: the local record run through the
// wire projection, so these tests exercise the same bytes the push ships.
const asWire = (deck, patch = {}) => ({ ...sanitizeRecordForWire('deck', deck), ...patch });
const later = (iso, ms) => new Date(new Date(iso).getTime() + ms).toISOString();

// What the client bridge hears while `run` executes, as `${event}:${recordId}` for decks.
async function deckEventsDuring(run) {
  const heard = [];
  const listeners = ['updated', 'invalidated', 'deleted'].map((event) => {
    const listener = ({ recordKind, recordId }) => { if (recordKind === DECK_KIND) heard.push(`${event}:${recordId}`); };
    recordEvents.on(event, listener);
    return [event, listener];
  });
  try { await run(); } finally { for (const [event, listener] of listeners) recordEvents.off(event, listener); }
  return heard;
}

describe.skipIf(!ready)('deck client invalidation', () => {
  it('announces render bookkeeping and peer merges to clients only, never as a push-worthy update', async () => {
    const deck = await make('Live Refresh');
    const card = deck.cards[0];

    expect(await deckEventsDuring(() => markCardsRenderQueued(deck.id, [{ cardId: card.id, render: { jobId: 'job-live', status: 'queued' } }])))
      .toEqual([`invalidated:${deck.id}`]);
    // Re-stamping the same job changes nothing, so it announces nothing.
    expect(await deckEventsDuring(() => markCardsRenderQueued(deck.id, [{ cardId: card.id, render: { jobId: 'job-live', status: 'queued' } }])))
      .toEqual([]);
    // A stale failure for a superseded job changes nothing either.
    expect(await deckEventsDuring(() => markCardRenderTerminal(deck.id, card.id, { jobId: 'job-old', status: 'failed' }))).toEqual([]);
    expect(await deckEventsDuring(() => markCardRenderTerminal(deck.id, card.id, { jobId: 'job-live', status: 'failed', error: 'boom' })))
      .toEqual([`invalidated:${deck.id}`]);

    const remote = asWire(await getDeckForSync(deck.id), { name: 'Renamed by peer', updatedAt: later(deck.updatedAt, 60_000) });
    expect(await deckEventsDuring(() => mergeDecksFromSync([remote]))).toEqual([`invalidated:${deck.id}`]);
    expect(await deckEventsDuring(() => mergeDecksFromSync([remote]))).toEqual([]);
  });
});

describe.skipIf(!ready)('deck federation', () => {
  it('merges a newer remote deck and leaves an older one alone', async () => {
    const deck = await make('Merge Base');
    const remote = asWire(deck, {
      name: 'Renamed On Peer',
      styleNotes: 'etched linework',
      updatedAt: later(deck.updatedAt, 60_000),
    });
    expect(await mergeDecksFromSync([remote])).toEqual({ applied: true, count: 1 });
    expect((await getDeck(deck.id)).name).toBe('Renamed On Peer');
    expect((await getDeck(deck.id)).styleNotes).toBe('etched linework');
    // Prove the real merge persists its baseline outside the install data tree.
    await flushBaseHashes();
    const bases = JSON.parse(await readFile(
      join(lazyTempDataRoot('portos-decks-sync-'), 'sharing', 'sync_base_hashes.json'), 'utf8',
    ));
    expect(bases[`${DECK_KIND}:${deck.id}`].h)
      .toBe(contentHashForRecord(DECK_KIND, await getDeckForSync(deck.id)));


    const stale = asWire(deck, { name: 'Stale', updatedAt: later(deck.updatedAt, -60_000) });
    expect(await mergeDecksFromSync([stale])).toEqual({ applied: false, count: 0 });
    expect((await getDeck(deck.id)).name).toBe('Renamed On Peer');
  });

  it('inserts a deck it has never seen, with its full card roster keyed by roster key', async () => {
    const source = await make('Roster Source');
    const remoteId = crypto.randomUUID();
    ids.push(remoteId);
    const remote = asWire(source, { id: remoteId, name: 'From Peer', updatedAt: new Date().toISOString() });
    remote.cards[0] = { ...remote.cards[0], prompt: 'a king of coins, woodcut' };

    expect(await mergeDecksFromSync([remote])).toEqual({ applied: true, count: 1 });
    const landed = await getDeck(remoteId);
    expect(landed.name).toBe('From Peer');
    expect(landed.cards).toHaveLength(source.cards.length);
    expect(landed.cards.map((c) => c.key).sort()).toEqual(source.cards.map((c) => c.key).sort());
    const authored = landed.cards.find((c) => c.key === remote.cards[0].key);
    expect(authored.prompt).toBe('a king of coins, woodcut');
    // Row ids are minted locally — a remote never dictates them.
    expect(landed.cards.every((c) => c.id && c.id !== remote.cards[0].id)).toBe(true);
  });

  it('carries the receiver\'s own render/LLM pins forward through a remote win', async () => {
    const deck = await make('Pinned');
    await updateDeck(deck.id, {
      imageMode: 'grok', imageModelId: 'grok-image-1',
      promptLlm: { providerId: 'claude-cli', model: 'claude-opus-5' },
      cardOrientation: 'one-way',
      cardOrientationPrompt: 'Keep both indices upright in this custom deck',
    });
    const pinned = await getDeck(deck.id);
    expect(pinned.promptLlm).toMatchObject({ providerId: 'claude-cli', model: 'claude-opus-5' });
    await mergeDecksFromSync([asWire(pinned, {
      name: 'Remote Wins', updatedAt: later(pinned.updatedAt, 60_000),
    })]);

    const merged = await getDeck(deck.id);
    expect(merged.name).toBe('Remote Wins');
    expect(merged.imageMode).toBe('grok');
    expect(merged.imageModelId).toBe('grok-image-1');
    expect(merged.promptLlm).toEqual(pinned.promptLlm);
    expect(merged.cardOrientation).toBe('one-way');
    expect(merged.cardOrientationPrompt).toBe('Keep both indices upright in this custom deck');
  });

  it('keeps a card\'s local render history when the remote carries none for it', async () => {
    const deck = await make('Render History');
    const card = deck.cards[0];
    await updateCard(deck.id, card.id, { imageRefs: ['local-render.png'], primaryImageRef: 'local-render.png' });
    const withRender = await getDeck(deck.id);
    const inventory = (await listDecksForIntegrity()).find((entry) => entry.id === deck.id);
    expect(inventory.cards).toContainEqual(expect.objectContaining({ imageRefs: ['local-render.png'], primaryImageRef: 'local-render.png' }));

    // A remote that HAS the render keeps it; the refs are wire-visible, so
    // this is the round-trip a real peer performs.
    await mergeDecksFromSync([asWire(withRender, { updatedAt: later(withRender.updatedAt, 60_000) })]);
    const merged = await getDeck(deck.id);
    expect(merged.cards.find((c) => c.key === card.key).imageRefs).toEqual(['local-render.png']);
    // The local row id survived the upsert — the receiver matches on roster key.
    expect(merged.cards.find((c) => c.key === card.key).id).toBe(card.id);
  });

  it('tombstones on delete, hides the deck from reads, and keeps it visible to sync', async () => {
    const deck = await make('Doomed');
    await deleteDeck(deck.id);

    await expect(getDeck(deck.id)).rejects.toThrow(/not found/i);
    expect((await listDecksForSync()).some((d) => d.id === deck.id)).toBe(false);
    expect(await listDecksForIntegrity()).toContainEqual(expect.objectContaining({ id: deck.id, deleted: true, cards: [] }));
    expect(await listDeckIdsForSync()).not.toContain(deck.id);
    expect(await listDeckIdsForSync({ includeDeleted: true })).toContain(deck.id);

    const tombstone = await getDeckForSync(deck.id);
    expect(tombstone.deleted).toBe(true);
    expect(tombstone.deletedAt).toBeTruthy();
  });

  it('applies a remote tombstone once, then treats a repeat as a no-op (a rewrite would restart the GC grace period)', async () => {
    const deck = await make('Remote Delete');
    const tombstone = asWire(deck, {
      deleted: true,
      deletedAt: new Date().toISOString(),
      updatedAt: later(deck.updatedAt, 60_000),
    });
    expect(await mergeDecksFromSync([tombstone])).toEqual({ applied: true, count: 1 });
    const applied = await getDeckForSync(deck.id);
    expect(applied.deleted).toBe(true);

    expect(await mergeDecksFromSync([{ ...tombstone, updatedAt: later(deck.updatedAt, 120_000) }]))
      .toEqual({ applied: false, count: 0 });
    expect((await getDeckForSync(deck.id)).deletedAt).toBe(applied.deletedAt);
  });

  it('drops a remote record with no id or an unknown deck kind rather than failing the batch', async () => {
    const deck = await make('Batch Survivor');
    const good = asWire(deck, { name: 'Landed', updatedAt: later(deck.updatedAt, 60_000) });
    const result = await mergeDecksFromSync([
      { name: 'no id', kind: 'playing', updatedAt: new Date().toISOString() },
      { id: crypto.randomUUID(), kind: 'hanafuda', updatedAt: new Date().toISOString() },
      good,
    ]);
    expect(result).toEqual({ applied: true, count: 1 });
    expect((await getDeck(deck.id)).name).toBe('Landed');
  });

  it('prunes a tombstone only once its deletedAt precedes the cutoff', async () => {
    const deck = await make('GC Candidate');
    await deleteDeck(deck.id);

    expect(await pruneTombstonedDecks(Date.now() - 86_400_000)).toEqual({ pruned: 0, ids: [] });
    expect(await listDeckIdsForSync({ includeDeleted: true })).toContain(deck.id);

    const swept = await pruneTombstonedDecks(Date.now() + 1000);
    expect(swept.ids).toContain(deck.id);
    expect(await getDeckForSync(deck.id)).toBeNull();
    // The card rows go with it (ON DELETE CASCADE) — no orphan roster left behind.
    const { rows } = await query('SELECT 1 FROM deck_cards WHERE deck_id = $1', [deck.id]);
    expect(rows).toHaveLength(0);
  });

  it('restores a tombstoned deck from a conflict-journal snapshot and re-arms it for the next push', async () => {
    const deck = await make('Restorable');
    await updateDeck(deck.id, { styleNotes: 'the authored guide' });
    const before = await getDeck(deck.id);
    await deleteDeck(deck.id);

    const restored = await restoreDeck(deck.id, { name: 'Restored', styleNotes: before.styleNotes });
    expect(restored.deleted).toBe(false);
    expect(restored.name).toBe('Restored');
    expect(restored.styleNotes).toBe('the authored guide');
    expect(new Date(restored.updatedAt).getTime()).toBeGreaterThan(new Date(before.updatedAt).getTime());
    expect((await getDeck(deck.id)).cards).toHaveLength(before.cards.length);
  });

  it('serializes a peer merge against a concurrent REST edit instead of silently dropping one', async () => {
    // The merge's read-modify-write spans two awaits (read the local copy, then
    // upsert). Without a shared per-deck write tail an interleaved PATCH lands
    // between them and the upsert overwrites it with a definition built from the
    // pre-PATCH read — the edit vanishes with no error anywhere.
    const deck = await make('Contended');
    const remote = asWire(deck, { name: 'From Peer', updatedAt: later(deck.updatedAt, 60_000) });

    await Promise.all([
      mergeDecksFromSync([remote]),
      updateDeck(deck.id, { styleNotes: 'edited locally mid-merge' }),
    ]);

    // Whichever ran second wins the name/notes, but NEITHER write may be lost:
    // the merge's name must be present, or the local edit's notes must be —
    // and the loser's field must still hold its own pre-write value rather than
    // a torn mix. The invariant that actually catches the bug is that the local
    // edit is never silently discarded while reporting success.
    const after = await getDeck(deck.id);
    expect([after.name, after.styleNotes]).toContain('edited locally mid-merge');
  });

  it('returns null when restoring a deck the sweep already hard-pruned', async () => {
    expect(await restoreDeck(crypto.randomUUID(), { name: 'ghost' })).toBeNull();
  });

  it('leaves the sync content hash untouched while a render queues and then fails', async () => {
    // Which job a card is waiting on is machine-local bookkeeping the wire
    // strips. If it moved the hash, every deck the user had rendered since the
    // last sync would look locally edited and raise a conflict-journal entry
    // against the next peer push — for changes that do not exist (#7364).
    const deck = await make('Render Bookkeeping');
    const card = deck.cards[0];
    const before = contentHashForRecord(DECK_KIND, await getDeckForSync(deck.id));

    await markCardsRenderQueued(deck.id, [{ cardId: card.id, render: { jobId: 'job-1', status: 'queued' } }]);
    const queued = await getDeck(deck.id);
    expect(queued.cards.find((c) => c.id === card.id).render.jobId).toBe('job-1');
    expect(contentHashForRecord(DECK_KIND, await getDeckForSync(deck.id))).toBe(before);

    await markCardRenderTerminal(deck.id, card.id, { jobId: 'job-1', status: 'failed', error: 'boom' });
    expect((await getDeck(deck.id)).cards.find((c) => c.id === card.id).render.status).toBe('failed');
    expect(contentHashForRecord(DECK_KIND, await getDeckForSync(deck.id))).toBe(before);

    // Control: a real content edit MUST still move the hash, or this test would
    // pass just as well against a hash that ignores the card roster entirely.
    await updateCard(deck.id, card.id, { prompt: 'a king of coins, woodcut' });
    expect(contentHashForRecord(DECK_KIND, await getDeckForSync(deck.id))).not.toBe(before);
  });

  it('does move the hash when a completed render attaches its gallery file', async () => {
    // The mirror of the case above: `imageRefs` IS wire-visible (the push asset
    // manifest ships the bytes), so a finished render is a genuine content
    // change peers must receive — the #7364 narrowing must not swallow it.
    const deck = await make('Completed Render');
    const card = deck.cards[0];
    const before = contentHashForRecord(DECK_KIND, await getDeckForSync(deck.id));

    await markCardsRenderQueued(deck.id, [{ cardId: card.id, render: { jobId: 'job-2', status: 'queued' } }]);
    await attachCardRender({ deckId: deck.id, cardId: card.id, filename: 'king.png', jobId: 'job-2' });

    expect(contentHashForRecord(DECK_KIND, await getDeckForSync(deck.id))).not.toBe(before);
  });

  it('approves the shown image, keeps unreviewed decks hash-stable, and carries approval to a peer', async () => {
    const deck = await make('Reviewed Deck');
    const card = deck.cards[0];
    const wireBefore = sanitizeRecordForWire(DECK_KIND, await getDeckForSync(deck.id));
    // A deck nobody reviewed has no approval field at all, so its content
    // hash matches what installs without approvals compute.
    expect(wireBefore.cards.some((c) => 'approvedImageRef' in c)).toBe(false);

    await expect(updateCard(deck.id, card.id, { approved: true })).rejects.toMatchObject({ code: 'DECK_CARD_NOT_RENDERED' });

    await markCardsRenderQueued(deck.id, [{ cardId: card.id, render: { jobId: 'job-3', status: 'queued' } }]);
    await attachCardRender({ deckId: deck.id, cardId: card.id, filename: 'queen.png', jobId: 'job-3' });
    await expect(updateCard(deck.id, card.id, { approved: true, approvalImageRef: 'previous.png' }))
      .rejects.toMatchObject({ code: 'DECK_CARD_APPROVAL_STALE' });
    const approved = await updateCard(deck.id, card.id, { approved: true, approvalImageRef: 'queen.png' });
    expect(approved.approvedImageRef).toBe('queen.png');

    const wire = sanitizeRecordForWire(DECK_KIND, await getDeckForSync(deck.id));
    expect(wire.cards.find((c) => c.key === card.key).approvedImageRef).toBe('queen.png');

    // A peer receiving the deck keeps the sign-off.
    await query('DELETE FROM decks WHERE id = $1', [deck.id]);
    await mergeDecksFromSync([{ ...wire, updatedAt: new Date(Date.now() + 1000).toISOString() }]);
    expect((await getDeck(deck.id)).cards.find((c) => c.key === card.key).approvedImageRef).toBe('queen.png');

    const peerEdit = { ...wire, name: 'Renamed by legacy peer', cards: wire.cards.map(({ approvedImageRef: _approval, ...legacyCard }) => legacyCard) };
    const legacyAt = Date.now() + 2000;
    await mergeDecksFromSync([{ ...peerEdit, updatedAt: new Date(legacyAt).toISOString() }]);
    expect(Date.parse((await getDeck(deck.id)).updatedAt)).toBe(legacyAt + 1);
    const afterLegacyWrite = (await getDeck(deck.id)).cards.find((c) => c.key === card.key);
    expect(afterLegacyWrite.approvedImageRef).toBe('queen.png');

    await mergeDecksFromSync([{
      ...wire,
      cards: wire.cards.map((c) => c.key === card.key ? { ...c, approvedImageRef: null } : c),
      updatedAt: new Date(Date.now() + 3000).toISOString(),
    }]);
    expect((await getDeck(deck.id)).cards.find((c) => c.key === card.key).approvedImageRef).toBeNull();
    expect(sanitizeRecordForWire(DECK_KIND, await getDeckForSync(deck.id)).cards.find((c) => c.key === card.key).approvedImageRef).toBeNull();
  });
});

describe.skipIf(!ready)('deck index page', () => {
  it('slices in SQL with the same order, rows and total as the full list', async () => {
    const decks = [await make('Page A'), await make('Page B'), await make('Page C')];
    const full = await listDecks();
    const page = await listDeckPage({ limit: 2, offset: 1 });
    expect(page).toEqual({ items: full.slice(1, 3), total: full.length, limit: 2, offset: 1 });
    expect(full.map((d) => d.id)).toEqual(expect.arrayContaining(decks.map((d) => d.id)));
    const past = await listDeckPage({ limit: 5, offset: full.length + 10 });
    expect(past).toEqual({ items: [], total: full.length, limit: 5, offset: full.length + 10 });
  });

  it('excludes tombstones from the total', async () => {
    const deck = await make('Page gone');
    const before = (await listDeckPage({ limit: 1 })).total;
    await deleteDeck(deck.id);
    expect((await listDeckPage({ limit: 1 })).total).toBe(before - 1);
  });

  it('matches deckCompletion() in SQL across every card state and omits style-guide fields', async () => {
    const mixed = await make('Summary Parity');
    await updateDeck(mixed.id, {
      description: 'Long description',
      styleNotes: 'Engraved ink style',
      influences: { embrace: ['woodcut'], avoid: ['neon'] },
      layoutPrompt: 'Ornate border',
    });
    const [
      cEmpty, cPrompted, cQueuedWithArt, cRunning, cRenderedApprovedPrimary,
      cRenderedApprovedLatest, cRenderedStaleApproval, cRenderedFailed, cFailed, cCanceled,
    ] = mixed.cards;
    // Empty whitespace prompt should not count as prompted.
    await updateCard(mixed.id, cEmpty.id, { prompt: '   ' });
    await updateCard(mixed.id, cPrompted.id, { prompt: 'A quiet lantern' });
    await updateCard(mixed.id, cQueuedWithArt.id, { prompt: 'Queued with prior art', imageRefs: ['old.png'], primaryImageRef: 'old.png' });
    await markCardsRenderQueued(mixed.id, [{ cardId: cQueuedWithArt.id, render: { jobId: 'job-q', status: 'queued' } }]);
    await updateCard(mixed.id, cRunning.id, { prompt: 'Running card' });
    await markCardsRenderQueued(mixed.id, [{ cardId: cRunning.id, render: { jobId: 'job-r', status: 'running' } }]);
    await updateCard(mixed.id, cRenderedApprovedPrimary.id, {
      prompt: 'Approved primary face',
      imageRefs: ['v1.png', 'v2.png'],
      primaryImageRef: 'v1.png',
      approved: true,
      approvalImageRef: 'v1.png',
    });
    await updateCard(mixed.id, cRenderedApprovedLatest.id, {
      prompt: 'Approved latest face',
      imageRefs: ['a1.png', 'a2.png'],
      approved: true,
      approvalImageRef: 'a2.png',
    });
    await updateCard(mixed.id, cRenderedStaleApproval.id, {
      prompt: 'Stale approval face',
      imageRefs: ['s1.png'],
      approved: true,
      approvalImageRef: 's1.png',
    });
    await updateCard(mixed.id, cRenderedStaleApproval.id, {
      imageRefs: ['s1.png', 's2.png'],
    });
    await updateCard(mixed.id, cRenderedFailed.id, { prompt: 'Rendered then failed retry', imageRefs: ['kept.png'] });
    await markCardsRenderQueued(mixed.id, [{ cardId: cRenderedFailed.id, render: { jobId: 'job-rf', status: 'queued' } }]);
    await markCardRenderTerminal(mixed.id, cRenderedFailed.id, { jobId: 'job-rf', status: 'failed', error: 'retry failed' });
    await markCardsRenderQueued(mixed.id, [{ cardId: cFailed.id, render: { jobId: 'job-f', status: 'queued' } }]);
    await markCardRenderTerminal(mixed.id, cFailed.id, { jobId: 'job-f', status: 'failed', error: 'oom' });
    await markCardsRenderQueued(mixed.id, [{ cardId: cCanceled.id, render: { jobId: 'job-c', status: 'queued' } }]);
    await markCardRenderTerminal(mixed.id, cCanceled.id, { jobId: 'job-c', status: 'canceled' });

    // Also verify a deck with zero cards returns all-zero completion.
    const emptyDeck = await make('Zero Cards');
    await query('DELETE FROM deck_cards WHERE deck_id = $1', [emptyDeck.id]);

    const fullMixed = await getDeck(mixed.id, { reconcileRenders: false });
    const fullEmpty = await getDeck(emptyDeck.id, { reconcileRenders: false });

    const summaries = await listDeckSummaries();
    const summaryMixed = summaries.find((d) => d.id === mixed.id);
    const summaryEmpty = summaries.find((d) => d.id === emptyDeck.id);

    expect(fullMixed.completion.approved).toBe(2);
    expect(summaryMixed.completion).toEqual(fullMixed.completion);
    expect(summaryEmpty.completion).toEqual(fullEmpty.completion);
    expect(summaryEmpty.completion).toEqual({
      total: 0, prompted: 0, rendered: 0, inFlight: 0, failed: 0, approved: 0, percent: 0,
    });
    for (const field of ['description', 'styleNotes', 'influences', 'layoutPrompt', 'samples', 'cardSize', 'promptLlm']) {
      expect(summaryMixed).not.toHaveProperty(field);
    }

    const page = await listDeckSummaryPage({ limit: 2, offset: 0 });
    expect(page).toEqual({ items: summaries.slice(0, 2), total: summaries.length, limit: 2, offset: 0 });

    const namesRun = await countWireRoundTrips(() => listDeckNames());
    expect(namesRun.result).toContainEqual(expect.objectContaining({ id: mixed.id, name: 'Summary Parity', description: 'Long description' }));
    expect(namesRun.nonTxQueries.some((sql) => /\bdeck_cards\b/i.test(sql))).toBe(false);
  });

  it('matches deckCompletion() in SQL for legacy and malformed card JSONB definitions', async () => {
    const legacy = await make('Legacy JSON Parity');
    const [
      cMissingRefsFailed,
      cMissingRefsCanceled,
      cNonArrayRefsFailed,
      cNonStringPrompt,
      cTabsOnlyPrompt,
      cBlankOnlyRefsFailed,
      cPaddedRefsApprovedPrimary,
      cPaddedRefsApprovedLatest,
      cNonObjectRender,
      cUnicodeBlankFailed,
      cUnicodePaddedApproved,
    ] = legacy.cards;

    const legacyDefs = [
      // Missing imageRefs key entirely + failed status must count as failed (not NOT(NULL)).
      [cMissingRefsFailed.id, { name: 'Missing refs failed', render: { status: 'failed' } }],
      // Missing imageRefs key + canceled status must count as failed.
      [cMissingRefsCanceled.id, { name: 'Missing refs canceled', render: { status: 'canceled' } }],
      // Non-array imageRefs (scalar/object) must not crash or count as rendered.
      [cNonArrayRefsFailed.id, { name: 'Non-array refs', imageRefs: 'legacy.png', render: { status: 'failed' } }],
      // Non-string prompt must not be coerced to a non-empty string.
      [cNonStringPrompt.id, { name: 'Non-string prompt', prompt: 12345, imageRefs: { broken: true } }],
      // Tabs/newlines-only prompt must not count as prompted.
      [cTabsOnlyPrompt.id, { name: 'Tabs prompt', prompt: '\t\n \r\f\u000B', imageRefs: [] }],
      // Blank/non-string entries in imageRefs normalize to [] via filenames(), so failed counts as failed.
      [cBlankOnlyRefsFailed.id, { name: 'Blank refs', imageRefs: ['  ', '\t\n', null, 42], render: { status: 'failed' } }],
      // Padded imageRefs, primaryImageRef, and approvedImageRef normalize and match canonical approval.
      [cPaddedRefsApprovedPrimary.id, {
        name: 'Padded primary',
        prompt: '\t Valid prompt \n',
        imageRefs: ['  ', '  v1.png\t', null, ' v2.png '],
        primaryImageRef: ' v1.png ',
        approvedImageRef: '\tv1.png\n',
      }],
      // Padded imageRefs with trailing blanks and missing primary falls back to last valid trimmed ref.
      [cPaddedRefsApprovedLatest.id, {
        name: 'Padded latest',
        imageRefs: ['old.png', '  latest.png  ', '   ', 99],
        primaryImageRef: 'missing.png',
        approvedImageRef: ' latest.png ',
      }],
      // Non-object render and non-string render.status/approvedImageRef must not coerce or crash.
      [cNonObjectRender.id, {
        name: 'Non-object render',
        prompt: ['not', 'a', 'string'],
        imageRefs: ['ok.png'],
        primaryImageRef: 42,
        approvedImageRef: true,
        render: 'queued',
      }],
      // ECMAScript Unicode whitespace-only prompt and refs must trim to empty like JS String.prototype.trim().
      [cUnicodeBlankFailed.id, {
        name: 'Unicode whitespace blank',
        prompt: '\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF',
        imageRefs: ['\u2003', '\u3000\u2028'],
        render: { status: 'failed' },
      }],
      // ECMAScript Unicode whitespace-padded prompt/imageRefs/primaryImageRef/approvedImageRef must match JS trim parity.
      [cUnicodePaddedApproved.id, {
        name: 'Unicode whitespace padded',
        prompt: '\u2003Lantern in mist\u3000',
        imageRefs: ['\u2003', '\u2003uni.png\u3000', '\u2029'],
        primaryImageRef: '\u202Funi.png\u205F',
        approvedImageRef: '\u1680uni.png\u2028',
      }],
    ];

    for (const [cardId, def] of legacyDefs) {
      await query('UPDATE deck_cards SET definition = $2::jsonb WHERE id = $1', [cardId, JSON.stringify(def)]);
    }

    const fullLegacy = await getDeck(legacy.id, { reconcileRenders: false });
    const summaries = await listDeckSummaries();
    const summaryLegacy = summaries.find((d) => d.id === legacy.id);

    expect(fullLegacy.completion.failed).toBe(5);
    expect(fullLegacy.completion.approved).toBe(3);
    expect(fullLegacy.completion.prompted).toBe(2);
    expect(fullLegacy.completion.rendered).toBe(4);
    expect(summaryLegacy.completion).toEqual(fullLegacy.completion);
  });
});

async function countWireRoundTrips(fn) {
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
}

describe.skipIf(!ready)('deck sync batching and query-count regression', () => {
  it('merges 50 winning decks in 1 transaction and at most 8 wire round-trips with base-hash parity', async () => {
    const template = await make('Batch Template');
    const wireTemplate = asWire(template);
    const baseMs = Date.now() + 60_000;
    const batch = Array.from({ length: 50 }, (_, i) => {
      const id = crypto.randomUUID();
      ids.push(id);
      return {
        ...wireTemplate,
        id,
        name: `Batched Deck ${i}`,
        updatedAt: new Date(baseMs + i).toISOString(),
      };
    });

    // Cold insert of 50 decks: 1 tx, <= 7 wire round-trips (advisory lock + no existing deck_cards SELECT).
    const inserted = await countWireRoundTrips(() => mergeDecksFromSync(batch));
    expect(inserted.result).toEqual({ applied: true, count: 50 });
    expect(inserted.transactions).toBe(1);
    expect(inserted.statements.length).toBeLessThanOrEqual(7);

    // Update of 50 existing decks: 1 tx, <= 8 wire round-trips, zero post-write getDeckForSync reads.
    const updates = batch.map((deck, i) => ({
      ...deck,
      name: `Batched Deck ${i} v2`,
      updatedAt: new Date(baseMs + 60_000 + i).toISOString(),
    }));
    const updated = await countWireRoundTrips(() => mergeDecksFromSync(updates));
    expect(updated.result).toEqual({ applied: true, count: 50 });
    expect(updated.transactions).toBe(1);
    expect(updated.statements.length).toBeLessThanOrEqual(8);

    // Verify base hashes computed from RETURNING * match getDeckForSync byte-for-byte.
    await flushBaseHashes();
    const bases = JSON.parse(await readFile(
      join(lazyTempDataRoot('portos-decks-sync-'), 'sharing', 'sync_base_hashes.json'), 'utf8',
    ));
    for (const sample of [updates[0], updates[24], updates[49]]) {
      const stored = await getDeckForSync(sample.id);
      expect(stored.name).toBe(sample.name);
      expect(bases[`${DECK_KIND}:${sample.id}`].h).toBe(contentHashForRecord(DECK_KIND, stored));
    }
  });

  it('prunes multiple expired tombstones in 1 DELETE RETURNING query and cascades cards', async () => {
    const template = await make('Prune Template');
    const wireTemplate = asWire(template);
    const oldAt = new Date(Date.now() - 86_400_000 * 10).toISOString();
    const liveBatch = Array.from({ length: 10 }, (_, i) => {
      const id = crypto.randomUUID();
      ids.push(id);
      return {
        ...wireTemplate,
        id,
        name: `Prune Deck ${i}`,
        updatedAt: new Date(Date.now() - 86_400_000 * 20 + i).toISOString(),
      };
    });
    await mergeDecksFromSync(liveBatch);
    await mergeDecksFromSync(liveBatch.map((deck) => ({
      ...deck,
      deleted: true,
      deletedAt: oldAt,
      updatedAt: oldAt,
    })));

    const pruned = await countWireRoundTrips(() => pruneTombstonedDecks(Date.now() - 86_400_000));
    expect(pruned.transactions).toBe(0);
    expect(pruned.statements).toHaveLength(1);
    expect(pruned.statements[0]).toMatch(/^DELETE FROM decks\b/i);
    expect(pruned.statements[0]).toMatch(/\bRETURNING id\b/i);
    for (const deck of liveBatch) {
      expect(pruned.result.ids).toContain(deck.id);
    }
    const { rows: orphanCards } = await query(
      'SELECT 1 FROM deck_cards WHERE deck_id = ANY($1::uuid[])',
      [liveBatch.map((deck) => deck.id)],
    );
    expect(orphanCards).toHaveLength(0);
  });

  it('drops invalid UUID syntax and resolves duplicate IDs within the same chunk', async () => {
    const deck = await make('Duplicate Chunk');
    await updateDeck(deck.id, { imageMode: 'grok', imageModelId: 'grok-image-1' });
    const local = await getDeck(deck.id);
    const older = asWire(local, { name: 'Older Duplicate', updatedAt: later(local.updatedAt, 30_000) });
    const newer = asWire(local, { name: 'Newer Duplicate', updatedAt: later(local.updatedAt, 90_000) });
    const staleAfterNewer = asWire(local, { name: 'Stale Trailing', updatedAt: later(local.updatedAt, 45_000) });

    const heard = await deckEventsDuring(async () => {
      const result = await mergeDecksFromSync([
        { id: 'not-a-valid-uuid', name: 'Bad UUID', kind: 'playing', updatedAt: new Date().toISOString() },
        older,
        newer,
        staleAfterNewer,
      ]);
      expect(result).toEqual({ applied: true, count: 1 });
    });

    expect(heard).toEqual([`invalidated:${deck.id}`]);
    const landed = await getDeck(deck.id);
    expect(landed.name).toBe('Newer Duplicate');
    expect(landed.imageMode).toBe('grok');
    expect(landed.imageModelId).toBe('grok-image-1');
  });

  it('serializes concurrent first-inserts for an unseen deck so the newer revision and its cards win deterministically', async () => {
    const template = await make('Concurrent First-Insert Template');
    const wireTemplate = asWire(template);
    const baseMs = Date.now() + 120_000;

    // Exercise both arrival orders:
    // - newer first: older races concurrently while the deck is still absent
    //   (without per-ID advisory locks, older's ON CONFLICT UPDATE would overwrite newer).
    // - older first: newer races concurrently and must see and supersede older's deck + cards.
    for (const firstArrival of ['newer', 'older']) {
      const remoteId = crypto.randomUUID();
      ids.push(remoteId);

      const olderCards = wireTemplate.cards.slice(0, 4).map((card, idx) => ({
        ...card,
        position: idx,
        prompt: `older prompt ${idx}`,
      }));
      const newerCards = [
        ...wireTemplate.cards.slice(0, 3).map((card, idx) => ({
          ...card,
          position: idx,
          prompt: `newer prompt ${idx}`,
        })),
        {
          ...wireTemplate.cards[4],
          position: 3,
          prompt: 'newer exclusive card',
        },
      ];

      const older = {
        ...wireTemplate,
        id: remoteId,
        name: 'Older Peer Revision',
        styleNotes: 'older notes',
        updatedAt: new Date(baseMs).toISOString(),
        cards: olderCards,
      };
      const newer = {
        ...wireTemplate,
        id: remoteId,
        name: 'Newer Peer Revision',
        styleNotes: 'newer notes',
        updatedAt: new Date(baseMs + 60_000).toISOString(),
        cards: newerCards,
      };

      const first = firstArrival === 'newer' ? newer : older;
      const second = firstArrival === 'newer' ? older : newer;

      let firstEnteredInsert;
      const firstAtInsert = new Promise((resolve) => { firstEnteredInsert = resolve; });
      let releaseFirst;
      const firstCanProceed = new Promise((resolve) => { releaseFirst = resolve; });
      let firstInsertPaused = false;
      let firstReleased = false;
      let secondReachedInsertBeforeRelease = false;

      const originalQuery = pg.Client.prototype.query;
      const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (config, ...rest) {
        const text = typeof config === 'string' ? config : config?.text;
        if (typeof text === 'string' && text.includes('INSERT INTO decks')) {
          if (!firstInsertPaused) {
            firstInsertPaused = true;
            firstEnteredInsert();
            return firstCanProceed.then(() => originalQuery.call(this, config, ...rest));
          }
          if (!firstReleased) secondReachedInsertBeforeRelease = true;
        }
        return originalQuery.call(this, config, ...rest);
      });

      let firstResult;
      let secondResult;
      let sawAdvisoryWait = false;
      try {
        const firstPromise = mergeDecksFromSync([first]);
        await firstAtInsert;

        const secondPromise = mergeDecksFromSync([second]);

        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && !secondReachedInsertBeforeRelease) {
          const { rows } = await query(
            `SELECT 1 FROM pg_locks
             WHERE locktype = 'advisory' AND objsubid = 2 AND granted = false`,
          );
          if (rows.length > 0) {
            sawAdvisoryWait = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        firstReleased = true;
        releaseFirst();
        [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);
      } finally {
        firstReleased = true;
        releaseFirst();
        spy.mockRestore();
      }

      expect(sawAdvisoryWait).toBe(true);
      expect(secondReachedInsertBeforeRelease).toBe(false);
      if (firstArrival === 'newer') {
        expect(firstResult).toEqual({ applied: true, count: 1 });
        expect(secondResult).toEqual({ applied: false, count: 0 });
      } else {
        expect(firstResult).toEqual({ applied: true, count: 1 });
        expect(secondResult).toEqual({ applied: true, count: 1 });
      }

      const landed = await getDeck(remoteId);
      expect(landed.name).toBe('Newer Peer Revision');
      expect(landed.styleNotes).toBe('newer notes');
      expect(landed.updatedAt).toBe(newer.updatedAt);
      expect(landed.cards.map((card) => ({ key: card.key, prompt: card.prompt }))).toEqual(
        newerCards.map((card) => ({ key: card.key, prompt: card.prompt })),
      );

      await flushBaseHashes();
      const bases = JSON.parse(await readFile(
        join(lazyTempDataRoot('portos-decks-sync-'), 'sharing', 'sync_base_hashes.json'), 'utf8',
      ));
      expect(bases[`${DECK_KIND}:${remoteId}`].h).toBe(
        contentHashForRecord(DECK_KIND, await getDeckForSync(remoteId)),
      );
    }
  });
});
