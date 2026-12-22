import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { mockNoPeerSync, mockNoPeers, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'cj-resolver-test-'));

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: TEST_DATA_ROOT }));
vi.mock('./instances.js', () => mockNoPeers());
vi.mock('./sharing/peerSync.js', () => mockNoPeerSync());

let uuidCounter = 0;
vi.mock('crypto', async () => {
  const actual = await vi.importActual('crypto');
  return { ...actual, randomUUID: () => `00000000-${String(++uuidCounter).padStart(8, '0')}` }; // hex, so Writers Room ids validate
});

const resolver = await import('./conflictJournalResolver.js');
const universeSvc = await import('./universeBuilder.js');
const collSvc = await import('./mediaCollections.js');
const issueSvc = await import('./pipeline/issues.js');
const fableLoomSvc = await import('./fableLoom/index.js');
const cj = await import('../lib/conflictJournal.js');
const authorSvc = await import('./authors/index.js');
const artistSvc = await import('./artists/index.js');
const albumSvc = await import('./albums/index.js');
const trackSvc = await import('./tracks/index.js');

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
    expect([...resolver.SUPPORTED_CONFLICT_KINDS].sort()).toEqual(Object.keys(cj.RESTORABLE_FIELDS).sort());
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
    await resolver.resolveConflict(entryId, { action: 'restore-all' });
    const fresh = await works.getWork(id);
    expect(fresh).not.toHaveProperty('posterFile');
    expect(fresh).not.toHaveProperty('releaseUrl');
  });
});
