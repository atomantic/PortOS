import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../../lib/mockPathsDataRoot.js';

let tempRoot;
let beforeWorkWrite = async () => {};
let beforeBodylessWrite = async () => {};

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => tempRoot });
});

vi.mock('./store.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    writersRoomStore: () => {
      const real = actual.writersRoomStore();
      return {
        ...real,
        writeWork: async (manifest) => { await beforeWorkWrite(manifest); return real.writeWork(manifest); },
        writeFolder: async (folder) => { await beforeBodylessWrite(); return real.writeFolder(folder); },
        deleteFolder: async (id) => { await beforeBodylessWrite(); return real.deleteFolder(id); },
        writeExercise: async (exercise) => { await beforeBodylessWrite(); return real.writeExercise(exercise); },
      };
    },
  };
});

const local = await import('./local.js');
const sync = await import('./sync.js');
const { wrWorkDir } = await import('./_shared.js');
const { acquireBackupSnapshotCut } = await import('../../lib/backupSnapshotBoundary.js');
const { __resetBaseHashCacheForTests, conflictJournalStore } = await import('../../lib/conflictJournal.js');
const {
  countWords, contentHash, buildSegmentIndex,
  listFolders, createFolder, deleteFolder,
  listWorks, countWorks, createWork, getWork, getWorkWithBody, updateWork, deleteWork,
  saveDraftBody, snapshotDraft, setActiveDraft, ERR_DRAFT_CONFLICT,
  saveDraftSoundtrack, saveDraftFinishing, saveDraftPreviz,
  listExercises, createExercise, finishExercise, discardExercise, promoteExercise,
  resolveLiveMode, reserveLiveModeBudget, DEFAULT_LIVE_MODE,
  renderWorkVoiceGuide,
  segmentEvidenceRefs, renderWorkCharacterEvolutions,
} = local;
const { wrDraftPath } = await import('./_shared.js');
const { writersRoomEvents } = await import('../writersRoomEvents.js');
const getDraftBody = (workId, draftId) => readFileSync(wrDraftPath(workId, draftId), 'utf-8');

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'wr-test-'));
  __resetBaseHashCacheForTests();
  beforeWorkWrite = async () => {};
  beforeBodylessWrite = async () => {};
});

afterEach(() => {
  if (tempRoot && existsSync(tempRoot)) rmSync(tempRoot, { recursive: true, force: true });
  // Always restore real timers — without this, a thrown assertion inside a
  // useFakeTimers() block could leave subsequent tests running under fake
  // timers and silently flake (timeouts/Date.now stuck at the system time).
  vi.useRealTimers();
});

