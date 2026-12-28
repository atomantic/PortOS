import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockNoPeerSync, mockNoPeers, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'cj-resolver-test-'));

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: TEST_DATA_ROOT }));
vi.mock('./instances.js', () => mockNoPeers());
vi.mock('./sharing/peerSync.js', () => mockNoPeerSync());
// Boot recovery's two dispatch doors: a call means this machine started work.
const dispatched = vi.fn();
// A deck listing that fails: the journal must leave deck entries unflagged.
vi.mock('./decks.js', async (importOriginal) => ({
  ...await importOriginal(),
  listDeckIdsForSync: vi.fn().mockRejectedValue(new Error('decks unavailable')),
}));
vi.mock('./creativeDirector/completionHook.js', () => ({ advanceAfterSceneSettled: (...args) => dispatched(...args) }));
vi.mock('./creativeDirector/planAdvance.js', () => ({ advanceAfterPlanStepSettled: (...args) => dispatched(...args) }));

// Mood boards live in PostgreSQL only: the row in memory, the board logic real.
const boards = vi.hoisted(() => new Map());
vi.mock('./moodBoard/db.js', async (importOriginal) => {
  const { applyBoardRestore } = await vi.importActual('./moodBoard/logic.js');
  return { ...await importOriginal(), restoreBoard: async (id, patch) => { boards.set(id, applyBoardRestore(boards.get(id), patch)); return boards.get(id); } };
});

let uuidCounter = 0;
vi.mock('node:crypto', async () => {
  const actual = await vi.importActual('node:crypto');
  return { ...actual, randomUUID: () => `00000000-${String(++uuidCounter).padStart(8, '0')}` }; // hex, so Writers Room ids validate
});

const resolver = await import('./conflictJournalResolver.js');
const universeSvc = await import('./universeBuilder.js');
const collSvc = await import('./mediaCollections.js');
const issueSvc = await import('./pipeline/issues.js');
const fableLoomSvc = await import('./fableLoom/records.js');
const cj = await import('../lib/conflictJournal.js');
const authorSvc = await import('./authors/index.js');
const artistSvc = await import('./artists/index.js');
const albumSvc = await import('./albums/index.js');
const trackSvc = await import('./tracks/index.js');
const videoSvc = await import('./musicVideo/projects/projects.js');
const seriesSvc = await import('./pipeline/series.js');
const directorSvc = await import('./creativeDirector/local.js');
const { sanitizeRecordForWire } = await import('../lib/syncWire.js');
const { preserveAbsentAdditiveFields } = await import('./pipeline/seriesSync.js');
const { sanitizeSeries } = await import('./pipeline/seriesSanitize.js');

afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

// Seed a pending journal entry whose localSnapshot holds the "lost" values.
const seedEntry = async (recordId, localSnapshot, recordKind = 'universe') => {
  const id = `entry-${++uuidCounter}`;
  await cj.conflictJournalStore().saveOne(id, {
    id, recordKind, recordId, detectedAt: '2026-05-01T00:00:00Z',
    source: { via: 'sync' }, baseHash: 'b', localHash: 'l', remoteHash: 'r',
    localSnapshot, remoteSnapshot: {}, localUpdatedAt: null, remoteUpdatedAt: null,
    diffSummary: [], status: 'pending', resolvedAt: null, resolution: null,
  });
  return id;
};