describe('text utilities', () => {
  it('countWords ignores leading/trailing whitespace and collapses runs', () => {
    expect(countWords('')).toBe(0);
    expect(countWords('   ')).toBe(0);
    expect(countWords('one')).toBe(1);
    expect(countWords('one two\nthree\tfour')).toBe(4);
    expect(countWords('  hello   world  ')).toBe(2);
  });

  it('contentHash is deterministic and changes when content changes', () => {
    const a = contentHash('hello');
    const b = contentHash('hello');
    const c = contentHash('hello!');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('buildSegmentIndex returns single segment for body with no headings', () => {
    const idx = buildSegmentIndex('Some prose with no headings.');
    expect(idx).toHaveLength(1);
    expect(idx[0]).toMatchObject({ kind: 'paragraph', wordCount: 5 });
  });

  it('buildSegmentIndex splits on # / ## / ### (### collapses to scene)', () => {
    const text = '# Chapter 1\nProse here.\n## Scene A\nMore prose.\n### Beat 1\nA beat.';
    const idx = buildSegmentIndex(text);
    expect(idx.map((s) => s.kind)).toEqual(['chapter', 'scene', 'scene']);
    expect(idx.map((s) => s.heading)).toEqual(['Chapter 1', 'Scene A', 'Beat 1']);
    expect(idx.map((s) => s.id)).toEqual(['seg-001', 'seg-002', 'seg-003']);
  });

  it('buildSegmentIndex emits a preamble segment for content before the first heading', () => {
    const text = 'Preamble text.\n# Chapter 1\nBody.';
    const idx = buildSegmentIndex(text);
    expect(idx[0].heading).toBe('(preamble)');
    expect(idx[1].heading).toBe('Chapter 1');
  });
});

describe('folder CRUD', () => {
  it('creates and lists folders', async () => {
    const folder = await createFolder({ name: 'Novels' });
    expect(folder.id).toMatch(/^wr-folder-/);
    expect(folder.name).toBe('Novels');

    const all = await listFolders();
    expect(all).toHaveLength(1);
    expect(all[0].name).toBe('Novels');
  });

  it('rejects creating a folder with a missing parent', async () => {
    await expect(createFolder({ name: 'Child', parentId: 'wr-folder-missing' }))
      .rejects.toThrow(/not found/i);
  });

  it('refuses to delete a folder containing works', async () => {
    const folder = await createFolder({ name: 'Drafts' });
    await createWork({ folderId: folder.id, title: 'Story 1' });
    await expect(deleteFolder(folder.id)).rejects.toThrow(/not empty/i);
  });

  it('deletes an empty folder', async () => {
    const folder = await createFolder({ name: 'Empty' });
    const result = await deleteFolder(folder.id);
    expect(result.ok).toBe(true);
    expect(await listFolders()).toHaveLength(0);
  });
});

describe('work CRUD', () => {
  it('creates a work with an empty active draft', async () => {
    const work = await createWork({ title: 'My Novel', kind: 'novel' });
    expect(work.id).toMatch(/^wr-work-/);
    expect(work.activeDraftVersionId).toMatch(/^wr-draft-/);
    expect(work.drafts).toHaveLength(1);
    expect(work.drafts[0].wordCount).toBe(0);
    expect(work.kind).toBe('novel');
    expect(work.status).toBe('drafting');
  });

  it('rejects unknown kinds', async () => {
    await expect(createWork({ title: 'Bad', kind: 'manifesto' }))
      .rejects.toThrow(/Invalid kind/i);
  });

  it('lists works ordered by updatedAt descending', async () => {
    // Drive nowIso() deterministically — the previous version slept 5ms between
    // creates which can collapse to the same timestamp on slow/coarse-clock CI.
    // Vitest's setSystemTime advances `new Date()` (which nowIso uses).
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const a = await createWork({ title: 'First' });
    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
    const b = await createWork({ title: 'Second' });
    vi.setSystemTime(new Date('2026-01-01T00:00:02.000Z'));
    await updateWork(a.id, { title: 'First Updated' });

    const list = await listWorks();
    expect(list[0].id).toBe(a.id); // most recently touched
    expect(list[1].id).toBe(b.id);
    // Note: afterEach() also calls useRealTimers() as a safety net.
  });

  it('updateWork patches allowed fields and rejects invalid status', async () => {
    const work = await createWork({ title: 'Test' });
    const updated = await updateWork(work.id, { status: 'revision', title: 'Renamed' });
    expect(updated.status).toBe('revision');
    expect(updated.title).toBe('Renamed');
    await expect(updateWork(work.id, { status: 'invalid-status' }))
      .rejects.toThrow(/Invalid status/i);
  });

  it('updateWork rejects whitespace-only titles', async () => {
    const work = await createWork({ title: 'Keep' });
    await expect(updateWork(work.id, { title: '   ' })).rejects.toThrow(/title required/i);
    // Original title preserved on the persisted manifest
    const reloaded = await getWork(work.id);
    expect(reloaded.title).toBe('Keep');
  });

  it('updateWork sanitizes and stores voice exemplars, and renders the voice guide (#2179)', async () => {
    const work = await createWork({ title: 'Voiced' });
    // renderWorkVoiceGuide is empty until exemplars are set.
    expect(renderWorkVoiceGuide(await getWork(work.id))).toBe('');

    const updated = await updateWork(work.id, {
      voiceExemplars: [
        { passage: 'She counted the exits, then the lies.', note: 'terse interiority' },
        { passage: '   ' }, // dropped: no usable passage
      ],
      voiceAntiExemplars: [
        { passage: 'The gossamer light danced upon the ancient stones of yore.', note: 'too ornate' },
      ],
    });
    expect(updated.voiceExemplars).toHaveLength(1);
    expect(updated.voiceExemplars[0]).toEqual({ passage: 'She counted the exits, then the lies.', note: 'terse interiority' });
    expect(updated.voiceAntiExemplars).toHaveLength(1);

    const guide = renderWorkVoiceGuide(await getWork(work.id));
    expect(guide).toContain('MATCH this voice');
    expect(guide).toContain('She counted the exits, then the lies.');
    expect(guide).toContain('NEVER drift toward this');
    expect(guide).toContain('too ornate');

    // An explicit empty array clears the list; an absent key leaves it untouched.
    const cleared = await updateWork(work.id, { voiceExemplars: [] });
    expect(cleared.voiceExemplars).toEqual([]);
    expect(cleared.voiceAntiExemplars).toHaveLength(1); // untouched
  });

  it('updateWork links and unlinks a Mood Board and universe, surfacing both in summaries (#25023)', async () => {
    const work = await createWork({ title: 'Linked', kind: 'screenplay' });
    expect((await listWorks()).find((item) => item.id === work.id)).toMatchObject({ moodBoardId: null, universeId: null });
    const linked = await updateWork(work.id, { moodBoardId: 'board-1', universeId: 'universe-1' });
    expect(linked).toMatchObject({ moodBoardId: 'board-1', universeId: 'universe-1' });
    expect((await listWorks()).find((item) => item.id === work.id)).toMatchObject({ moodBoardId: 'board-1', universeId: 'universe-1' });
    const cleared = await updateWork(work.id, { moodBoardId: null });
    expect('moodBoardId' in cleared).toBe(false);
    expect(cleared.universeId).toBe('universe-1');
  });

  it('createWork seeds a universe link', async () => {
    const work = await createWork({ title: 'Seeded', kind: 'screenplay', universeId: 'universe-9' });
    expect(work.universeId).toBe('universe-9');
  });

  it('updateWork rejects unknown folderId and accepts null', async () => {
    const work = await createWork({ title: 'Filed' });
    await expect(updateWork(work.id, { folderId: 'wr-folder-does-not-exist' }))
      .rejects.toThrow(/Folder not found/i);
    // null is valid — it unfiles the work from any folder
    const unfiled = await updateWork(work.id, { folderId: null });
    expect(unfiled.folderId).toBeNull();
  });

  it('deleteWork removes the work directory', async () => {
    const work = await createWork({ title: 'To Delete' });
    await deleteWork(work.id);
    await expect(getWork(work.id)).rejects.toThrow(/not found/i);
    expect(await listWorks()).toHaveLength(0);
  });

  it('countWorks excludes tombstones and agrees with listWorks().length', async () => {
    // countWorks is the cheap tally the character skill registry reads instead of
    // rebuilding every work's manifest + drafts[] for a `.length` (#2729). Pin it
    // against listWorks so the two can never disagree — deleteWork soft-deletes
    // (the tombstone stays on disk so the deletion federates), so a count that
    // read the work directories alone would keep counting a deleted work forever.
    expect(await countWorks()).toBe(0);

    await createWork({ title: 'Kept' });
    const doomed = await createWork({ title: 'Doomed' });
    expect(await countWorks()).toBe(2);
    expect(await countWorks()).toBe((await listWorks()).length);

    await deleteWork(doomed.id);
    expect(await countWorks()).toBe(1);
    expect(await countWorks()).toBe((await listWorks()).length);
  });
});

describe('draft body and versioning', () => {
  it('checks both the active version and its text before saving or creating a new version', async () => {
    const work = await createWork({ title: 'Cross-editor revisions' });
    const baseDraft = { id: work.activeDraftVersionId, contentHash: contentHash('') };
    const conflict = { status: 409, code: ERR_DRAFT_CONFLICT };
    await saveDraftBody(work.id, 'First pass', { baseDraft });
    await expect(snapshotDraft(work.id, { baseDraft })).rejects.toMatchObject(conflict);
    await expect(saveDraftBody(work.id, 'Stale', { baseDraft })).rejects.toMatchObject(conflict);
    const fresh = { ...baseDraft, contentHash: contentHash('First pass') };
    const second = await snapshotDraft(work.id, { baseDraft: fresh });
    await expect(saveDraftBody(work.id, 'Wrong owner', { baseDraft: fresh })).rejects.toMatchObject(conflict);
    expect(await getWorkWithBody(work.id)).toMatchObject({
      manifest: { activeDraftVersionId: second.activeDraftVersionId }, body: 'First pass',
    });
  });

  it('saveDraftBody persists text and updates word count + segment index', async () => {
    const work = await createWork({ title: 'Story' });
    const text = '# Chapter 1\nOnce upon a time, a cat learned to fly.';
    const { manifest, body } = await saveDraftBody(work.id, text);
    expect(body).toBe(text);
    const active = manifest.drafts.find((d) => d.id === manifest.activeDraftVersionId);
    expect(active.wordCount).toBe(countWords(text));
    expect(active.segmentIndex).toHaveLength(1);
    expect(active.segmentIndex[0].heading).toBe('Chapter 1');
    expect(active.contentHash).toBe(contentHash(text));
  });

  it('keeps a screenplay draft\'s Film summary current on save and take filing, and lists it without a body', async () => {
    const work = await local.createWork({ title: 'Pier', kind: 'screenplay' });
    const script = '[[SHOT a 4s]]\nRain.\n\n[[SHOT b 2s]]\nFog.';
    await saveDraftBody(work.id, script);
    const row = async () => (await local.listWorksPage({ kind: 'screenplay' })).items.find(item => item.id === work.id);
    expect((await row()).film).toEqual({
      shots: 2, runtimeSec: 6, poster: null, clip: null,
      byStatus: { none: 2, still: 0, 'still-approved': 0, clip: 0, 'clip-approved': 0 },
    });
    const draftId = (await local.getWork(work.id)).activeDraftVersionId;
    await local.editActiveDraftBody(work.id, draftId, body => body.replace('[[SHOT a 4s]]', '[[SHOT a 4s]]\n[[TAKE a.png]]'));
    expect((await row()).film).toMatchObject({ poster: 'a.png', byStatus: { none: 1, still: 1 } });
  });

  it('gives a non-screenplay draft no Film summary', async () => {
    const work = await createWork({ title: 'Story' });
    await saveDraftBody(work.id, '[[SHOT a 4s]]\nRain.');
    expect((await local.listWorks()).find(item => item.id === work.id)).not.toHaveProperty('film');
  });

  it('saveDraftBody round-trips through getWorkWithBody', async () => {
    const work = await createWork({ title: 'Round Trip' });
    await saveDraftBody(work.id, 'Body text v1.');
    const { body } = await getWorkWithBody(work.id);
    expect(body).toBe('Body text v1.');
  });

  it('saveDraftBody stores referencedIngredientIds when provided; absence preserves the prior snapshot', async () => {
    const work = await createWork({ title: 'Refs' });
    // Present array → stored on the active draft meta.
    const { manifest: m1 } = await saveDraftBody(work.id, 'Mira appears.', {
      referencedIngredientIds: ['cat-chr-mira'],
    });
    const a1 = m1.drafts.find((d) => d.id === m1.activeDraftVersionId);
    expect(a1.referencedIngredientIds).toEqual(['cat-chr-mira']);

    // Field omitted → the prior reference snapshot must NOT be wiped.
    const { manifest: m2 } = await saveDraftBody(work.id, 'Mira appears again.');
    const a2 = m2.drafts.find((d) => d.id === m2.activeDraftVersionId);
    expect(a2.referencedIngredientIds).toEqual(['cat-chr-mira']);

    // Empty array → an intentional clear (prose no longer mentions anyone).
    const { manifest: m3 } = await saveDraftBody(work.id, 'Nobody here.', {
      referencedIngredientIds: [],
    });
    const a3 = m3.drafts.find((d) => d.id === m3.activeDraftVersionId);
    expect(a3.referencedIngredientIds).toEqual([]);
  });

  it('snapshotDraft creates a new version that mirrors the current body', async () => {
    const work = await createWork({ title: 'Versioned' });
    await saveDraftBody(work.id, 'First pass.');
    const after = await snapshotDraft(work.id);
    expect(after.drafts).toHaveLength(2);
    expect(after.activeDraftVersionId).toBe(after.drafts[1].id);
    expect(after.drafts[1].wordCount).toBe(2);
    expect(after.drafts[1].createdFromVersionId).toBe(after.drafts[0].id);
  });

  it('snapshotDraft carries the source draft referencedIngredientIds forward (same body, same refs)', async () => {
    const work = await createWork({ title: 'Versioned Refs' });
    await saveDraftBody(work.id, 'Mira appears.', { referencedIngredientIds: ['cat-chr-mira'] });
    const after = await snapshotDraft(work.id);
    // Source version keeps its refs; the new active draft inherits them since
    // it copies the body verbatim (so its chips aren't blank until re-saved).
    expect(after.drafts[0].referencedIngredientIds).toEqual(['cat-chr-mira']);
    expect(after.drafts[1].referencedIngredientIds).toEqual(['cat-chr-mira']);
  });

  it('setActiveDraft switches the pointer; subsequent saves write the new version', async () => {
    const work = await createWork({ title: 'Switch' });
    const firstId = work.activeDraftVersionId;
    await saveDraftBody(work.id, 'Version 1.');
    const snapped = await snapshotDraft(work.id);
    const secondId = snapped.activeDraftVersionId;
    await saveDraftBody(work.id, 'Version 2.');
    // Switching back should not erase v1
    const switched = await setActiveDraft(work.id, firstId);
    expect(switched.activeDraftVersionId).toBe(firstId);
    const v1 = await getDraftBody(work.id, firstId);
    const v2 = await getDraftBody(work.id, secondId);
    expect(v1).toBe('Version 1.');
    expect(v2).toBe('Version 2.');
  });

  it('writes the active draft body to disk on the expected path', async () => {
    const work = await createWork({ title: 'On Disk' });
    const draftFilePath = join(tempRoot, 'writers-room', 'works', work.id, 'drafts', `${work.activeDraftVersionId}.md`);
    expect(existsSync(draftFilePath)).toBe(true);
    expect(readFileSync(draftFilePath, 'utf-8')).toBe('');

    await saveDraftBody(work.id, 'persisted prose');
    expect(readFileSync(draftFilePath, 'utf-8')).toBe('persisted prose');
  });

  it('snapshotDraft uses the explicit label argument when provided', async () => {
    const work = await createWork({ title: 'Labeled' });
    await saveDraftBody(work.id, 'first.');
    const after = await snapshotDraft(work.id, { label: 'Pre-edit' });
    const newest = after.drafts[after.drafts.length - 1];
    expect(newest.label).toBe('Pre-edit');
  });

  it('snapshotDraft preserves prior versions on disk after multiple snapshots', async () => {
    const work = await createWork({ title: 'Round Trip' });
    await saveDraftBody(work.id, 'V1 text.');
    const afterV2 = await snapshotDraft(work.id);
    await saveDraftBody(work.id, 'V2 text.');
    const afterV3 = await snapshotDraft(work.id);
    await saveDraftBody(work.id, 'V3 text.');

    const v1Id = afterV2.drafts[0].id;
    const v2Id = afterV3.drafts[1].id;
    const v3Id = afterV3.activeDraftVersionId;
    expect(await getDraftBody(work.id, v1Id)).toBe('V1 text.');
    expect(await getDraftBody(work.id, v2Id)).toBe('V2 text.');
    expect(await getDraftBody(work.id, v3Id)).toBe('V3 text.');
  });

  it('saveDraftBody accepts matching expectedContentHash and rejects stale hashes with 409 DRAFT_CONFLICT', async () => {
    const work = await createWork({ title: 'CAS Draft' });
    const draftId = work.activeDraftVersionId;
    await saveDraftBody(work.id, 'Initial prose.');

    // Matching hash succeeds.
    const { manifest } = await saveDraftBody(work.id, 'Updated prose.', {
      draftId,
      expectedContentHash: contentHash('Initial prose.'),
    });
    expect(manifest.drafts[0].contentHash).toBe(contentHash('Updated prose.'));
    expect(await getDraftBody(work.id, draftId)).toBe('Updated prose.');

    // Stale hash is rejected with 409 DRAFT_CONFLICT and leaves disk + manifest intact.
    await expect(saveDraftBody(work.id, 'Clobber attempt.', {
      draftId,
      expectedContentHash: contentHash('Initial prose.'),
    })).rejects.toMatchObject({ status: 409, code: ERR_DRAFT_CONFLICT });

    // Explicit null/empty hash fails closed rather than bypassing the check.
    await expect(saveDraftBody(work.id, 'Clobber attempt.', {
      draftId,
      expectedContentHash: null,
    })).rejects.toMatchObject({ status: 409, code: ERR_DRAFT_CONFLICT });

    expect(await getDraftBody(work.id, draftId)).toBe('Updated prose.');
    expect((await getWork(work.id)).drafts[0].contentHash).toBe(contentHash('Updated prose.'));
  });

  it('puts the file back as it was when the record of a save cannot be written, also when there was none', async () => {
    const { id, activeDraftVersionId: draftId } = await createWork({ title: 'Full disk' });
    const path = wrDraftPath(id, draftId);
    beforeWorkWrite = async () => { throw new Error('disk full'); };
    writeFileSync(path, 'Old.\r\n');
    await expect(saveDraftBody(id, 'New.')).rejects.toThrow('disk full');
    expect(readFileSync(path, 'utf-8')).toBe('Old.\r\n');
    rmSync(path);
    await expect(saveDraftBody(id, 'New.')).rejects.toThrow('disk full');
    expect(existsSync(path)).toBe(false);
  });

  it('logs that the old text could not be put back, and still throws what stopped the save', async () => {
    const { id, activeDraftVersionId: draftId } = await createWork({ title: 'Full disk' });
    const path = wrDraftPath(id, draftId);
    // A directory in the place of the file cannot be replaced by one.
    beforeWorkWrite = async () => {
      rmSync(path);
      mkdirSync(join(path, 'in-the-way'), { recursive: true });
      throw new Error('disk full');
    };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(saveDraftBody(id, 'New.')).rejects.toThrow('disk full');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('its old text could not be put back'));
    log.mockRestore();
  });

  it('saveDraftBody with draftId writes only to that version even after active draft switches', async () => {
    const work = await createWork({ title: 'Pinned Draft' });
    const d1 = work.activeDraftVersionId;
    await saveDraftBody(work.id, 'Draft 1 prose.');
    const snapped = await snapshotDraft(work.id, { label: 'Draft 2' });
    const d2 = snapped.activeDraftVersionId;
    await saveDraftBody(work.id, 'Draft 2 prose.');

    await saveDraftBody(work.id, 'Draft 1 revised.', {
      draftId: d1,
      expectedContentHash: contentHash('Draft 1 prose.'),
    });

    const latest = await getWork(work.id);
    expect(latest.activeDraftVersionId).toBe(d2);
    expect(await getDraftBody(work.id, d1)).toBe('Draft 1 revised.');
    expect(await getDraftBody(work.id, d2)).toBe('Draft 2 prose.');
  });
});

// Peer sync merges the row first and downloads the text afterwards (#25940).
describe('a draft whose latest text has not arrived from another machine', () => {
  const OLD = 'The bell rang.';
  const NEWER = 'The bell rang twice.\n\nNobody came.';
  const pending = { status: 409, code: 'DRAFT_TEXT_PENDING' };

  /** Merge a newer row for the active draft; its text is not here. `file` is what this machine holds (null: no file). */
  async function mergeRowOnly({ file = OLD, text = NEWER } = {}) {
    const { id, activeDraftVersionId: draftId } = await createWork({ title: 'Shared work' });
    const { manifest } = await saveDraftBody(id, OLD);
    const updatedAt = new Date(Date.parse(manifest.updatedAt) + 1).toISOString();
    await sync.mergeWorksFromSync([{ ...manifest, updatedAt, drafts: manifest.drafts.map((d) => ({ ...d, contentHash: contentHash(text) })) }]);
    if (file === null) rmSync(wrDraftPath(id, draftId));
    else writeFileSync(wrDraftPath(id, draftId), file);
    const arrive = () => local.applyPulledDraftBody({ workId: id, draftId, sha256: contentHash(text) }, Buffer.from(text), { via: 'peer-sync', peerId: 'peer-a' });
    const unchanged = async () => {
      expect(existsSync(wrDraftPath(id, draftId)) ? getDraftBody(id, draftId) : null).toBe(file);
      expect(await getWork(id)).toMatchObject({ activeDraftVersionId: draftId, updatedAt, drafts: [{ id: draftId, contentHash: contentHash(text) }] });
    };
    return { id, draftId, arrive, unchanged };
  }
  const opened = async (id) => {
    const work = await local.getWorkForEditor(id);
    const { contentHash: hash } = work.drafts.find((d) => d.id === work.activeDraftVersionId);
    return { work, baseDraft: { id: work.activeDraftVersionId, contentHash: hash } };
  };

  it.each([['old', OLD], ['missing', null]])('refuses an editor save and a new version while the file is %s, then takes both on the arrived text', async (_name, file) => {
    const { id, draftId, arrive, unchanged } = await mergeRowOnly({ file });
    const { work, baseDraft } = await opened(id);
    expect(work).toMatchObject({ activeDraftBody: file ?? '', activeDraftTextPending: true });
    await expect(saveDraftBody(id, `${file ?? ''} Mine.`, { baseDraft })).rejects.toMatchObject(pending);
    await expect(snapshotDraft(id, { baseDraft })).rejects.toMatchObject(pending);
    await expect(snapshotDraft(id)).rejects.toMatchObject(pending);
    await unchanged();

    expect(await arrive()).toBe(true);
    expect(getDraftBody(id, draftId)).toBe(NEWER);
    // The page still shows the old text: neither its save nor its "save anyway" may replace the text that arrived.
    await expect(saveDraftBody(id, `${file ?? ''} Mine.`, { baseDraft })).rejects.toMatchObject({ code: ERR_DRAFT_CONFLICT });
    await expect(saveDraftBody(id, `${file ?? ''} Mine.`, { baseDraft, replacePendingText: true })).rejects.toMatchObject({ code: ERR_DRAFT_CONFLICT });
    const fresh = await opened(id);
    expect(fresh.work.activeDraftTextPending).toBeUndefined();
    const { manifest } = await saveDraftBody(id, `${NEWER} Mine.`, { baseDraft: fresh.baseDraft });
    expect((await snapshotDraft(id, { baseDraft: { id: draftId, contentHash: manifest.drafts[0].contentHash } })).drafts).toHaveLength(2);
    expect((await getWorkWithBody(id)).body).toBe(`${NEWER} Mine.`);
  });

  it('names the pending text to an editor opened before the row arrived, and saves its text when the writer says so', async () => {
    const { id, unchanged } = await mergeRowOnly();
    const baseDraft = { id: (await getWork(id)).activeDraftVersionId, contentHash: contentHash(OLD) };
    await expect(saveDraftBody(id, 'Mine.', { baseDraft })).rejects.toMatchObject(pending);
    await unchanged();
    await saveDraftBody(id, 'Mine.', { baseDraft, replacePendingText: true });
    expect((await opened(id)).work).toMatchObject({ activeDraftBody: 'Mine.', drafts: [{ contentHash: contentHash('Mine.') }] });
  });

  it('saves a file edited by hand once the writer asks for it, but not from a page that never showed it', async () => {
    const work = await createWork({ title: 'Edited in a text editor' });
    const { manifest } = await saveDraftBody(work.id, OLD);
    const before = { id: work.activeDraftVersionId, contentHash: manifest.drafts[0].contentHash };
    writeFileSync(wrDraftPath(work.id, work.activeDraftVersionId), 'By hand.');
    await expect(saveDraftBody(work.id, 'Older page.', { baseDraft: before, replacePendingText: true })).rejects.toMatchObject({ code: ERR_DRAFT_CONFLICT });
    const { work: page, baseDraft } = await opened(work.id);
    await saveDraftBody(work.id, page.activeDraftBody, { baseDraft, replacePendingText: true });
    const saved = await opened(work.id);
    expect(saved.work.activeDraftTextPending).toBeUndefined();
    expect(saved.baseDraft.contentHash).toBe(contentHash('By hand.'));
  });

  it('keeps a sprint until the text arrives, then adds it once', async () => {
    const { id, arrive, unchanged } = await mergeRowOnly({ file: null });
    const sprint = await createExercise({ workId: id });
    await finishExercise(sprint.id, { endingWords: 2, appendedText: 'Sprint text.' });
    await expect(promoteExercise(sprint.id)).rejects.toMatchObject(pending);
    await expect(promoteExercise(sprint.id)).rejects.toMatchObject(pending);
    await unchanged();
    expect((await listExercises({ workId: id }))[0]).toMatchObject({ status: 'finished', appendedText: 'Sprint text.' });

    await arrive();
    await vi.waitFor(async () => expect((await listExercises({ workId: id }))[0].promotedAt).toBeTruthy());
    expect((await getWorkWithBody(id)).body).toBe(`${NEWER}\n\nSprint text.\n`);
  });

  it.each(['body', 'all'])('retries what waits for the text when a save announces `%s`, and not for the settings alone', async (part) => {
    const retry = vi.fn();
    local.onceDraftTextArrives('draft-waiting', 'take.png', retry);
    const announce = (item) => writersRoomEvents.emit('work-changed', { workId: 'work', draftId: 'draft-waiting', part: item });
    announce('finishing');
    announce(part);
    announce(part);
    await vi.waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
  });

  it('still restores a draft from Sync conflicts', async () => {
    const { id, draftId } = await mergeRowOnly();
    await saveDraftBody(id, 'Restored.', { draftId });
    expect(await getWorkWithBody(id)).toMatchObject({ body: 'Restored.', textPending: false });
  });

  it('does not call a new empty draft pending', async () => {
    const { id, activeDraftVersionId } = await createWork({ title: 'Blank' });
    rmSync(wrDraftPath(id, activeDraftVersionId));
    const { work, baseDraft } = await opened(id);
    expect(work.activeDraftTextPending).toBeUndefined();
    expect((await saveDraftBody(id, 'First line.', { baseDraft })).body).toBe('First line.');
  });
});

describe('work-changed announcements', () => {
  it('names the part each durable write changed and stays silent for a refused write', async () => {
    const work = await createWork({ title: 'Announced', kind: 'screenplay' });
    const draftId = work.activeDraftVersionId;
    const seen = [];
    const record = (payload) => seen.push(payload);
    writersRoomEvents.on('work-changed', record);
    try {
      const saved = await saveDraftBody(work.id, 'EXT. PIER - DAY\nA boat.');
      await saveDraftSoundtrack(work.id, draftId, { tracks: [], baseRevision: null });
      const first = await saveDraftFinishing(work.id, draftId, { filmLook: null, frame: { aspect: '16:9', height: 1080 }, shots: {}, baseRevision: null });
      expect(first).not.toHaveProperty('frame'); // the default frame is stored as absent
      const hash = saved.manifest.drafts[0].contentHash;
      await saveDraftPreviz(work.id, draftId, { previz: { cast: [], shots: {} }, baseRevision: null, baseContentHash: hash });
      await updateWork(work.id, { title: 'Renamed' });
      const version = await snapshotDraft(work.id, { label: 'Second' });
      const second = version.activeDraftVersionId;
      await setActiveDraft(work.id, draftId);
      expect(seen).toEqual([
        { workId: work.id, draftId, part: 'body' },
        { workId: work.id, draftId, part: 'soundtrack' },
        { workId: work.id, draftId, part: 'finishing' },
        { workId: work.id, draftId, part: 'previz' },
        { workId: work.id, draftId: null, part: 'meta' },
        { workId: work.id, draftId: second, part: 'body' },
        { workId: work.id, draftId, part: 'body' },
      ]);
      seen.length = 0;
      await expect(saveDraftFinishing(work.id, draftId, { filmLook: null, shots: {}, baseRevision: 'stale' })).rejects.toMatchObject({ status: 409 });
      expect(seen).toEqual([]);
    } finally {
      writersRoomEvents.off('work-changed', record);
    }
  });
});

describe('work lifecycle announcements', () => {
  it('announces a created and a deleted work as a meta change', async () => {
    const seen = [];
    const record = (payload) => seen.push(payload);
    writersRoomEvents.on('work-changed', record);
    try {
      const work = await createWork({ title: 'Lifecycle', kind: 'screenplay' });
      expect(seen).toEqual([{ workId: work.id, draftId: work.activeDraftVersionId, part: 'meta' }]);
      seen.length = 0;
      await deleteWork(work.id);
      expect(seen).toEqual([{ workId: work.id, draftId: null, part: 'meta' }]);
    } finally {
      writersRoomEvents.off('work-changed', record);
    }
  });
});

describe('exercise sessions', () => {
  it('creates a running exercise tied to a work', async () => {
    const work = await createWork({ title: 'Exercise Target' });
    const ex = await createExercise({ workId: work.id, prompt: 'free-write', startingWords: 100 });
    expect(ex.id).toMatch(/^wr-ex-/);
    expect(ex.status).toBe('running');
    expect(ex.workId).toBe(work.id);
    expect(ex.durationSeconds).toBe(600);
  });

  it('clamps duration to [60, 3600] seconds', async () => {
    const tooShort = await createExercise({ durationSeconds: 10 });
    expect(tooShort.durationSeconds).toBe(60);
    const tooLong = await createExercise({ durationSeconds: 99999 });
    expect(tooLong.durationSeconds).toBe(3600);
  });

  it('rejects creating an exercise tied to a missing work', async () => {
    await expect(createExercise({ workId: 'wr-work-deadbeef-1234-5678-aaaa-bbbbccccdddd' }))
      .rejects.toThrow(/not found/i);
  });

  it('finishExercise computes wordsAdded delta and seals the session', async () => {
    const start = Date.now();
    const ex = await createExercise({ startingWords: 50 });
    const finished = await finishExercise(ex.id, { endingWords: 175 });
    expect(finished.status).toBe('finished');
    expect(finished.wordsAdded).toBe(125);
    const finishedAtMs = Date.parse(finished.finishedAt);
    expect(finishedAtMs).toBeGreaterThanOrEqual(start);
    expect(finishedAtMs).toBeLessThanOrEqual(Date.now() + 1);

    // Finishing or discarding a settled session should be rejected.
    await expect(finishExercise(ex.id, { endingWords: 200 }))
      .rejects.toThrow(/already settled/i);
    await expect(discardExercise(ex.id))
      .rejects.toThrow(/already settled/i);
  });

  it('finishExercise clamps wordsAdded at 0 and defaults missing endingWords', async () => {
    // User backspaced past the starting word count → delta should not go negative.
    const ex1 = await createExercise({ startingWords: 200 });
    const finished1 = await finishExercise(ex1.id, { endingWords: 150 });
    expect(finished1.wordsAdded).toBe(0);
    expect(finished1.endingWords).toBe(150);

    // Caller forgot to send endingWords → fall back to startingWords (delta 0),
    // not 0 (which would have produced a -200 delta on the previous version).
    const ex2 = await createExercise({ startingWords: 200 });
    const finished2 = await finishExercise(ex2.id, {});
    expect(finished2.wordsAdded).toBe(0);
    expect(finished2.endingWords).toBe(200);
  });

  it('promoteExercise appends trimmed sprint text and preserves the active draft references', async () => {
    const work = await createWork({ title: 'Promotion' });
    await saveDraftBody(work.id, 'Existing draft', { referencedIngredientIds: ['cat-char-1'] });
    const exercise = await createExercise({ workId: work.id });
    await finishExercise(exercise.id, { appendedText: '  Sprint ending  ' });

    const result = await promoteExercise(exercise.id);
    expect(result.work.activeDraftBody).toBe('Existing draft\n\nSprint ending\n');
    expect(result.work.drafts[0].wordCount).toBe(4);
    expect(result.work.drafts[0].referencedIngredientIds).toEqual(['cat-char-1']);
    expect(result.exercise.promotedAt).toBeTruthy();
    expect(result.exercise.promotedDraftVersionId).toBe(work.activeDraftVersionId);
    await expect(promoteExercise(exercise.id)).rejects.toThrow(/already promoted/i);
  });

  it('promoteExercise rejects unfinished, standalone, and empty exercises', async () => {
    const work = await createWork({ title: 'Promotion guards' });
    const running = await createExercise({ workId: work.id });
    await expect(promoteExercise(running.id)).rejects.toThrow(/finished/i);

    const standalone = await createExercise({});
    await finishExercise(standalone.id, { appendedText: 'Text' });
    await expect(promoteExercise(standalone.id)).rejects.toThrow(/linked/i);

    const empty = await createExercise({ workId: work.id });
    await finishExercise(empty.id, { appendedText: '   ' });
    await expect(promoteExercise(empty.id)).rejects.toThrow(/no text/i);
    await expect(promoteExercise('wr-ex-missing')).rejects.toThrow(/not found/i);
  });

  it('appends a sprint once when concurrent promotion requests overlap', async () => {
    const work = await createWork({ title: 'Concurrent promotion' });
    await saveDraftBody(work.id, 'Existing draft', { referencedIngredientIds: ['cat-char-1'] });
    const exercise = await createExercise({ workId: work.id });
    await finishExercise(exercise.id, { appendedText: 'Sprint ending' });

    const results = await Promise.allSettled([promoteExercise(exercise.id), promoteExercise(exercise.id)]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')?.reason.message).toMatch(/already promoted/i);
    const { manifest, body } = await getWorkWithBody(work.id);
    expect(body).toBe('Existing draft\n\nSprint ending\n');
    expect(manifest.drafts[0]).toMatchObject({ wordCount: 4, referencedIngredientIds: ['cat-char-1'] });
    expect((await listExercises({ workId: work.id }))[0].promotedDraftVersionId).toBe(manifest.activeDraftVersionId);
  });

  it('discardExercise marks the session as discarded', async () => {
    const ex = await createExercise({});
    const discarded = await discardExercise(ex.id);
    expect(discarded.status).toBe('discarded');
  });

  it('listExercises filters by workId', async () => {
    const w1 = await createWork({ title: 'W1' });
    const w2 = await createWork({ title: 'W2' });
    await createExercise({ workId: w1.id });
    await createExercise({ workId: w2.id });
    await createExercise({});

    expect(await listExercises({ workId: w1.id })).toHaveLength(1);
    expect(await listExercises({ workId: w2.id })).toHaveLength(1);
    expect(await listExercises()).toHaveLength(3);
  });
});

describe('live mode (Phase 5)', () => {
  it('resolveLiveMode falls back to defaults for a work that never opted in', async () => {
    const work = await createWork({ title: 'Fresh' });
    const live = resolveLiveMode(work);
    expect(live.enabled).toBe(false);
    expect(live.debounceMs).toBe(DEFAULT_LIVE_MODE.debounceMs);
    expect(live.dailyCallBudget).toBe(DEFAULT_LIVE_MODE.dailyCallBudget);
    expect(live.dailyRenderBudget).toBe(DEFAULT_LIVE_MODE.dailyRenderBudget);
    expect(live.usage).toEqual({ date: null, count: 0 });
    expect(live.renderUsage).toEqual({ date: null, count: 0 });
  });

  it('updateWork partial-merges liveMode knobs without clobbering siblings', async () => {
    const work = await createWork({ title: 'Live' });
    const a = await updateWork(work.id, { liveMode: { enabled: true } });
    expect(a.liveMode.enabled).toBe(true);
    expect(a.liveMode.debounceMs).toBe(DEFAULT_LIVE_MODE.debounceMs);

    const b = await updateWork(work.id, { liveMode: { debounceMs: 5000 } });
    expect(b.liveMode.enabled).toBe(true); // preserved
    expect(b.liveMode.debounceMs).toBe(5000);

    // The distinct render budget merges independently of the suggest budget.
    const c = await updateWork(work.id, { liveMode: { dailyRenderBudget: 7 } });
    expect(c.liveMode.dailyRenderBudget).toBe(7);
    expect(c.liveMode.dailyCallBudget).toBe(DEFAULT_LIVE_MODE.dailyCallBudget); // preserved
    expect(c.liveMode.enabled).toBe(true); // preserved
  });

  it('updateWork strips client-supplied usage counters (both server-owned)', async () => {
    const work = await createWork({ title: 'Guard' });
    await updateWork(work.id, { liveMode: { enabled: true } });
    await reserveLiveModeBudget(work.id, 'suggestion'); // suggest count -> 1 today
    await reserveLiveModeBudget(work.id, 'render'); // render count -> 1 today
    const tampered = await updateWork(work.id, {
      liveMode: {
        enabled: true,
        usage: { date: '1999-01-01', count: 9999 },
        renderUsage: { date: '1999-01-01', count: 9999 },
      },
    });
    // Both crafted counters are dropped — the real counters are preserved.
    expect(tampered.liveMode.usage.count).toBe(1);
    expect(tampered.liveMode.usage.date).not.toBe('1999-01-01');
    expect(tampered.liveMode.renderUsage.count).toBe(1);
    expect(tampered.liveMode.renderUsage.date).not.toBe('1999-01-01');
  });

  it('suggestion reservations increment within a day and roll over on a new UTC day', async () => {
    const work = await createWork({ title: 'Budget' });
    await updateWork(work.id, { liveMode: { enabled: true } });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-03T10:00:00Z'));
    const { live: u1 } = await reserveLiveModeBudget(work.id, 'suggestion');
    expect(u1.usage).toEqual({ date: '2026-06-03', count: 1 });
    const { live: u2 } = await reserveLiveModeBudget(work.id, 'suggestion');
    expect(u2.usage).toEqual({ date: '2026-06-03', count: 2 });

    // New UTC day resets the counter to 1.
    vi.setSystemTime(new Date('2026-06-04T00:05:00Z'));
    const { live: u3 } = await reserveLiveModeBudget(work.id, 'suggestion');
    expect(u3.usage).toEqual({ date: '2026-06-04', count: 1 });
  });

  it('a render reservation bumps a counter independent of the suggest counter', async () => {
    const work = await createWork({ title: 'RenderBudget' });
    await updateWork(work.id, { liveMode: { enabled: true } });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-03T10:00:00Z'));
    await reserveLiveModeBudget(work.id, 'suggestion'); // suggest -> 1

    const { live: r1 } = await reserveLiveModeBudget(work.id, 'render');
    expect(r1.renderUsage).toEqual({ date: '2026-06-03', count: 1 });
    expect(r1.usage).toEqual({ date: '2026-06-03', count: 1 }); // suggest untouched
    const { live: r2 } = await reserveLiveModeBudget(work.id, 'render');
    expect(r2.renderUsage).toEqual({ date: '2026-06-03', count: 2 });

    // New UTC day resets the render counter to 1.
    vi.setSystemTime(new Date('2026-06-04T00:05:00Z'));
    const { live: r3 } = await reserveLiveModeBudget(work.id, 'render');
    expect(r3.renderUsage).toEqual({ date: '2026-06-04', count: 1 });
  });
});

// ---------------------------------------------------------------------------
// Retrospective five-stage evolution lens anchored to manuscript segments
// (#6445, epic #6418). Synthetic manuscripts only — never a real instance
// record.
// ---------------------------------------------------------------------------

// A short two-chapter manuscript. `# Ledger` is seg-001, `# Harbor` is seg-002.
const MANUSCRIPT = [
  '# Ledger',
  '',
  'She balanced the books before she balanced anything else.',
  '',
  '# Harbor',
  '',
  'She let the boat go without counting what it cost her.',
  '',
].join('\n');

const lensCharacter = (name, outcome, evidence, extra = {}) => ({
  name,
  evolution: {
    outcome,
    stages: [{
      stageId: 'final-proof',
      characterChoice: 'She lets the boat go.',
      evidence,
      ...extra,
    }],
  },
});

describe('retrospective evolution-lens anchors (#6445)', () => {
  const segments = () => buildSegmentIndex(MANUSCRIPT);

  it('maps every segment id to the prose it currently covers', () => {
    const { segmentIds } = segmentEvidenceRefs(segments(), MANUSCRIPT);
    expect([...segmentIds.keys()]).toEqual(['seg-001', 'seg-002']);
    expect(segmentIds.get('seg-002')).toContain('let the boat go');
    expect(segmentIds.get('seg-001')).not.toContain('let the boat go');
  });

  it('renders nothing at all when no character carries a lens', () => {
    const cast = [{ name: 'Wren Calloway', lie: 'I only matter while I am useful.' }];
    expect(renderWorkCharacterEvolutions(cast, { segmentIndex: segments(), text: MANUSCRIPT })).toBeNull();
    expect(renderWorkCharacterEvolutions([], { segmentIndex: segments(), text: MANUSCRIPT })).toBeNull();
  });

  it('annotates a resolving, quote-matched anchor as anchored', () => {
    const cast = [lensCharacter('Wren Calloway', 'full-change', {
      segmentId: 'seg-002', anchorQuote: 'let the boat go',
    })];
    const block = renderWorkCharacterEvolutions(cast, { segmentIndex: segments(), text: MANUSCRIPT });
    expect(block).toContain('declared outcome: full-change');
    expect(block).toContain('segment seg-002');
    expect(block).toContain('[anchored]');
  });

  it('marks an anchor stale — keeping the authored prose — once its segment is gone', () => {
    const shortened = '# Ledger\n\nShe balanced the books before she balanced anything else.\n';
    const cast = [lensCharacter('Wren Calloway', 'full-change', {
      segmentId: 'seg-002', anchorQuote: 'let the boat go',
    })];
    const block = renderWorkCharacterEvolutions(cast, {
      segmentIndex: buildSegmentIndex(shortened), text: shortened,
    });
    expect(block).toContain('[stale]');
    expect(block).not.toContain('[anchored]');
    // Preserved, never silently dropped: the prose and the re-anchoring quote
    // both survive so the writer can re-point the stage.
    expect(block).toContain('choice: She lets the boat go.');
    expect(block).toContain('let the boat go');
  });

  it('marks an anchor stale when renumbering leaves the id on a different passage', () => {
    // A new opening chapter renumbers everything below it: the old `seg-002`
    // still EXISTS, and now covers prose the stage was never written for. The
    // quote is what catches it — an existence check alone would read "anchored".
    const expanded = `# Prologue\n\nThe harbor master kept his own ledger.\n\n${MANUSCRIPT}`;
    const cast = [lensCharacter('Wren Calloway', 'full-change', {
      segmentId: 'seg-002', anchorQuote: 'let the boat go',
    })];
    const block = renderWorkCharacterEvolutions(cast, {
      segmentIndex: buildSegmentIndex(expanded), text: expanded,
    });
    expect(block).toContain('[stale]');
    expect(block).not.toContain('[anchored]');
  });

  it('reports an unquoted anchor as resolved but never invents a quote check', () => {
    const cast = [lensCharacter('Wren Calloway', 'partial-open', { segmentId: 'seg-001' })];
    const block = renderWorkCharacterEvolutions(cast, { segmentIndex: segments(), text: MANUSCRIPT });
    expect(block).toContain('[anchored]');
    expect(block).not.toContain('quote');
  });

  it('reports a quote with no segment as unverified rather than proven', () => {
    const cast = [lensCharacter('Wren Calloway', 'full-change', { anchorQuote: 'let the boat go' })];
    const block = renderWorkCharacterEvolutions(cast, { segmentIndex: segments(), text: MANUSCRIPT });
    expect(block).toContain('[unverified]');
    expect(block).not.toContain('[anchored]');
  });

  it('carries all four declared outcomes verbatim, including the two that are endings', () => {
    const cast = [
      lensCharacter('Wren Calloway', 'full-change', { segmentId: 'seg-002', anchorQuote: 'let the boat go' }),
      lensCharacter('Dov Marchetti', 'tragic-refusal', { segmentId: 'seg-001', anchorQuote: 'balanced the books' }),
      lensCharacter('Ilsa Renn', 'flat-testing', { segmentId: 'seg-001', anchorQuote: 'balanced the books' }),
      lensCharacter('Peto Vane', 'partial-open', { segmentId: 'seg-002', anchorQuote: 'let the boat go' }),
    ];
    const block = renderWorkCharacterEvolutions(cast, { segmentIndex: segments(), text: MANUSCRIPT });
    for (const outcome of ['full-change', 'tragic-refusal', 'flat-testing', 'partial-open']) {
      expect(block).toContain(`declared outcome: ${outcome}`);
    }
    // One block per character, each nested under its own name.
    for (const name of ['Wren Calloway', 'Dov Marchetti', 'Ilsa Renn', 'Peto Vane']) {
      expect(block).toContain(`- ${name}`);
    }
  });

  it('renders an undeclared lens as undeclared rather than assuming an outcome', () => {
    const cast = [lensCharacter('Wren Calloway', null, { segmentId: 'seg-002', anchorQuote: 'let the boat go' })];
    const block = renderWorkCharacterEvolutions(cast, { segmentIndex: segments(), text: MANUSCRIPT });
    expect(block).toContain('declared outcome: undeclared');
  });

  it('tolerates a work with no draft body at all', () => {
    const cast = [lensCharacter('Wren Calloway', 'full-change', { segmentId: 'seg-001' })];
    const block = renderWorkCharacterEvolutions(cast, {});
    // Nothing to resolve against — unverified, never anchored.
    expect(block).toContain('[unverified]');
  });
});


describe('library snapshot pages', () => {
  it('filters and sorts the full library before paging, including literal wildcard characters', async () => {
    await createWork({ title: 'Winter 20%', kind: 'screenplay' });
    await createWork({ title: 'Spring 20%', kind: 'screenplay' });
    await createWork({ title: 'Autumn 20%', kind: 'essay' });
    await createWork({ title: 'Summer 2000', kind: 'screenplay' });
    const page = await local.listWorksPage({ kind: 'screenplay', q: ' 20% ', sort: 'title', limit: 1 });
    expect(page.total).toBe(2);
    expect(page.items.map(item => item.title)).toEqual(['Spring 20%']);
    const next = await local.listWorksPage({ cursor: page.nextCursor, limit: 1 });
    expect(next.items.map(item => item.title)).toEqual(['Winter 20%']);
    expect((await local.listWorksPage({ q: 'AUTUMN' })).items.map(item => item.kind)).toEqual(['essay']);
  });

  it('finds a work by its script after its title matches, and shows the matching line', async () => {
    const byTitle = await createWork({ title: 'Lighthouse keeper', kind: 'screenplay' });
    const byScript = await createWork({ title: 'Quiet harbor', kind: 'screenplay' });
    const other = await createWork({ title: 'Far field', kind: 'screenplay' });
    await saveDraftBody(byScript.id, 'INT. QUAY - DAWN\nA beam from the lighthouse sweeps the water.\n');
    await saveDraftBody(other.id, 'EXT. FIELD - DAY\nWheat.\n');
    const page = await local.listWorksPage({ q: 'LIGHTHOUSE' });
    expect(page.items.map(item => [item.title, item.scriptMatch])).toEqual([
      ['Lighthouse keeper', undefined],
      ['Quiet harbor', 'A beam from the lighthouse sweeps the water.'],
    ]);
    expect(page.total).toBe(2);
    expect(byTitle.id).toBe(page.items[0].id);
    // A heading word is found, and a query under three characters stays title-only.
    expect((await local.listWorksPage({ q: 'quay' })).items.map(item => item.title)).toEqual(['Quiet harbor']);
    expect((await local.listWorksPage({ q: 'qu' })).items.map(item => item.title)).toEqual(['Quiet harbor']);
    expect((await local.listWorksPage({ q: 'wh' })).items).toEqual([]);
  });

  it('filters by status before paging: active excludes complete and archived', async () => {
    const drafting = await createWork({ title: 'Drafting', kind: 'screenplay' });
    const done = await createWork({ title: 'Done', kind: 'screenplay' });
    const shelved = await createWork({ title: 'Shelved', kind: 'screenplay' });
    await updateWork(done.id, { status: 'complete' });
    await updateWork(shelved.id, { status: 'archived' });
    const titles = async status => (await local.listWorksPage({ status, sort: 'title' })).items.map(item => item.title);
    expect(await titles('active')).toEqual([drafting.title]);
    expect(await titles('complete')).toEqual(['Done']);
    expect(await titles('complete,archived')).toEqual(['Done', 'Shelved']);
    expect((await local.listWorksPage({ status: 'archived' })).total).toBe(1);
  });

  it('holds membership across equal timestamps, edits, inserts and deletions; expires with restart guidance', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const created = await Promise.all(['A', 'B', 'C', 'D'].map(title => createWork({ title, kind: 'short-story' })));
    const ordered = created.map(work => work.id).sort();
    const first = await local.listWorksPage({ limit: 2 });
    expect(first.items.map(work => work.id)).toEqual(ordered.slice(0, 2));
    vi.setSystemTime(new Date('2026-01-01T00:01:00Z'));
    await updateWork(ordered[3], { title: 'Edited' });
    await deleteWork(ordered[2]);
    await createWork({ title: 'New arrival', kind: 'short-story' });
    const second = await local.listWorksPage({ limit: 2, cursor: first.nextCursor });
    expect(second.items.map(work => work.id)).toEqual([ordered[3]]);
    expect(second.items[0].title).toBe('Edited');
    expect(second.total).toBe(4);
    expect(second.nextCursor).toBeNull();
    vi.setSystemTime(new Date('2026-01-01T00:06:00Z'));
    await expect(local.listWorksPage({ cursor: first.nextCursor })).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' });
    expect((await local.listWorksPage({ limit: 100 })).items).toHaveLength(4);
  });
});

// These public workflow regressions hold the first write after its pre-image
// read, so followers would deterministically overwrite it without serialization.
describe('per-work mutation serialization', () => {
  async function overlap(workId, first, following) {
    let entered;
    const reached = new Promise((resolve) => { entered = resolve; });
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    beforeWorkWrite = async (manifest) => {
      if (manifest.id === workId) {
        beforeWorkWrite = async () => {};
        entered();
        await held;
      }
    };
    const pending = first();
    await reached;
    const followers = following();
    // Let followers reach their reads if they aren't properly queued.
    await new Promise((resolve) => setImmediate(resolve));
    release();
    return Promise.all([pending, ...followers]);
  }

  it('snapshots the completed autosave and preserves concurrent metadata, links and usage', async () => {
    const work = await createWork({ title: 'Original' });
    await updateWork(work.id, { liveMode: { enabled: true } });
    const text = '# Chapter one\nFresh prose for the checkpoint.';
    await overlap(work.id,
      () => saveDraftBody(work.id, text, { referencedIngredientIds: ['ingredient-1'] }),
      () => [
        snapshotDraft(work.id, { label: 'Checkpoint' }),
        updateWork(work.id, { title: 'Renamed' }),
        local.linkToPipeline(work.id, { seriesId: 'series-1', issueId: 'issue-1' }),
        local.linkToCreativeDirector(work.id, { projectId: 'project-1' }),
        reserveLiveModeBudget(work.id, 'suggestion'), reserveLiveModeBudget(work.id, 'suggestion'),
        reserveLiveModeBudget(work.id, 'render'),
      ]);
    const { manifest, body } = await getWorkWithBody(work.id);
    expect(body).toBe(text);
    expect(manifest).toMatchObject({ title: 'Renamed', pipelineSeriesId: 'series-1', cdProjectId: 'project-1' });
    expect(manifest.drafts).toHaveLength(2);
    for (const draft of manifest.drafts) {
      expect(draft).toMatchObject({ contentHash: contentHash(text), wordCount: countWords(text), referencedIngredientIds: ['ingredient-1'] });
      expect(await getDraftBody(work.id, draft.id)).toBe(text);
    }
    expect(resolveLiveMode(manifest).usage.count).toBe(2);
    expect(resolveLiveMode(manifest).renderUsage.count).toBe(1);
  });

  it('saves into the newly active snapshot and keeps draft switching ordered', async () => {
    const work = await createWork({ title: 'Versions' });
    await saveDraftBody(work.id, 'Original body');
    await overlap(work.id,
      () => snapshotDraft(work.id),
      () => [saveDraftBody(work.id, 'Revised body'), setActiveDraft(work.id, work.activeDraftVersionId)]);
    const manifest = await getWork(work.id);
    expect(manifest.drafts).toHaveLength(2);
    expect(manifest.activeDraftVersionId).toBe(work.activeDraftVersionId);
    expect(await getDraftBody(work.id, manifest.drafts[0].id)).toBe('Original body');
    expect(await getDraftBody(work.id, manifest.drafts[1].id)).toBe('Revised body');
    expect(manifest.drafts[1].contentHash).toBe(contentHash('Revised body'));
  });

  it('serializes deletion behind saves and continues after rejected mutations', async () => {
    const work = await createWork({ title: 'Delete' });
    await expect(updateWork(work.id, { title: '' })).rejects.toThrow(/title required/i);
    await overlap(work.id, () => saveDraftBody(work.id, 'Final body'), () => [deleteWork(work.id)]);
    await expect(getWork(work.id)).rejects.toThrow(/not found/i);
  });

  it('verifies expectedContentHash inside queueWorkWrite against an in-flight overlapping save', async () => {
    const work = await createWork({ title: 'Concurrent CAS' });
    const d1 = work.activeDraftVersionId;
    await saveDraftBody(work.id, 'Baseline prose.');

    await expect(overlap(
      work.id,
      () => saveDraftBody(work.id, 'Author manual edit.'),
      () => [saveDraftBody(work.id, 'Stale async write.', {
        draftId: d1,
        expectedContentHash: contentHash('Baseline prose.'),
      })],
    )).rejects.toMatchObject({ status: 409, code: ERR_DRAFT_CONFLICT });

    expect(await getDraftBody(work.id, d1)).toBe('Author manual edit.');
    expect((await getWork(work.id)).drafts[0].contentHash).toBe(contentHash('Author manual edit.'));
  });

});

// A peer push lands while a local mutator is paused between its read and its
// write. Without the shared queues the resumed mutator writes its stale snapshot
// over the merge.
describe('local mutations against peer sync', () => {
  const future = (ms = 60_000) => new Date(Date.now() + ms).toISOString();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  /** Start `local`, hold its store write, deliver `merge`, then let both finish. */
  async function pushDuring(localWrite, merge) {
    let entered;
    const reached = new Promise((resolve) => { entered = resolve; });
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const pause = async () => {
      beforeWorkWrite = async () => {};
      beforeBodylessWrite = async () => {};
      entered();
      await held;
    };
    beforeWorkWrite = pause;
    beforeBodylessWrite = pause;
    const pending = localWrite();
    await reached;
    const merged = merge();
    await settle();
    release();
    return Promise.all([pending, merged]);
  }

  const withPeerDraft = (work, extra = {}) => ({
    ...work,
    drafts: [...work.drafts, {
      id: 'wr-draft-22222222-2222-2222-2222-222222222222', label: 'Draft 2',
      contentFile: 'drafts/wr-draft-22222222-2222-2222-2222-222222222222.md',
      contentHash: contentHash('peer prose'), wordCount: 2, segmentIndex: [],
      createdAt: new Date().toISOString(), createdFromVersionId: work.activeDraftVersionId,
    }],
    updatedAt: future(),
    ...extra,
  });

  it('announces each work a peer sync changed or removed, and none it left alone', async () => {
    const { recordEvents } = await import('../sharing/recordEvents.js');
    const seen = [];
    const listener = (event) => seen.push(event);
    recordEvents.on('invalidated', listener);
    try {
      const work = await createWork({ title: 'Announced work' });
      const stale = { ...work, title: 'Stale', updatedAt: '2000-01-01T00:00:00.000Z' };
      await sync.mergeWorksFromSync([stale]);
      expect(seen).toEqual([]);
      await sync.mergeWorksFromSync([{ ...work, title: 'Newer', updatedAt: future(1) }]);
      expect(seen).toEqual([{ recordKind: 'writersRoomWork', recordId: work.id }]);
      seen.length = 0;
      await sync.mergeWorksFromSync([{ ...work, deleted: true, deletedAt: future(2), updatedAt: future(2) }]);
      expect(seen).toEqual([{ recordKind: 'writersRoomWork', recordId: work.id, deleted: true }]);
    } finally {
      recordEvents.off('invalidated', listener);
    }
  });

  it('keeps a newer peer draft version and journals the local save it replaced', async () => {
    const work = await createWork({ title: 'Shared work' });
    await sync.mergeWorksFromSync([{ ...work, title: 'Synced work', updatedAt: future(1) }]);
    const baseline = await getWork(work.id);
    const peer = withPeerDraft(baseline);
    const [, merged] = await pushDuring(
      () => saveDraftBody(work.id, 'Local prose'),
      () => sync.mergeWorksFromSync([peer], { source: { via: 'peer-sync', peerId: 'peer-a' } }),
    );
    expect(merged).toEqual({ applied: true, count: 1 });
    const stored = await getWork(work.id);
    expect(stored.drafts.map((d) => d.label)).toEqual(['Draft 1', 'Draft 2']);
    expect(stored.updatedAt).toBe(peer.updatedAt);
    // The local prose survives on disk, and the manifest it replaced is journaled.
    expect(await getDraftBody(work.id, work.activeDraftVersionId)).toBe('Local prose');
    const journal = await conflictJournalStore().loadAll();
    expect(JSON.stringify(journal)).toContain(contentHash('Local prose'));
  });

  it('keeps the usage bump and the peer draft without moving updatedAt backward', async () => {
    const work = await createWork({ title: 'Usage' });
    await updateWork(work.id, { liveMode: { enabled: true } });
    const peer = withPeerDraft(work);
    await pushDuring(() => reserveLiveModeBudget(work.id, 'suggestion'), () => sync.mergeWorksFromSync([peer]));
    const stored = await getWork(work.id);
    expect(stored.drafts).toHaveLength(2);
    expect(stored.updatedAt).toBe(peer.updatedAt);
    expect(resolveLiveMode(stored).usage.count).toBe(1);
  });

  it('does not resurrect a work tombstoned by a peer', async () => {
    const work = await createWork({ title: 'Deleted by a peer' });
    const at = future();
    await pushDuring(
      () => saveDraftBody(work.id, 'Late local prose'),
      () => sync.mergeWorksFromSync([{ ...work, deleted: true, deletedAt: at, updatedAt: at }]),
    );
    await expect(getWork(work.id)).rejects.toThrow(/not found/i);
    expect((await sync.getWorkForSync(work.id)).deleted).toBe(true);
  });

  it('does not prune a tombstone a queued merge revives', async () => {
    const work = await createWork({ title: 'Revived' });
    const old = '2020-01-01T00:00:00.000Z';
    beforeWorkWrite = async () => {};
    await sync.mergeWorksFromSync([{ ...work, deleted: true, deletedAt: old, updatedAt: future() }]);
    const results = await Promise.all([
      sync.mergeWorksFromSync([{ ...work, updatedAt: future(120_000) }]),
      sync.pruneTombstonedWorks(Date.parse('2021-01-01T00:00:00.000Z')),
    ]);
    expect(results[1]).toEqual({ pruned: 0 });
    expect((await getWork(work.id)).title).toBe('Revived');
    expect(existsSync(wrWorkDir(work.id))).toBe(true);
  });

  it('defers pruning while a backup snapshot is open', async () => {
    const work = await createWork({ title: 'Held' });
    const old = '2020-01-01T00:00:00.000Z';
    const cutoff = Date.parse('2021-01-01T00:00:00.000Z');
    await sync.mergeWorksFromSync([{ ...work, deleted: true, deletedAt: old, updatedAt: future() }]);
    const release = await acquireBackupSnapshotCut();
    try {
      expect(await sync.pruneTombstonedWorks(cutoff)).toEqual({ pruned: 0 });
      expect(existsSync(wrWorkDir(work.id))).toBe(true);
    } finally {
      release();
    }
    expect(await sync.pruneTombstonedWorks(cutoff)).toEqual({ pruned: 1 });
    expect(existsSync(wrWorkDir(work.id))).toBe(false);
  });

  it.each([
    ['finishExercise', (id) => finishExercise(id, { endingWords: 5 })],
    ['discardExercise', (id) => discardExercise(id)],
    ['restoreExercise', (id) => local.restoreExercise(id, { prompt: 'restored' })],
  ])('%s does not overwrite a newer peer exercise', async (_name, mutate) => {
    const exercise = await createExercise({ prompt: 'go' });
    const peer = { ...exercise, prompt: 'peer prompt', updatedAt: future() };
    await pushDuring(() => mutate(exercise.id), () => sync.mergeExercisesFromSync([peer]));
    expect((await sync.getExerciseForSync(exercise.id)).prompt).toBe('peer prompt');
  });

  it.each([
    ['restoreFolder', (id) => local.restoreFolder(id, { name: 'restored' })],
    ['deleteFolder', (id) => deleteFolder(id)],
  ])('%s does not overwrite a newer peer folder', async (_name, mutate) => {
    const folder = await createFolder({ name: 'Local' });
    const peer = { ...folder, name: 'Peer name', updatedAt: future() };
    await pushDuring(() => mutate(folder.id), () => sync.mergeFoldersFromSync([peer]));
    expect(await sync.getFolderForSync(folder.id)).toMatchObject({ name: 'Peer name', deleted: false });
  });
});