describe('conflictJournalResolver', () => {
  beforeEach(() => {
    rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
    mkdirSync(TEST_DATA_ROOT, { recursive: true });
    uuidCounter = 0;
    cj.__resetBaseHashCacheForTests();
  });

  it('flags pending entries whose record is deleted, and leaves uncheckable kinds unflagged', async () => {
    const live = await universeSvc.createUniverse({ name: 'Live' });
    const gone = await universeSvc.createUniverse({ name: 'Gone' });
    await universeSvc.deleteUniverse(gone.id);
    const liveEntry = await seedEntry(live.id, { name: 'Live' });
    const goneEntry = await seedEntry(gone.id, { name: 'Gone' });
    const unknownEntry = await seedEntry('x-1', {}, 'futureKind');
    const unlistedEntry = await seedEntry('deck-1', {}, 'deck');
    // Bible and draft-body entries are looked up by the work that owns them.
    const work = await (await import('./writersRoom/local.js')).createWork({ title: 'Draft' });
    const ownedLive = await seedEntry(`${work.id}/draft-1`, {}, 'writersRoomDraftBody');
    const ownedGone = await seedEntry('wr-work-missing', {}, 'writersRoomCharacters');

    const byId = new Map((await resolver.listConflicts({ status: 'pending' })).map((e) => [e.id, e]));
    expect(byId.get(goneEntry).recordMissing).toBe(true);
    expect(byId.get(liveEntry).recordMissing).toBeUndefined();
    expect(byId.get(unknownEntry).recordMissing).toBeUndefined();
    expect(byId.get(unlistedEntry).recordMissing).toBeUndefined();
    expect(byId.get(ownedLive).recordMissing).toBeUndefined();
    expect(byId.get(ownedGone).recordMissing).toBe(true);

    await resolver.resolveConflict(goneEntry, { action: 'discard' });
    const resolved = (await resolver.listConflicts({ status: 'resolved' })).find((e) => e.id === goneEntry);
    expect(resolved.recordMissing).toBeUndefined();
  });

  it('restores universe `factual` in BOTH directions, including the absent-means-false clear', async () => {
    // Regression (#7616): sanitizeTemplate persists `factual` only when true, so
    // a fiction snapshot simply has no key. `pick`'s plain `in` check dropped it,
    // which made the true→fiction restore a silent no-op while the fiction→true
    // direction worked — the user hit Restore, saw success, and the universe
    // stayed misclassified as real. ABSENT_RESTORE_VALUES fills the explicit
    // false; the sanitizer drops that back to absent on write.
    const setOn = await universeSvc.createUniverse({ name: 'Reality', factual: true });
    const clearEntry = await seedEntry(setOn.id, { id: setOn.id, name: 'Reality' });
    await resolver.resolveConflict(clearEntry, { action: 'restore-all' });
    expect((await universeSvc.getUniverse(setOn.id)).factual).toBeUndefined();

    const setOff = await universeSvc.createUniverse({ name: 'Clandestiny' });
    const markEntry = await seedEntry(setOff.id, { id: setOff.id, name: 'Clandestiny', factual: true });
    await resolver.resolveConflict(markEntry, { action: 'merge-fields', fields: ['factual'] });
    expect((await universeSvc.getUniverse(setOff.id)).factual).toBe(true);
  });

  it('restore-all re-applies the archived snapshot content (bumps updatedAt)', async () => {
    const u = await universeSvc.createUniverse({ name: 'Clandestiny', starterPrompt: 'REMOTE won' });
    const entryId = await seedEntry(u.id, { id: u.id, name: 'Clandestiny', starterPrompt: 'MY local prompt' });

    const resolved = await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolution).toBe('restore-all');

    const fresh = await universeSvc.getUniverse(u.id);
    expect(fresh.starterPrompt).toBe('MY local prompt');
    expect(fresh.updatedAt >= u.updatedAt).toBe(true);
  });

  it('merge-fields overlays only the chosen fields onto the current record', async () => {
    const u = await universeSvc.createUniverse({ name: 'Keep', starterPrompt: 'REMOTE prompt', logline: 'remote logline' });
    const entryId = await seedEntry(u.id, { id: u.id, name: 'Keep', starterPrompt: 'local prompt', logline: 'local logline' });

    await resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['logline'] });
    const fresh = await universeSvc.getUniverse(u.id);
    expect(fresh.logline).toBe('local logline');  // overlaid
    expect(fresh.starterPrompt).toBe('REMOTE prompt'); // untouched
  });

  it('restore-all REPLACES universe categories wholesale — a category the live record gained since the conflict is dropped', async () => {
    const u = await universeSvc.createUniverse({ name: 'Cats' });
    // Post-conflict, the live record gained a custom category the snapshot never had.
    await universeSvc.updateUniverse(u.id, { categories: { gadgets: { variations: [{ label: 'Ray', prompt: 'a ray gun' }] } } });
    expect((await universeSvc.getUniverse(u.id)).categories.gadgets).toBeTruthy();
    const entryId = await seedEntry(u.id, {
      id: u.id, name: 'Cats',
      categories: { landscapes: { variations: [{ label: 'Hill', prompt: 'a green hill' }] } },
    });

    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const fresh = await universeSvc.getUniverse(u.id);
    expect(fresh.categories.gadgets).toBeUndefined();               // faithful replace dropped the live-only category
    expect(fresh.categories.landscapes.variations).toHaveLength(1);  // the snapshot's category landed
  });

  it('merge-fields KEEPS a live-only category (additive overlay, not a replace)', async () => {
    const u = await universeSvc.createUniverse({ name: 'Cats2' });
    await universeSvc.updateUniverse(u.id, { categories: { gadgets: { variations: [{ label: 'Ray', prompt: 'a ray gun' }] } } });
    const entryId = await seedEntry(u.id, {
      id: u.id, name: 'Cats2',
      categories: { landscapes: { variations: [{ label: 'Hill', prompt: 'a green hill' }] } },
    });

    await resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['categories'] });
    const fresh = await universeSvc.getUniverse(u.id);
    expect(fresh.categories.gadgets).toBeTruthy();                   // additive: live-only category preserved
    expect(fresh.categories.landscapes.variations).toHaveLength(1);  // snapshot's category merged in
  });

  it('restore-all re-applies an archived ISSUE snapshot (title + prose stage)', async () => {
    const issue = await issueSvc.createIssue({ seriesId: 'ser-restore', title: 'Remote Title' });
    // Remote LWW-overwrote both the title and the prose output.
    await issueSvc.updateIssue(issue.id, { title: 'Remote Title', stages: { prose: { status: 'ready', output: 'REMOTE prose' } } });
    const entryId = await seedEntry(
      issue.id,
      { id: issue.id, seriesId: 'ser-restore', title: 'MY Title', stages: { prose: { status: 'ready', output: 'MY prose' } } },
      'issue',
    );

    const resolved = await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect(resolved.status).toBe('resolved');

    const fresh = await issueSvc.getIssue(issue.id);
    expect(fresh.title).toBe('MY Title');
    expect(fresh.stages.prose.output).toBe('MY prose');
  });

  it('issue restore-all overwrites a stage value the live record gained since the conflict (faithful without a replace flag)', async () => {
    const issue = await issueSvc.createIssue({ seriesId: 'ser-faithful', title: 'T' });
    // Post-conflict, the live record gained prose content the snapshot never had.
    await issueSvc.updateIssue(issue.id, { stages: { prose: { status: 'ready', output: 'live-added prose' } } });
    expect((await issueSvc.getIssue(issue.id)).stages.prose.output).toBe('live-added prose');
    // The archived snapshot's prose was empty (the user's version had no prose).
    const entryId = await seedEntry(
      issue.id,
      { id: issue.id, seriesId: 'ser-faithful', title: 'T', stages: { prose: { status: 'draft', output: '' } } },
      'issue',
    );
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    // The snapshot's empty prose overwrote the live addition — the closed stage-id
    // set makes the per-key overlay equivalent to a wholesale replace, so issue
    // stages need no replaceStages flag (unlike universe categories' open key set).
    expect((await issueSvc.getIssue(issue.id)).stages.prose.output).toBe('');
  });

  it('issue merge-fields overlays only the chosen field; unsupported kind is rejected', async () => {
    const issue = await issueSvc.createIssue({ seriesId: 'ser-merge', title: 'Keep Title' });
    await issueSvc.updateIssue(issue.id, { stages: { prose: { status: 'ready', output: 'REMOTE prose' } } });
    const entryId = await seedEntry(
      issue.id,
      { id: issue.id, seriesId: 'ser-merge', title: 'IGNORED local title', stages: { prose: { status: 'ready', output: 'MY prose' } } },
      'issue',
    );
    await resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['stages'] });
    const fresh = await issueSvc.getIssue(issue.id);
    expect(fresh.stages.prose.output).toBe('MY prose'); // overlaid
    expect(fresh.title).toBe('Keep Title');             // untouched

    // `number` is server-owned — not in RESTORABLE_FIELDS.issue, so it's rejected.
    const e2 = await seedEntry(issue.id, { id: issue.id, number: 99 }, 'issue');
    await expect(resolver.resolveConflict(e2, { action: 'merge-fields', fields: ['number'] }))
      .rejects.toMatchObject({ code: resolver.ERR_VALIDATION });
  });

  it('merge-fields rejects fields outside the restorable allowlist', async () => {
    const u = await universeSvc.createUniverse({ name: 'X' });
    const entryId = await seedEntry(u.id, { id: u.id, name: 'X' });
    await expect(resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['id'] }))
      .rejects.toMatchObject({ code: resolver.ERR_VALIDATION });
  });

  it('restore-all reapplies an archived FableLoom story graph', async () => {
    const loom = await fableLoomSvc.createLoom({ name: 'Remote story', premise: 'Remote premise' });
    const entryId = await seedEntry(loom.id, {
      ...loom,
      name: 'Local story',
      premise: 'Local premise',
      episodes: [{
        id: 'ep-local',
        number: 1,
        title: 'Local opening',
        nodes: [{ id: 'node-local', title: 'A local scene' }],
      }],
    }, 'fableLoom');

    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const restored = await fableLoomSvc.getLoom(loom.id);
    expect(restored).toMatchObject({ name: 'Local story', premise: 'Local premise' });
    expect(restored.episodes[0]).toMatchObject({ id: 'ep-local', title: 'Local opening' });
  });

  it('restore-all restores FableLoom protagonist continuity fields (#6010 parity)', async () => {
    // Only the protagonist fields diverge from the live record — isolates the
    // restore from mutateLoom's own (unrelated, intentional) rule that clears
    // productionStatus whenever editorial content — which protagonist fields
    // are themselves part of — actually changes.
    const loom = await fableLoomSvc.createLoom({ name: 'Remote story', premise: 'Remote premise' });
    const entryId = await seedEntry(loom.id, {
      ...loom,
      protagonistCharacterId: 'char-local',
      protagonistWardrobeId: 'wardrobe-local',
      protagonistWardrobeLocked: true,
    }, 'fableLoom');

    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const restored = await fableLoomSvc.getLoom(loom.id);
    expect(restored).toMatchObject({
      protagonistCharacterId: 'char-local',
      protagonistWardrobeId: 'wardrobe-local',
      protagonistWardrobeLocked: true,
    });
  });

  it('restore-all restores FableLoom productionStatus when nothing else diverged (#6010 parity)', async () => {
    const loom = await fableLoomSvc.createLoom({ name: 'Remote story', premise: 'Remote premise' });
    const entryId = await seedEntry(loom.id, {
      ...loom,
      productionStatus: { editorialApprovedAt: '2026-05-01T00:00:00Z', editorialApprovalSource: 'manual', deliveryApprovedAt: null },
    }, 'fableLoom');

    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const restored = await fableLoomSvc.getLoom(loom.id);
    expect(restored.productionStatus).toMatchObject({ editorialApprovedAt: '2026-05-01T00:00:00Z', editorialApprovalSource: 'manual' });
  });

  it('merge-fields accepts FableLoom protagonist and production-status fields previously rejected as not restorable (#6010 parity)', async () => {
    const loom = await fableLoomSvc.createLoom({ name: 'Keep me', premise: 'Keep premise' });
    const entryId = await seedEntry(loom.id, {
      ...loom,
      name: 'IGNORED local name',
      productionStatus: { editorialApprovedAt: '2026-05-01T00:00:00Z', editorialApprovalSource: 'manual', deliveryApprovedAt: null },
      protagonistCharacterId: 'char-merge',
      protagonistWardrobeId: 'wardrobe-merge',
      protagonistWardrobeLocked: true,
    }, 'fableLoom');

    // Before the fix, each of these fields was outside RESTORABLE_FIELDS.fableLoom
    // and merge-fields rejected them with ERR_VALIDATION ("Not restorable: ...").
    await resolver.resolveConflict(entryId, {
      action: 'merge-fields',
      fields: ['protagonistCharacterId', 'protagonistWardrobeId', 'protagonistWardrobeLocked'],
    });
    const afterProtagonist = await fableLoomSvc.getLoom(loom.id);
    expect(afterProtagonist).toMatchObject({
      protagonistCharacterId: 'char-merge',
      protagonistWardrobeId: 'wardrobe-merge',
      protagonistWardrobeLocked: true,
    });
    expect(afterProtagonist.name).toBe('Keep me'); // untouched — not in the merge-fields selection

    // productionStatus merged via a fresh entry: the protagonist merge above
    // just changed editorial content, which clears productionStatus by design
    // (mutateLoom's approval-invalidation rule) — merging it in the same call
    // would immediately be wiped by that unrelated rule, not by this fix.
    const statusEntryId = await seedEntry(loom.id, {
      ...afterProtagonist,
      productionStatus: { editorialApprovedAt: '2026-05-01T00:00:00Z', editorialApprovalSource: 'manual', deliveryApprovedAt: null },
    }, 'fableLoom');
    await resolver.resolveConflict(statusEntryId, { action: 'merge-fields', fields: ['productionStatus'] });
    const afterStatus = await fableLoomSvc.getLoom(loom.id);
    expect(afterStatus.productionStatus).toMatchObject({ editorialApprovedAt: '2026-05-01T00:00:00Z', editorialApprovalSource: 'manual' });
  });


  it('has an applier for every kind that declares RESTORABLE_FIELDS (parity guard)', () => {
    expect([...resolver.__SUPPORTED_CONFLICT_KINDSForTests].sort()).toEqual(Object.keys(cj.RESTORABLE_FIELDS).sort());
  });

  // Music/authoring records archived by LWW overwrites must be restorable, not 400 "Unsupported conflict kind".
  describe.each([
    { kind: 'author', svc: authorSvc, create: 'createAuthor', update: 'updateAuthor', get: 'getAuthor', del: 'deleteAuthor', field: 'bio', mine: 'MY bio', theirs: 'REMOTE bio', other: 'name' },
    { kind: 'artist', svc: artistSvc, create: 'createArtist', update: 'updateArtist', get: 'getArtist', del: 'deleteArtist', field: 'bio', mine: 'MY bio', theirs: 'REMOTE bio', other: 'name' },
    { kind: 'album', svc: albumSvc, create: 'createAlbum', update: 'updateAlbum', get: 'getAlbum', del: 'deleteAlbum', field: 'description', mine: 'MY desc', theirs: 'REMOTE desc', other: 'title' },
    { kind: 'track', svc: trackSvc, create: 'createTrack', update: 'updateTrack', get: 'getTrack', del: 'deleteTrack', field: 'concept', mine: 'MY concept', theirs: 'REMOTE concept', other: 'title' },
  ])(' conflicts', ({ kind, svc, create, update, get, del, field, mine, theirs, other }) => {
    const seed = async () => {
      const rec = await svc[create]({ [other]: 'Keep', [field]: theirs });
      return rec;
    };

    it('restore-all re-applies the archived snapshot', async () => {
      const rec = await seed();
      const entryId = await seedEntry(rec.id, { id: rec.id, [other]: 'Keep', [field]: mine }, kind);
      const resolved = await resolver.resolveConflict(entryId, { action: 'restore-all' });
      expect(resolved.status).toBe('resolved');
      expect((await svc[get](rec.id))[field]).toBe(mine);
    });

    it('merge-fields overlays only the chosen field', async () => {
      const rec = await seed();
      const entryId = await seedEntry(rec.id, { id: rec.id, [other]: 'IGNORED', [field]: mine }, kind);
      await resolver.resolveConflict(entryId, { action: 'merge-fields', fields: [field] });
      const fresh = await svc[get](rec.id);
      expect(fresh[field]).toBe(mine);
      expect(fresh[other]).toBe('Keep');
    });

    it('translates a deleted target into ERR_TARGET_GONE', async () => {
      const rec = await seed();
      await svc[del](rec.id);
      const entryId = await seedEntry(rec.id, { id: rec.id, [field]: mine }, kind);
      await expect(resolver.resolveConflict(entryId, { action: 'restore-all' }))
        .rejects.toMatchObject({ code: resolver.ERR_TARGET_GONE });
      const missing = await seedEntry('does-not-exist', { id: 'does-not-exist', [field]: mine }, kind);
      await expect(resolver.resolveConflict(missing, { action: 'merge-fields', fields: [field] }))
        .rejects.toMatchObject({ code: resolver.ERR_TARGET_GONE });
    });
  });

  it('discard marks resolved without touching the record', async () => {
    const u = await universeSvc.createUniverse({ name: 'X', starterPrompt: 'REMOTE' });
    const entryId = await seedEntry(u.id, { id: u.id, name: 'X', starterPrompt: 'local' });
    await resolver.resolveConflict(entryId, { action: 'discard' });
    expect((await universeSvc.getUniverse(u.id)).starterPrompt).toBe('REMOTE');
    expect((await resolver.getConflict(entryId)).status).toBe('resolved');
  });

  it('re-resolving an already-resolved entry fails', async () => {
    const u = await universeSvc.createUniverse({ name: 'X' });
    const entryId = await seedEntry(u.id, { id: u.id, name: 'X' });
    await resolver.resolveConflict(entryId, { action: 'discard' });
    await expect(resolver.resolveConflict(entryId, { action: 'discard' }))
      .rejects.toMatchObject({ code: resolver.ERR_VALIDATION });
  });

  it('translates a deleted target record into ERR_TARGET_GONE (not the raw NOT_FOUND)', async () => {
    // Entry points at a universe id that no longer exists (tombstoned between
    // archive and resolution). updateUniverse throws NOT_FOUND; the resolver
    // must surface ERR_TARGET_GONE so the route maps it to 409, not 500.
    const entryId = await seedEntry('does-not-exist', { id: 'does-not-exist', name: 'Ghost', starterPrompt: 'local' });
    await expect(resolver.resolveConflict(entryId, { action: 'restore-all' }))
      .rejects.toMatchObject({ code: resolver.ERR_TARGET_GONE });
  });

  it('listConflicts filters by status; deleteConflict removes the entry', async () => {
    const u = await universeSvc.createUniverse({ name: 'X' });
    const e1 = await seedEntry(u.id, { id: u.id, name: 'X' });
    expect(await resolver.listConflicts({ status: 'pending' })).toHaveLength(1);
    await resolver.deleteConflict(e1);
    expect(await resolver.listConflicts()).toHaveLength(0);
    await expect(resolver.getConflict(e1)).rejects.toMatchObject({ code: resolver.ERR_NOT_FOUND });
  });

  it('deleteConflict rejects a path-traversal id without probing the filesystem', async () => {
    await expect(resolver.deleteConflict('../../etc/passwd')).rejects.toMatchObject({ code: resolver.ERR_NOT_FOUND });
    await expect(resolver.deleteConflict('..')).rejects.toMatchObject({ code: resolver.ERR_NOT_FOUND });
  });

  // --- mediaCollection conflicts ---

  const seedCollectionEntry = async (recordId, localSnapshot) => {
    const id = `entry-${++uuidCounter}`;
    await cj.conflictJournalStore().saveOne(id, {
      id, recordKind: 'mediaCollection', recordId, detectedAt: '2026-05-01T00:00:00Z',
      source: { via: 'sync' }, baseHash: 'b', localHash: 'l', remoteHash: 'r',
      localSnapshot, remoteSnapshot: {}, localUpdatedAt: null, remoteUpdatedAt: null,
      diffSummary: [], status: 'pending', resolvedAt: null, resolution: null,
    });
    return id;
  };

  it('restore-all re-applies a STANDALONE collection’s archived scalars (name, description)', async () => {
    const c = await collSvc.createCollection({ name: 'Remote Name', description: 'remote desc' });
    const entryId = await seedCollectionEntry(c.id, { id: c.id, name: 'Local Name', description: 'local desc', coverKey: null });
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const fresh = await collSvc.getCollection(c.id);
    expect(fresh.name).toBe('Local Name');      // standalone → name restorable
    expect(fresh.description).toBe('local desc');
  });

  it('restore-all on a LINKED collection skips the locked name but applies description', async () => {
    const u = await universeSvc.createUniverse({ name: 'Verse' });
    const c = await collSvc.findOrCreateUniverseCollection({ universeId: u.id, universeName: 'Verse', description: 'remote desc' });
    const ownerName = c.name; // universe-derived, locked
    const entryId = await seedCollectionEntry(c.id, { id: c.id, name: 'Stale Name', description: 'local desc', coverKey: null });
    // Must NOT throw on the locked name — name is dropped, description applies.
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const fresh = await collSvc.getCollection(c.id);
    expect(fresh.name).toBe(ownerName);          // unchanged (locked to universe)
    expect(fresh.description).toBe('local desc'); // freely-editable scalar restored
  });

  it('translates a deleted collection target into ERR_TARGET_GONE', async () => {
    const entryId = await seedCollectionEntry('ghost-collection', { id: 'ghost-collection', name: 'Ghost', description: 'x', coverKey: null });
    await expect(resolver.resolveConflict(entryId, { action: 'restore-all' }))
      .rejects.toMatchObject({ code: resolver.ERR_TARGET_GONE });
  });
});

describe('conflictJournalResolver — mood board', () => {
  const PEER = { id: 'mb-1', name: 'Theirs', items: [], style: { prompt: 'Their style' }, taste: { summary: 'Their taste' }, posterImageRef: 'their-poster.png', collageImageRef: 'their-collage.png' };
  const restored = async (local, resolution = { action: 'restore-all' }) => {
    boards.set('mb-1', PEER);
    await resolver.resolveConflict(await seedEntry('mb-1', { id: 'mb-1', name: 'Mine', items: [{ id: 'mbi-1' }], ...local }, 'moodBoard'), resolution);
    return boards.get('mb-1');
  };

  it('restore-all brings the whole local board back, and clears what it did not have', async () => {
    const mine = { style: { prompt: 'My style' }, taste: { summary: 'My taste' }, posterImageRef: 'my-poster.png', collageImageRef: 'my-collage.png' };
    expect(await restored(mine)).toMatchObject({ name: 'Mine', items: [{ id: 'mbi-1' }], ...mine });
    expect(await restored({})).toMatchObject({ name: 'Mine', style: null, taste: null, posterImageRef: null, collageImageRef: null });
  });

  it('merge-fields changes only the chosen field', async () => {
    const { updatedAt: _at, ...board } = await restored({}, { action: 'merge-fields', fields: ['taste'] });
    expect(board).toEqual({ ...PEER, taste: null });
  });
});

describe('conflictJournalResolver — Writers Room work poster and release link (#25326)', () => {
  const LOCAL = { posterFile: 'local.png', releaseUrl: 'https://example.com/local' };
  const PEER = { posterFile: 'peer.png', releaseUrl: 'https://example.com/peer' };
  let works;

  beforeEach(async () => {
    rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
    mkdirSync(TEST_DATA_ROOT, { recursive: true });
    cj.__resetBaseHashCacheForTests();
    works = await import('./writersRoom/local.js');
  });

  const seedWork = async (localFields) => {
    const work = await works.createWork({ title: 'Film' });
    await works.updateWork(work.id, PEER);
    const entryId = await seedEntry(work.id, { id: work.id, title: 'Film', ...localFields }, 'writersRoomWork');
    return { id: work.id, entryId };
  };

  it('lists a poster/release-link-only difference', async () => {
    const entryId = await cj.journalConflict({
      kind: 'writersRoomWork', id: 'wr-work-1',
      local: { id: 'wr-work-1', title: 'Film', ...LOCAL },
      remote: { id: 'wr-work-1', title: 'Film', ...PEER },
    });
    const { diffSummary } = await resolver.getConflict(entryId);
    expect(diffSummary.map((d) => d.field).sort()).toEqual(['posterFile', 'releaseUrl']);
  });

  it('restore-all brings back both local values', async () => {
    const { id, entryId } = await seedWork(LOCAL);
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect(await works.getWork(id)).toMatchObject(LOCAL);
  });

  it.each(Object.keys(LOCAL))('merge-fields restores %s on its own', async (field) => {
    const { id, entryId } = await seedWork(LOCAL);
    await resolver.resolveConflict(entryId, { action: 'merge-fields', fields: [field] });
    expect(await works.getWork(id)).toMatchObject({ ...PEER, [field]: LOCAL[field] });
  });

  it('restore-all clears values the local record did not have', async () => {
    const { id, entryId } = await seedWork({});
    await works.updateWork(id, { imageStyle: { presetId: 'custom', prompt: 'Their look', negativePrompt: '' }, liveMode: { enabled: true } });
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const fresh = await works.getWork(id);
    expect(fresh).not.toHaveProperty('imageStyle');
    expect(fresh.liveMode.enabled).toBe(false);
    expect(fresh).not.toHaveProperty('posterFile');
    expect(fresh).not.toHaveProperty('releaseUrl');
  });
});

// #25494 — fields the restorable lists omitted were invisible on the Conflicts page
// and lost for good when a sync overwrote them.
describe('conflictJournalResolver — Music Video, series and Creative Director fields (#25494)', () => {
  beforeEach(() => {
    rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
    mkdirSync(TEST_DATA_ROOT, { recursive: true });
    cj.__resetBaseHashCacheForTests();
  });

  const journal = (kind, local, remote) => cj.journalConflict({ kind, id: local.id, local, remote });
  const differing = async (entryId) => (await resolver.getConflict(entryId)).diffSummary.map((d) => d.field);
  const cue = (text) => ({ id: 'cue-1', startSec: 0, endSec: 2, text });

  // `local` is what this machine had, `peer` what the sync left in its place.
  const overwrittenFilm = async (local, peer) => {
    const { id } = await videoSvc.createProject({ name: 'Example film' });
    const { project: mine } = await videoSvc.restoreProject(id, local);
    const { project: theirs } = await videoSvc.restoreProject(id, peer);
    return { id, entryId: await journal('musicVideoProject', mine, theirs) };
  };

  it('lists what an entry journaled before the field was restorable differs in', async () => {
    const entryId = await seedEntry('mv-old', { id: 'mv-old', filmLook: { grain: 0.4 } }, 'musicVideoProject');
    const entry = await cj.conflictJournalStore().loadOne(entryId);
    // As stored by the older diff, which did not know `filmLook`.
    await cj.conflictJournalStore().saveOne(entryId, { ...entry, remoteSnapshot: { id: 'mv-old', filmLook: { grain: 0.9 } }, diffSummary: [] });
    expect(await differing(entryId)).toEqual(['filmLook']);
    const listed = (await resolver.listConflicts()).find((row) => row.id === entryId);
    expect(listed.diffSummary.map((d) => d.field)).toEqual(['filmLook']);
  });

  it('lists a Music Video lyric and film look difference and restores both', async () => {
    const { id, entryId } = await overwrittenFilm(
      { lyricCues: [cue('my line')], filmLook: { grain: 0.4 } },
      { lyricCues: [cue('their line')], filmLook: { grain: 0.9 } },
    );
    expect((await differing(entryId)).sort()).toEqual(['filmLook', 'lyricCues']);
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const restored = await videoSvc.getProject(id);
    expect(restored.lyricCues).toMatchObject([{ text: 'my line' }]);
    expect(restored.filmLook).toEqual({ grain: 0.4 });
  });

  it('restore-all replaces per-sub-field values whole and clears what the local film never set', async () => {
    const { id, entryId } = await overwrittenFilm(
      { concept: { logline: 'mine' } },
      { concept: { logline: 'theirs', style: 'their style' } },
    );
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const restored = await videoSvc.getProject(id);
    expect(restored.concept.logline).toBe('mine');
    expect(restored.concept.style || '').toBe('');
  });

  it('merge-fields keeps sub-fields the local film never had', async () => {
    const { id, entryId } = await overwrittenFilm(
      { automation: { mine: 1 } },
      { automation: { theirs: 2 } },
    );
    await resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['automation'] });
    expect((await videoSvc.getProject(id)).automation).toMatchObject({ mine: 1, theirs: 2 });
  });

  it('brings back the old song with its hand-set song map, keeping the record of posts already made', async () => {
    const { id, entryId } = await overwrittenFilm(
      { trackId: 'track-mine', audioAnalysis: { bpm: 120 }, publishKit: { note: 'mine' } },
      { trackId: 'track-theirs', audioAnalysis: { bpm: 90 }, publishKit: { note: 'theirs', posts: { youtube: { url: 'https://example.com/v' } } } },
    );
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const restored = await videoSvc.getProject(id);
    expect(restored.trackId).toBe('track-mine');
    expect(restored.audioAnalysis).toMatchObject({ bpm: 120 });
    expect(restored.publishKit).toMatchObject({ note: 'mine', posts: { youtube: { url: 'https://example.com/v' } } });
  });

  const makingOfItem = (id) => ({ id, kind: 'note', assetId: null, sceneId: null, refId: null, label: id, role: 'process', tags: [], note: '', sourceUrl: '', capturedAt: '' });
  const makingOfPost = (id, status, extra = {}) => ({
    id, title: id, status, platform: 'x', tags: [], summary: '', body: '', itemIds: [], partItemIds: [], publishedUrl: '', publishedAt: null, updatedAt: '', ...extra,
  });
  const posted = makingOfPost('post-1', 'posted', { itemIds: ['item-1'], publishedUrl: 'https://example.com/thread', publishedAt: '2026-05-02T00:00:00Z' });

  it.each([
    ['still staged', { makingOfStory: { version: 1, items: [], posts: [makingOfPost('post-1', 'staged'), makingOfPost('post-2', 'idea')] } }, ['post-1', 'post-2']],
    ['absent', { filmLook: { grain: 0.4 } }, ['post-1']],
  ])('keeps a making-of thread posted since, when the archived story is %s', async (_label, local, postIds) => {
    const { id, entryId } = await overwrittenFilm(local, { makingOfStory: { version: 1, items: [makingOfItem('item-1')], posts: [posted] } });
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const { makingOfStory } = await videoSvc.getProject(id);
    expect(makingOfStory.posts.map((post) => post.id)).toEqual(postIds);
    expect(makingOfStory.posts[0]).toEqual(posted);
    // The media the post went out with stays in the story.
    expect(makingOfStory.items.map((item) => item.id)).toEqual(['item-1']);
  });

  const synced = (endSec, takes = []) => ({ storyboardId: 'board-1', storyboardSync: true, scenes: [{ sceneId: 'scene-1', order: 0, panelId: 'panel-1', startSec: 0, endSec, takes }] });
  it.each([
    ['retimed shots, which the board would write over', synced(2), synced(4), false],
    ['shots timed differently from a copy that had stopped following', synced(2), { ...synced(4), storyboardSync: false }, false],
    ['shots the board times the same', synced(4, [{ takeId: 'take-1' }]), synced(4), true],
  ])('leaves storyboard sync right after restoring %s', async (_label, local, peer, following) => {
    // Written directly: a restore used as the setter would apply the rule under test.
    const set = async (id, fields) => (await videoSvc.mutateProjectRecord(id, (current) => ({ project: { ...current, ...fields } }))).project;
    const { id } = await videoSvc.createProject({ name: 'Boarded film' });
    const mine = await set(id, local);
    const theirs = await set(id, peer);
    const resolved = await resolver.resolveConflict(await journal('musicVideoProject', mine, theirs), { action: 'restore-all' });
    const restored = await videoSvc.getProject(id);
    expect(restored.scenes[0]).toMatchObject({ endSec: local.scenes[0].endSec });
    expect(restored.storyboardSync).toBe(following);
    // The answer says when the restore turned sync off; nothing to report answers no field at all.
    expect(resolved.restoreEffects).toEqual(following ? undefined : { storyboardSyncStopped: true });
  });

  it('holds a restored making-of story to the limits, keeping posted threads, so it still syncs', async () => {
    const item = (prefix, n) => makingOfItem(`${prefix}-${n}`);
    const range = (length, build) => Array.from({ length }, (_, i) => build(i));
    const mineStory = {
      version: 1,
      items: range(300, (i) => item('mine', i)),
      posts: range(50, (i) => makingOfPost(`draft-${i}`, 'staged', { itemIds: ['mine-299'], partItemIds: [['mine-299']] })),
    };
    const theirStory = {
      version: 1,
      items: range(10, (i) => item('used', i)),
      posts: range(10, (i) => makingOfPost(`sent-${i}`, 'posted', { itemIds: [`used-${i}`] })),
    };
    const { id, entryId } = await overwrittenFilm({ makingOfStory: mineStory }, { makingOfStory: theirStory });
    const { restoreEffects } = await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect(restoreEffects).toEqual({ makingOfLeftOut: { posts: 10, items: 10 } });

    const wire = sanitizeRecordForWire('musicVideoProject', await videoSvc.getProject(id));
    expect(wire.makingOfStory.posts).toHaveLength(50);
    expect(wire.makingOfStory.items).toHaveLength(300);
    expect(wire.makingOfStory.posts.filter((post) => post.status === 'posted')).toHaveLength(10);
    const itemIds = new Set(wire.makingOfStory.items.map((entry) => entry.id));
    // Posted threads keep their media, and no post points at an item left out.
    expect(wire.makingOfStory.posts.flatMap((post) => [...post.itemIds, ...post.partItemIds.flat()]).filter((ref) => !itemIds.has(ref))).toEqual([]);
    expect(range(10, (i) => `used-${i}`).filter((ref) => !itemIds.has(ref))).toEqual([]);
  });

  it('serves what else a field brings, and leaves a merged analysis analyzed', async () => {
    const { id, entryId } = await overwrittenFilm(
      { trackId: 'track-mine', audioAnalysis: { bpm: 120 } },
      { trackId: 'track-theirs', audioAnalysis: { bpm: 90 } },
    );
    const { diffSummary } = await resolver.getConflict(entryId);
    expect(diffSummary.find((d) => d.field === 'audioAnalysis').alsoRestores).toEqual(['the song']);
    expect(diffSummary.find((d) => d.field === 'trackId')).not.toHaveProperty('alsoRestores');
    await resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['audioAnalysis'] });
    expect(await videoSvc.getProject(id)).toMatchObject({ status: 'analyzed' });
  });

  it('keeps the current status over an archived render that has no job left', async () => {
    const { id, entryId } = await overwrittenFilm({ filmLook: { grain: 0.4 } }, { status: 'complete' });
    const entry = await resolver.getConflict(entryId);
    await cj.conflictJournalStore().saveOne(entryId, { ...entry, localSnapshot: { ...entry.localSnapshot, status: 'rendering' } });
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect(await videoSvc.getProject(id)).toMatchObject({ status: 'complete', filmLook: { grain: 0.4 } });
  });

  it('clears on the other machine what only its copy had', async () => {
    const theirsOnly = { libraryArchived: true, festivalPacket: { version: 1 }, makingOfStory: { version: 1, items: [makingOfItem('item-1')], posts: [] } };
    const { id, entryId } = await overwrittenFilm({ filmLook: { grain: 0.4 } }, theirsOnly);
    const peer = { ...await videoSvc.getProject(id), updatedAt: '2026-05-01T00:00:00Z' };
    await resolver.resolveConflict(entryId, { action: 'restore-all' });

    const { mergeProjectRecord } = await import('./musicVideo/projects/projectRecordLogic.js');
    const { next } = mergeProjectRecord(peer, sanitizeRecordForWire('musicVideoProject', await videoSvc.getProject(id)));
    expect(next).toMatchObject({ libraryArchived: false, festivalPacket: null, makingOfStory: null });
  });

  it.each([
    ['another design', { logline: 'mine' }],
    ['no arc', null],
  ])('clears a series design on the other machine when the restored copy has %s', async (_label, arc) => {
    const { id } = await seriesSvc.createSeries({ name: 'Designed series' });
    const mine = await seriesSvc.updateSeries(id, { arc });
    const theirs = await seriesSvc.updateSeries(id, { arc: { logline: 'theirs', seriesDesign: { mode: 'finite' } } });
    const entryId = await journal('series', mine, theirs);
    await resolver.resolveConflict(entryId, { action: 'restore-all' });

    const wire = sanitizeRecordForWire('series', await seriesSvc.getSeries(id));
    const received = preserveAbsentAdditiveFields(sanitizeSeries(wire), wire, theirs);
    expect(received.arc?.seriesDesign ?? null).toBeNull();
    expect((await seriesSvc.getSeries(id)).arc?.seriesDesign ?? null).toBeNull();
  });

  it('brings the analyzed song along with a merged analysis', async () => {
    const { id, entryId } = await overwrittenFilm(
      { trackId: 'track-mine', audioAnalysis: { bpm: 120 } },
      { trackId: 'track-theirs', audioAnalysis: { bpm: 90 } },
    );
    await resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['audioAnalysis'] });
    expect(await videoSvc.getProject(id)).toMatchObject({ trackId: 'track-mine', audioAnalysis: { bpm: 120 } });
  });

  it('refuses a render pointer and a deleted film, leaving the entry pending', async () => {
    const { id, entryId } = await overwrittenFilm({ filmLook: { grain: 0.4 } }, { filmLook: { grain: 0.9 } });
    await expect(resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['renderHistoryId'] }))
      .rejects.toMatchObject({ code: resolver.ERR_VALIDATION });
    await videoSvc.deleteProject(id);
    await expect(resolver.resolveConflict(entryId, { action: 'restore-all' }))
      .rejects.toMatchObject({ code: resolver.ERR_TARGET_GONE });
    expect((await resolver.getConflict(entryId)).status).toBe('pending');
  });

  it('lists and restores series character arcs and fact reference, replacing export settings whole', async () => {
    const { id } = await seriesSvc.createSeries({ name: 'Example series' });
    const mine = await seriesSvc.updateSeries(id, {
      characterArcs: [{ characterName: 'Example Hero', want: 'my want' }],
      factReference: 'my facts',
      exportSettings: { dedication: 'mine' },
    });
    const theirs = await seriesSvc.updateSeries(id, {
      characterArcs: [{ characterName: 'Example Hero', want: 'their want' }],
      factReference: 'their facts',
      exportSettings: { copyright: 'theirs' },
      editorialCheckConfig: {}, locked: { arc: true },
    });
    const entryId = await journal('series', mine, theirs);
    expect(await differing(entryId)).toEqual(expect.arrayContaining(['characterArcs', 'factReference']));

    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const restored = await seriesSvc.getSeries(id);
    expect(restored.characterArcs).toMatchObject([{ want: 'my want' }]);
    expect(restored.factReference).toBe('my facts');
    expect(restored.exportSettings).toMatchObject({ dedication: 'mine', copyright: '' });
    expect(restored.locked).toEqual({});
  });

  it('refuses to merge a series design into a locked arc, while a whole restore returns it', async () => {
    const { id } = await seriesSvc.createSeries({ name: 'Locked series' });
    const mine = await seriesSvc.updateSeries(id, { arc: { logline: 'mine', seriesDesign: { mode: 'finite' } } });
    const theirs = await seriesSvc.updateSeries(id, { arc: { logline: 'theirs', seriesDesign: { mode: 'ongoing' } }, locked: { arc: true } });
    const entryId = await journal('series', mine, theirs);
    await expect(resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['arc'] }))
      .rejects.toMatchObject({ code: resolver.ERR_VALIDATION });
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect((await seriesSvc.getSeries(id)).arc.seriesDesign.mode).toBe('finite');
  });

  const overwrittenDirector = async (local, peer) => {
    const { id } = await directorSvc.createProject({
      name: 'Example short', aspectRatio: '16:9', quality: 'draft', modelId: 'example-model', targetDurationSeconds: 30,
    });
    const mine = await directorSvc.updateProject(id, local);
    const theirs = await directorSvc.updateProject(id, peer);
    return { id, entryId: await journal('creativeDirectorProject', mine, theirs) };
  };
  const voiceOver = (text) => [{ id: 'vo-1', text }];

  it('lists and restores Creative Director voice-over', async () => {
    const { id, entryId } = await overwrittenDirector({ voiceOverLines: voiceOver('my line') }, { voiceOverLines: voiceOver('their line') });
    expect(await differing(entryId)).toContain('voiceOverLines');
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect((await directorSvc.getProject(id)).voiceOverLines).toEqual(voiceOver('my line'));
  });

  it('clears voice-over the local project did not have', async () => {
    const { id, entryId } = await overwrittenDirector({ name: 'Example short' }, { voiceOverLines: voiceOver('their line') });
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect((await directorSvc.getProject(id)).voiceOverLines || []).toEqual([]);
  });

  it('brings the archived plan along with a merged directive', async () => {
    const side = (who) => ({ directive: { goal: `${who} goal` }, plan: { steps: [{ id: 'step-1', status: 'pending', note: who }] } });
    const { id, entryId } = await overwrittenDirector(side('mine'), side('theirs'));
    await resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['directive'] });
    expect(await directorSvc.getProject(id)).toMatchObject(side('mine'));
  });

  it('restores an archived plan without its in-flight step', async () => {
    const plan = (status, note) => ({ steps: [{ id: 'step-1', status, note }] });
    const { id, entryId } = await overwrittenDirector({ plan: plan('running', 'mine') }, { plan: plan('pending', 'theirs') });
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect((await directorSvc.getProject(id)).plan).toEqual(plan('pending', 'mine'));
  });

  const setDirectorState = (id, fields) => directorSvc.mutateVideoProject(id, (project) => ({ project: { ...project, ...fields } }));
  const treatment = (status, logline) => ({ logline, scenes: [{ sceneId: 'scene-1', status }] });

  it('releases the in-flight scenes of a replica whose treatment already matches', async () => {
    const { id, entryId } = await overwrittenDirector({ treatment: treatment('rendering', 'mine') }, { name: 'Their name' });
    await setDirectorState(id, { peerReplica: true });
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect((await directorSvc.getProject(id)).treatment.scenes[0].status).toBe('pending');
  });

  it('never takes another machine\'s running project over, so boot recovery leaves it alone', async () => {
    const { id, entryId } = await overwrittenDirector({ name: 'My name' }, { name: 'Their name' });
    // Both copies say `rendering`: the other machine's run, held here as a replica.
    const running = { status: 'rendering', treatment: treatment('rendering', 'theirs') };
    const entry = await resolver.getConflict(entryId);
    await cj.conflictJournalStore().saveOne(entryId, {
      ...entry, localSnapshot: { ...entry.localSnapshot, ...running },
    });
    await setDirectorState(id, { ...running, peerReplica: true });

    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const restored = await directorSvc.getProject(id);
    expect(restored).toMatchObject({ name: 'My name', status: 'rendering', peerReplica: true });
    expect(restored.treatment.scenes[0].status).toBe('rendering');
    const { recoverInFlightProjects } = await import('./creativeDirector/recovery.js');
    await expect(recoverInFlightProjects()).resolves.toEqual({ resumed: 0 });
    expect(dispatched).not.toHaveBeenCalled();
  });

  it('refuses to restore a Video replica, whose owner would never receive it', async () => {
    const { id, entryId } = await overwrittenDirector({ treatment: treatment('accepted', 'mine') }, { treatment: treatment('accepted', 'theirs') });
    await setDirectorState(id, { workspace: 'video', videoReplica: true, status: 'complete', finalVideoId: 'video-1', videoFinalCut: { jobId: 'job-1' } });
    await expect(resolver.resolveConflict(entryId, { action: 'restore-all' }))
      .rejects.toMatchObject({ status: 409, code: 'INVALID_STATE' });
    expect(await directorSvc.getProject(id)).toMatchObject({
      status: 'complete', finalVideoId: 'video-1', videoFinalCut: { jobId: 'job-1' }, treatment: { logline: 'theirs' },
    });
    expect((await resolver.getConflict(entryId)).status).toBe('pending');
  });

  // A conflict whose archived copy is `archived`, over a record now in `current`.
  const overwrittenRun = async (archived, current) => {
    const { id, entryId } = await overwrittenDirector({ name: 'My name' }, { name: 'Their name' });
    const entry = await resolver.getConflict(entryId);
    await cj.conflictJournalStore().saveOne(entryId, { ...entry, localSnapshot: { ...entry.localSnapshot, ...archived } });
    await setDirectorState(id, current);
    return { id, entryId };
  };

  it.each(['rendering', 'evaluating'])('keeps a scene that is %s now, so its job is not sent twice', async (status) => {
    const work = (who, sceneStatus, stepStatus, renderedJobId) => ({
      treatment: { logline: who, scenes: [{ sceneId: 'scene-1', status: sceneStatus, renderedJobId }] },
      plan: { steps: [{ stepId: 'step-1', status: stepStatus, note: who }] },
    });
    const { id, entryId } = await overwrittenRun(
      work('mine', 'rendering', 'running', null),
      { status: 'rendering', ...work('theirs', status, 'running', 'job-live') },
    );
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect(await directorSvc.getProject(id)).toMatchObject(work('mine', status, 'running', 'job-live'));
  });

  it.each([
    ['on this machine', {}],
    ['on the other machine', { peerReplica: true }],
  ])('keeps the status of a project running %s over an archived idle one', async (_label, replica) => {
    const running = { status: 'rendering', treatment: treatment('rendering', 'mine') };
    const { id, entryId } = await overwrittenRun({ status: 'paused', treatment: running.treatment }, { ...running, ...replica });
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const restored = await directorSvc.getProject(id);
    expect(restored).toMatchObject({ name: 'My name', ...running, ...replica });
  });

  it('keeps the status of a Music Video rendering now over an archived idle one', async () => {
    const { id, entryId } = await overwrittenFilm({ filmLook: { grain: 0.4 }, status: 'ready' }, { filmLook: { grain: 0.9 } });
    await videoSvc.mutateProjectRecord(id, (current) => ({ project: { ...current, status: 'rendering' } }));
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    expect(await videoSvc.getProject(id)).toMatchObject({ status: 'rendering', filmLook: { grain: 0.4 } });
  });

  it('drops the Video cuts made from the treatment it replaces', async () => {
    const { id, entryId } = await overwrittenDirector({ treatment: treatment('accepted', 'mine') }, { treatment: treatment('accepted', 'theirs') });
    await setDirectorState(id, { workspace: 'video', status: 'complete', videoRoughCut: { jobId: 'job-1' } });
    await resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['treatment'] });
    const restored = await directorSvc.getProject(id);
    expect(restored.treatment.logline).toBe('mine');
    expect(restored.videoRoughCut).toBeNull();
    // A finished project with no cut left is not finished.
    expect(restored.status).toBe('paused');
  });

  it('refuses to merge shots whose media the film\'s media mode forbids', async () => {
    // A path-like id is not looked up in the gallery, so only the media policy is under test.
    const { id, entryId } = await overwrittenFilm(
      { scenes: [{ sceneId: 'scene-1', referenceImageId: 'refs/example.png' }] },
      { scenes: [], mediaMode: 'code-only' },
    );
    await expect(resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['scenes'] }))
      .rejects.toMatchObject({ code: 'MUSIC_VIDEO_MEDIA_POLICY' });
    expect((await videoSvc.getProject(id)).scenes).toEqual([]);
  });

  it('refuses to change voice-over while Video production runs, then restores once paused', async () => {
    const { id, entryId } = await overwrittenDirector({ voiceOverLines: voiceOver('my line') }, { voiceOverLines: voiceOver('their line') });
    const setState = (fields) => setDirectorState(id, fields);
    await setState({ workspace: 'video', status: 'rendering' });
    await expect(resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['voiceOverLines'] }))
      .rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect((await resolver.getConflict(entryId)).status).toBe('pending');
    await setState({ status: 'paused' });
    await resolver.resolveConflict(entryId, { action: 'merge-fields', fields: ['voiceOverLines'] });
    expect((await directorSvc.getProject(id)).voiceOverLines).toEqual(voiceOver('my line'));
  });
});
