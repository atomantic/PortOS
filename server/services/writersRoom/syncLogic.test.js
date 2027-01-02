/**
 * Writers Room sync logic (#1565) — pure transforms, no DB / no disk.
 *
 * Mirrors creativeDirector/projectsLogic's sanitize + LWW-merge coverage: the
 * "drop on the floor" contract for malformed payloads, the soft-delete trio
 * normalization, last-writer-wins on `updatedAt` (tombstone-aware), and the
 * draft-version → file-body asset entry extraction (with path-segment validation).
 */

import { describe, it, expect } from 'vitest';
import {
  sanitizeWorkForSync, mergeWorkRecord, draftAssetEntries,
  WRITERS_ROOM_WORK_KIND, WRITERS_ROOM_DRAFT_ASSET_KIND,
  WRITERS_ROOM_FOLDER_KIND, WRITERS_ROOM_EXERCISE_KIND,
  sanitizeFolderForSync, mergeFolderRecord,
  sanitizeExerciseForSync, mergeExerciseRecord,
} from './syncLogic.js';
import { sanitizeRecordForWire } from '../../lib/syncWire.js';

const WORK = 'wr-work-11111111-1111-1111-1111-111111111111';
const DRAFT = 'wr-draft-22222222-2222-2222-2222-222222222222';
const FOLDER = 'wr-folder-44444444-4444-4444-4444-444444444444';
const EXERCISE = 'wr-ex-55555555-5555-5555-5555-555555555555';

const work = (extra = {}) => ({
  id: WORK,
  title: 'A Tale',
  kind: 'short-story',
  status: 'drafting',
  activeDraftVersionId: DRAFT,
  drafts: [{ id: DRAFT, label: 'Draft 1', contentFile: `drafts/${DRAFT}.md`, contentHash: 'h', wordCount: 3, segmentIndex: [], createdAt: '2026-01-01T00:00:00.000Z' }],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  ...extra,
});

describe('sanitizeWorkForSync', () => {
  it('drops non-objects, missing ids, and ids that are not valid work ids', () => {
    expect(sanitizeWorkForSync(null)).toBeNull();
    expect(sanitizeWorkForSync([])).toBeNull();
    expect(sanitizeWorkForSync({ title: 'no id' })).toBeNull();
    expect(sanitizeWorkForSync({ id: '' })).toBeNull();
    // Unstorable id (not WORK_ID_RE) — would throw in the path layer / plant an
    // unaddressable row, so it's dropped before merge.
    expect(sanitizeWorkForSync({ id: 'not-a-work' })).toBeNull();
    expect(sanitizeWorkForSync({ id: '../etc/passwd' })).toBeNull();
    // A real work id passes.
    expect(sanitizeWorkForSync(work())?.id).toBe(WORK);
  });

  it('normalizes the soft-delete trio and preserves the body verbatim', () => {
    const s = sanitizeWorkForSync(work());
    expect(s.deleted).toBe(false);
    expect(s.deletedAt).toBeNull();
    expect(s.title).toBe('A Tale');
    expect(s.drafts).toHaveLength(1);
  });

  it('clears a stray deletedAt when deleted is false, keeps it when true', () => {
    expect(sanitizeWorkForSync(work({ deleted: false, deletedAt: '2026-02-01T00:00:00.000Z' })).deletedAt).toBeNull();
    const tomb = sanitizeWorkForSync(work({ deleted: true, deletedAt: '2026-02-01T00:00:00.000Z' }));
    expect(tomb.deleted).toBe(true);
    expect(tomb.deletedAt).toBe('2026-02-01T00:00:00.000Z');
  });

  it('defaults missing updatedAt to createdAt', () => {
    const s = sanitizeWorkForSync({ id: WORK, createdAt: '2026-03-01T00:00:00.000Z' });
    expect(s.updatedAt).toBe('2026-03-01T00:00:00.000Z');
  });

  it('drops drafts with a malformed id and clamps the active pointer', () => {
    const DRAFT2 = 'wr-draft-33333333-3333-3333-3333-333333333333';
    const s = sanitizeWorkForSync(work({
      activeDraftVersionId: '../etc/passwd',
      drafts: [
        { id: '../evil', label: 'bad' },
        { id: DRAFT, label: 'Draft 1', contentFile: `drafts/${DRAFT}.md` },
        { id: DRAFT2, label: 'Draft 2', contentFile: `drafts/${DRAFT2}.md` },
      ],
    }));
    expect(s.drafts.map((d) => d.id)).toEqual([DRAFT, DRAFT2]); // malformed dropped
    expect(s.activeDraftVersionId).toBe(DRAFT); // bad pointer clamped to first survivor
  });

  it('preserves a valid active pointer and nulls it when no drafts survive', () => {
    expect(sanitizeWorkForSync(work()).activeDraftVersionId).toBe(DRAFT);
    const empty = sanitizeWorkForSync(work({ drafts: [{ id: 'bad' }], activeDraftVersionId: 'bad' }));
    expect(empty.drafts).toEqual([]);
    expect(empty.activeDraftVersionId).toBeNull();
  });

  it('coerces a missing/non-array drafts field to [] (malformed payload)', () => {
    const noDrafts = sanitizeWorkForSync({ id: WORK, createdAt: '2026-03-01T00:00:00.000Z', activeDraftVersionId: '../x' });
    expect(noDrafts.drafts).toEqual([]);
    expect(noDrafts.activeDraftVersionId).toBeNull();
    expect(sanitizeWorkForSync(work({ drafts: 'not-an-array' })).drafts).toEqual([]);
  });
});

describe('mergeWorkRecord', () => {
  it('inserts a remote with no local counterpart', () => {
    const { next, inserted, remoteWins, changed } = mergeWorkRecord(null, work());
    expect(inserted).toBe(true);
    expect(remoteWins).toBe(true);
    expect(changed).toBe(true);
    expect(next.id).toBe(WORK);
  });

  it('drops a malformed remote (next: null)', () => {
    expect(mergeWorkRecord(work(), { title: 'no id' }).next).toBeNull();
  });

  it('newer remote updatedAt wins; older loses', () => {
    const local = sanitizeWorkForSync(work({ updatedAt: '2026-01-02T00:00:00.000Z', title: 'Local' }));
    const newer = mergeWorkRecord(local, work({ updatedAt: '2026-01-03T00:00:00.000Z', title: 'Remote' }));
    expect(newer.remoteWins).toBe(true);
    expect(newer.next.title).toBe('Remote');
    const older = mergeWorkRecord(local, work({ updatedAt: '2026-01-01T00:00:00.000Z', title: 'Remote' }));
    expect(older.remoteWins).toBe(false);
    expect(older.next.title).toBe('Local');
  });

  it('a newer tombstone overwrites a live local', () => {
    const local = sanitizeWorkForSync(work({ updatedAt: '2026-01-02T00:00:00.000Z' }));
    const { next, remoteWins } = mergeWorkRecord(local, work({ updatedAt: '2026-01-05T00:00:00.000Z', deleted: true, deletedAt: '2026-01-05T00:00:00.000Z' }));
    expect(remoteWins).toBe(true);
    expect(next.deleted).toBe(true);
  });

  it('a byte-identical remote win is not "changed"', () => {
    const local = sanitizeWorkForSync(work());
    const { remoteWins, changed } = mergeWorkRecord(local, work());
    // equal updatedAt → tie → local wins (remoteWins false), and no change
    expect(remoteWins).toBe(false);
    expect(changed).toBe(false);
  });
});

describe('draft versions only one machine has (#25324)', () => {
  const D2 = 'wr-draft-33333333-3333-3333-3333-333333333333';
  const D3 = 'wr-draft-44444444-4444-4444-4444-444444444444';
  const version = (id, day, extra = {}) => ({
    id, label: id, contentFile: `drafts/${id}.md`, contentHash: `hash-${id}`, createdAt: `2026-01-0${day}T00:00:00.000Z`, ...extra,
  });
  const at = (day, extra) => sanitizeWorkForSync(work({ updatedAt: `2026-01-0${day}T00:00:00.000Z`, drafts: [version(DRAFT, 1)], ...extra }));
  const ids = (record) => record.drafts.map((d) => d.id);
  // What one machine sends and the other stores, with the wire strip in between.
  const deliver = (from, to) => mergeWorkRecord(to, sanitizeRecordForWire('writersRoomWork', from));

  it('a winning peer keeps the local version, its Film data and the local active pointer', () => {
    const film = { soundtrack: { revision: 's' }, finishing: { revision: 'f' }, previz: { revision: 'p' }, audioCue: { revision: 'a' } };
    const local = at(3, { drafts: [version(DRAFT, 1), version(D2, 3, film)], activeDraftVersionId: D2 });
    const peer = at(4, { title: 'Renamed', drafts: [version(DRAFT, 1, { label: 'Peer label' })] });
    const merged = deliver(peer, local);
    expect(merged).toMatchObject({ remoteWins: true, combined: true, changed: true });
    expect(merged.next).toMatchObject({ title: 'Renamed', activeDraftVersionId: D2 });
    expect(merged.next.drafts).toEqual([version(DRAFT, 1, { label: 'Peer label' }), version(D2, 3, film)]);
    expect(local.title).toBe('A Tale'); // the caller's record is not mutated
  });

  it('follows the winning peer when the local active version is one it already has', () => {
    const local = at(3, { drafts: [version(DRAFT, 1), version(D2, 2)] });
    const peer = at(4, { drafts: [version(DRAFT, 1), version(D3, 3)], activeDraftVersionId: D3 });
    const { next } = deliver(peer, local);
    expect(ids(next)).toEqual([DRAFT, D2, D3]);
    expect(next.activeDraftVersionId).toBe(D3);
  });

  it('a newer local copy adopts the version only the peer has and keeps everything else', () => {
    const local = at(4, { title: 'Renamed' });
    const peer = at(3, { title: 'Stale', drafts: [version(DRAFT, 1, { label: 'Stale' }), version(D2, 3)], activeDraftVersionId: D2 });
    const merged = deliver(peer, local);
    expect(merged).toMatchObject({ remoteWins: false, combined: true, changed: true });
    expect(merged.next).toMatchObject({ title: 'Renamed', activeDraftVersionId: DRAFT });
    expect(merged.next.drafts).toEqual([version(DRAFT, 1), version(D2, 3)]);
  });

  it('keeps both the local version and the fields an older sender cannot hold', () => {
    const local = at(3, { posterFile: 'poster.png', drafts: [version(DRAFT, 1), version(D2, 3)] });
    const { next } = mergeWorkRecord(local, at(4, { title: 'Renamed' }), { senderSchemaVersions: { writersRoomWorks: 1 } });
    expect(next).toMatchObject({ title: 'Renamed', posterFile: 'poster.png' });
    expect(ids(next)).toEqual([DRAFT, D2]);
  });

  it('dates the combined record just after both sides, so a later edit elsewhere still wins', () => {
    const local = at(3, { drafts: [version(DRAFT, 1), version(D2, 3)] });
    for (const peerDay of [2, 4]) {
      const peer = at(peerDay, { drafts: [version(DRAFT, 1), version(D3, 2)] });
      const newest = Date.parse(`2026-01-0${Math.max(3, peerDay)}T00:00:00.000Z`);
      const stamped = Date.parse(deliver(peer, local).next.updatedAt);
      expect(stamped).toBeGreaterThan(newest);
      expect(stamped).toBeLessThanOrEqual(newest + 1000);
    }
  });

  it('changes nothing when the winner already holds every version, or when a delivery repeats', () => {
    const local = at(3);
    const superset = at(4, { drafts: [version(DRAFT, 1), version(D2, 3)] });
    const plain = deliver(superset, local);
    expect(plain).toMatchObject({ remoteWins: true, combined: false });
    expect(plain.next.updatedAt).toBe(superset.updatedAt);
    expect(deliver(at(2), superset)).toMatchObject({ combined: false, changed: false });
    for (const [mine, theirs] of [[superset, at(5)], [at(5), superset]]) {
      const { next } = deliver(theirs, mine);
      expect(deliver(theirs, next)).toMatchObject({ combined: false, changed: false, remoteWins: false });
    }
  });

  it.each(['A first', 'B first', 'crossing'])('two machines converge and stop pushing (%s)', (order) => {
    let a = at(3, { drafts: [version(DRAFT, 1), version(D2, 3)], activeDraftVersionId: D2 });
    let b = at(4, { title: 'Renamed' });
    // Each entry is a record in flight. A machine pushes again only when its merge combined versions.
    const queue = order === 'A first' ? [['a', a]] : order === 'B first' ? [['b', b]] : [['a', a], ['b', b]];
    let deliveries = 0;
    while (queue.length > 0) {
      expect(deliveries += 1).toBeLessThan(10);
      const [from, record] = queue.shift();
      const merged = deliver(record, from === 'a' ? b : a);
      if (from === 'a') b = merged.next; else a = merged.next;
      if (merged.combined) queue.push([from === 'a' ? 'b' : 'a', merged.next]);
    }
    expect(a).toEqual(b);
    expect(a.title).toBe('Renamed');
    expect(ids(a)).toEqual([DRAFT, D2]);
  });

  it('a deleted work on either side combines nothing', () => {
    const drafts = [version(DRAFT, 1), version(D2, 3)];
    const gone = { deleted: true, deletedAt: '2026-01-04T00:00:00.000Z' };
    const buried = deliver(at(4, gone), at(3, { drafts }));
    expect(buried).toMatchObject({ combined: false, next: { deleted: true, updatedAt: '2026-01-04T00:00:00.000Z' } });
    expect(ids(buried.next)).toEqual([DRAFT]);
    expect(deliver(at(3, { drafts }), at(4, gone))).toMatchObject({ combined: false, changed: false, next: { deleted: true } });
    expect(deliver(at(3, { ...gone, drafts }), at(4))).toMatchObject({ combined: false, changed: false });
  });
});

describe('live-mode counters stay local', () => {
  const live = (extra) => ({ enabled: true, debounceMs: 2500, dailyCallBudget: 100, dailyRenderBudget: 20, ...extra });

  it('sanitizeRecordForWire strips liveMode usage/renderUsage but keeps the user knobs', () => {
    const wire = sanitizeRecordForWire('writersRoomWork', work({
      liveMode: live({ usage: { date: '2026-01-02', count: 9 }, renderUsage: { date: '2026-01-02', count: 2 } }),
    }));
    expect(wire.liveMode).toEqual(live());
    expect(wire.liveMode.usage).toBeUndefined();
    expect(wire.liveMode.renderUsage).toBeUndefined();
  });

  it('mergeWorkRecord carries the receiver local counters onto a winning (wire-stripped) remote', () => {
    const local = sanitizeWorkForSync(work({
      updatedAt: '2026-01-02T00:00:00.000Z',
      liveMode: live({ usage: { date: '2026-01-02', count: 7 }, renderUsage: { date: '2026-01-02', count: 3 } }),
    }));
    // Remote arrives wire-stripped (no counters) and is newer → wins.
    const remote = work({ updatedAt: '2026-01-05T00:00:00.000Z', title: 'Edited', liveMode: live() });
    const { next, remoteWins } = mergeWorkRecord(local, remote);
    expect(remoteWins).toBe(true);
    expect(next.title).toBe('Edited');
    expect(next.liveMode.usage).toEqual({ date: '2026-01-02', count: 7 });
    expect(next.liveMode.renderUsage).toEqual({ date: '2026-01-02', count: 3 });
  });

  it('mergeWorkRecord does not crash when neither side has counters', () => {
    const local = sanitizeWorkForSync(work({ updatedAt: '2026-01-02T00:00:00.000Z' }));
    const { next, remoteWins } = mergeWorkRecord(local, work({ updatedAt: '2026-01-05T00:00:00.000Z', title: 'E' }));
    expect(remoteWins).toBe(true);
    expect(next.title).toBe('E');
  });
});

describe('draftAssetEntries', () => {
  it('returns one entry per valid draft with the work id', () => {
    const entries = draftAssetEntries(work());
    expect(entries).toEqual([{ workId: WORK, draftId: DRAFT }]);
  });

  it('skips drafts with a malformed id (path-traversal guard)', () => {
    const entries = draftAssetEntries(work({ drafts: [{ id: '../etc/passwd' }, { id: DRAFT }] }));
    expect(entries).toEqual([{ workId: WORK, draftId: DRAFT }]);
  });

  it('returns [] for a work with a malformed id or no drafts', () => {
    expect(draftAssetEntries({ id: 'bogus', drafts: [{ id: DRAFT }] })).toEqual([]);
    expect(draftAssetEntries(work({ drafts: undefined }))).toEqual([]);
  });
});

// ---------- folders + exercises (body-less records, #1645) ----------

const folder = (extra = {}) => ({
  id: FOLDER,
  name: 'Drafts',
  parentId: null,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  ...extra,
});

describe('sanitizeFolderForSync', () => {
  it('drops non-objects, missing ids, and ids that are not valid folder ids', () => {
    expect(sanitizeFolderForSync(null)).toBeNull();
    expect(sanitizeFolderForSync([])).toBeNull();
    expect(sanitizeFolderForSync({ name: 'no id' })).toBeNull();
    expect(sanitizeFolderForSync({ id: 'wr-work-11111111-1111-1111-1111-111111111111' })).toBeNull();
    expect(sanitizeFolderForSync({ id: '../etc/passwd' })).toBeNull();
    expect(sanitizeFolderForSync(folder())?.id).toBe(FOLDER);
  });

  it('normalizes the soft-delete trio and preserves the body verbatim', () => {
    const s = sanitizeFolderForSync(folder());
    expect(s.deleted).toBe(false);
    expect(s.deletedAt).toBeNull();
    expect(s.name).toBe('Drafts');
    expect(s.sortOrder).toBe(0);
  });

  it('keeps a tombstone deletedAt and defaults missing updatedAt to createdAt', () => {
    const tomb = sanitizeFolderForSync(folder({ deleted: true, deletedAt: '2026-02-01T00:00:00.000Z' }));
    expect(tomb.deleted).toBe(true);
    expect(tomb.deletedAt).toBe('2026-02-01T00:00:00.000Z');
    expect(sanitizeFolderForSync({ id: FOLDER, createdAt: '2026-03-01T00:00:00.000Z' }).updatedAt).toBe('2026-03-01T00:00:00.000Z');
  });
});

describe('mergeFolderRecord', () => {
  it('inserts a remote with no local counterpart and drops a malformed remote', () => {
    const ins = mergeFolderRecord(null, folder());
    expect(ins.inserted).toBe(true);
    expect(ins.next.id).toBe(FOLDER);
    expect(mergeFolderRecord(folder(), { name: 'no id' }).next).toBeNull();
  });

  it('newer remote updatedAt wins; older loses; tie keeps local', () => {
    const local = sanitizeFolderForSync(folder({ updatedAt: '2026-01-02T00:00:00.000Z', name: 'Local' }));
    expect(mergeFolderRecord(local, folder({ updatedAt: '2026-01-03T00:00:00.000Z', name: 'Remote' })).next.name).toBe('Remote');
    expect(mergeFolderRecord(local, folder({ updatedAt: '2026-01-01T00:00:00.000Z', name: 'Remote' })).next.name).toBe('Local');
    expect(mergeFolderRecord(local, folder({ name: 'Local' })).changed).toBe(false);
  });

  it('a newer tombstone overwrites a live local folder', () => {
    const local = sanitizeFolderForSync(folder({ updatedAt: '2026-01-02T00:00:00.000Z' }));
    const { next, remoteWins } = mergeFolderRecord(local, folder({ updatedAt: '2026-01-05T00:00:00.000Z', deleted: true, deletedAt: '2026-01-05T00:00:00.000Z' }));
    expect(remoteWins).toBe(true);
    expect(next.deleted).toBe(true);
  });
});

const exercise = (extra = {}) => ({
  id: EXERCISE,
  workId: null,
  prompt: 'Write fast',
  durationSeconds: 600,
  startingWords: 0,
  endingWords: null,
  wordsAdded: null,
  appendedText: null,
  status: 'running',
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: null,
  ...extra,
});

describe('sanitizeExerciseForSync', () => {
  it('drops non-objects and ids that are not valid exercise ids', () => {
    expect(sanitizeExerciseForSync(null)).toBeNull();
    expect(sanitizeExerciseForSync({ id: 'wr-folder-44444444-4444-4444-4444-444444444444' })).toBeNull();
    expect(sanitizeExerciseForSync(exercise())?.id).toBe(EXERCISE);
  });

  it('derives the LWW key from startedAt / finishedAt when updatedAt/createdAt are absent', () => {
    // Pre-federation exercise: no createdAt/updatedAt — both derive from the
    // sprint timestamps so an OLD record still gets a stable LWW key.
    const running = sanitizeExerciseForSync(exercise());
    expect(running.createdAt).toBe('2026-01-01T00:00:00.000Z'); // startedAt
    expect(running.updatedAt).toBe('2026-01-01T00:00:00.000Z'); // finishedAt ?? startedAt
    const finished = sanitizeExerciseForSync(exercise({ finishedAt: '2026-01-01T00:10:00.000Z', status: 'finished' }));
    expect(finished.updatedAt).toBe('2026-01-01T00:10:00.000Z'); // finishedAt advances the key
  });

  it('prefers an explicit stored updatedAt over the derived key', () => {
    const restored = sanitizeExerciseForSync(exercise({ updatedAt: '2026-02-02T00:00:00.000Z' }));
    expect(restored.updatedAt).toBe('2026-02-02T00:00:00.000Z');
  });
});

describe('mergeExerciseRecord', () => {
  it('the finish transition (finishedAt advances) wins LWW over the running local', () => {
    const local = sanitizeExerciseForSync(exercise());
    const { next, remoteWins } = mergeExerciseRecord(local, exercise({ status: 'finished', finishedAt: '2026-01-01T00:10:00.000Z', wordsAdded: 42, endingWords: 42 }));
    expect(remoteWins).toBe(true);
    expect(next.status).toBe('finished');
    expect(next.wordsAdded).toBe(42);
  });

  it('inserts a remote with no local counterpart and drops a malformed remote', () => {
    expect(mergeExerciseRecord(null, exercise()).inserted).toBe(true);
    expect(mergeExerciseRecord(exercise(), { id: 'bogus' }).next).toBeNull();
  });

  it('a legacy local with NO stored updatedAt is not clobbered by a stale remote (symmetric LWW key)', () => {
    // Regression: the local key must be derived through the same sanitizer as the
    // remote. A finished local (no updatedAt, finishedAt=00:10) must beat a stale
    // running remote (no updatedAt, derived key = startedAt=00:00) — without the
    // symmetric derivation the raw `local.updatedAt` is undefined and the stale
    // remote would win unconditionally.
    const localFinished = { ...exercise(), status: 'finished', finishedAt: '2026-01-01T00:10:00.000Z' };
    delete localFinished.updatedAt;
    const staleRunning = { ...exercise(), status: 'running', finishedAt: null };
    const { remoteWins, next } = mergeExerciseRecord(localFinished, staleRunning);
    expect(remoteWins).toBe(false);
    expect(next.status).toBe('finished');
  });
});

describe('body-less wire form', () => {
  it('sanitizeRecordForWire round-trips folder + exercise with a tail-canonical soft-delete pair', () => {
    const wf = sanitizeRecordForWire('writersRoomFolder', sanitizeFolderForSync(folder()));
    expect(wf.deleted).toBe(false);
    expect(wf.deletedAt).toBeNull();
    expect(wf.name).toBe('Drafts');
    const we = sanitizeRecordForWire('writersRoomExercise', sanitizeExerciseForSync(exercise()));
    expect(we.deleted).toBe(false);
    expect(we.prompt).toBe('Write fast');
  });
});

describe('exported kind constants', () => {
  it('match the federation record + asset kinds', () => {
    expect(WRITERS_ROOM_WORK_KIND).toBe('writersRoomWork');
    expect(WRITERS_ROOM_DRAFT_ASSET_KIND).toBe('writers-room-draft');
    expect(WRITERS_ROOM_FOLDER_KIND).toBe('writersRoomFolder');
    expect(WRITERS_ROOM_EXERCISE_KIND).toBe('writersRoomExercise');
  });
});

describe('Mood Board and universe links on a synced work (#25023)', () => {
  it('keeps well-formed ids verbatim and drops anything else without rejecting the work', () => {
    const kept = sanitizeWorkForSync(work({ moodBoardId: 'board-1', universeId: 'universe-1' }));
    expect(kept).toMatchObject({ moodBoardId: 'board-1', universeId: 'universe-1' });
    const bad = sanitizeWorkForSync(work({ moodBoardId: { id: 'x' }, universeId: '  ' }));
    expect(bad).not.toBeNull();
    expect('moodBoardId' in bad || 'universeId' in bad).toBe(false);
    expect('universeId' in sanitizeWorkForSync(work({ universeId: 'u'.repeat(101) }))).toBe(false);
  });
});

describe('posterFile on a synced work', () => {
  it('keeps a plain image filename and drops a path or non-image value without rejecting the work', () => {
    expect(sanitizeWorkForSync(work({ posterFile: 'hero-1.png' })).posterFile).toBe('hero-1.png');
    for (const posterFile of ['../hero.png', 'a/b.png', 'notes.txt', 7]) {
      const unsafe = sanitizeWorkForSync(work({ posterFile }));
      expect(unsafe).not.toBeNull();
      expect('posterFile' in unsafe).toBe(false);
    }
  });
});

describe('releaseUrl on a synced work', () => {
  it('keeps an http(s) link verbatim and drops an unsafe one without rejecting the work', () => {
    expect(sanitizeWorkForSync(work({ releaseUrl: 'https://example.com/film' })).releaseUrl).toBe('https://example.com/film');
    const unsafe = sanitizeWorkForSync(work({ releaseUrl: 'javascript:alert(1)' }));
    expect(unsafe).not.toBeNull();
    expect('releaseUrl' in unsafe).toBe(false);
  });

  it('is additive: a work without the field is untouched and the merge needs no schema bump', () => {
    const merged = mergeWorkRecord(work(), work({ releaseUrl: 'https://example.com/film', updatedAt: '2026-01-03T00:00:00.000Z' }));
    expect(merged.next.releaseUrl).toBe('https://example.com/film');
    expect('releaseUrl' in sanitizeWorkForSync(work())).toBe(false);
  });
});

it('keeps consumed Film audio previews local and cannot restore one from a peer work update', () => {
  const local = work();
  local.drafts[0].audioCue = { revision: 'submitting', candidate: { id: 'preview', status: 'submitting' } };
  const wire = sanitizeRecordForWire('writersRoomWork', local);
  expect(wire.drafts[0]).not.toHaveProperty('audioCue');
  const remote = work({ updatedAt: '2026-01-05T00:00:00.000Z' });
  remote.drafts[0].audioCue = { revision: 'preview', candidate: { id: 'preview', status: 'preview' } };
  expect(mergeWorkRecord(local, remote).next.drafts[0].audioCue).toEqual(local.drafts[0].audioCue);
  expect(mergeWorkRecord(null, remote).next.drafts[0]).not.toHaveProperty('audioCue');
});

describe('fields an older sender cannot hold (#25325)', () => {
  const basic = { revision: 'r1', tracks: [{ role: 'score', filename: 'score.wav', label: '', offsetSec: 0, gain: 1, muted: false }] };
  const cued = { revision: 'r2', tracks: [{ ...basic.tracks[0], id: 'cue-1', anchorShotId: 'shot-1' }] };
  const newer = { posterFile: 'poster.png', moodBoardId: 'board-1', universeId: 'universe-1' };
  const withSoundtrack = (soundtrack, extra = {}) => {
    const record = work(extra);
    record.drafts[0] = { ...record.drafts[0], ...(soundtrack ? { soundtrack } : {}) };
    return record;
  };
  const edit = (soundtrack, extra = {}) => withSoundtrack(soundtrack, { title: 'Renamed', updatedAt: '2026-01-05T00:00:00.000Z', ...extra });
  const from = (version) => ({ senderSchemaVersions: { writersRoomWorks: version } });

  it('retains Film ratings through a version 11 edit but lets a version 12 director restore the last file', () => {
    const ratings = { 'rain.mp4': 'bad', 'street.png': 'good' };
    const local = work({ filmIngredientRatings: ratings });
    const change = edit();
    expect(mergeWorkRecord(local, change, from(11)).next.filmIngredientRatings).toEqual(ratings);
    expect(mergeWorkRecord(local, change, from(12)).next).not.toHaveProperty('filmIngredientRatings');
    expect(sanitizeWorkForSync(local).filmIngredientRatings).toEqual(ratings);
    expect(sanitizeWorkForSync(work({ filmIngredientRatings: { '../private.png': 'good' } }))).not.toHaveProperty('filmIngredientRatings');
  });

  it('keeps the poster, both links and the soundtrack through a version 1 title edit', () => {
    const { next } = mergeWorkRecord(withSoundtrack(cued, newer), edit(), from(1));
    expect(next).toMatchObject({ title: 'Renamed', ...newer, updatedAt: '2026-01-05T00:00:00.001Z' });
    expect(next.drafts[0].soundtrack).toEqual(cued);
  });

  it('treats a sender with no version as older than every field', () => {
    const { next } = mergeWorkRecord(withSoundtrack(cued, newer), edit());
    expect(next).toMatchObject(newer);
    expect(next.drafts[0].soundtrack).toEqual(cued);
  });

  it('lets a current sender clear them by omission', () => {
    const { next } = mergeWorkRecord(withSoundtrack(cued, newer), edit(), from(6));
    expect(next).not.toHaveProperty('posterFile');
    expect(next).not.toHaveProperty('moodBoardId');
    expect(next).not.toHaveProperty('universeId');
    expect(next.drafts[0]).not.toHaveProperty('soundtrack');
    expect(next.updatedAt).toBe('2026-01-05T00:00:00.000Z');
  });

  it('keeps only the links for a version 2 sender, which can clear the poster', () => {
    const { next } = mergeWorkRecord(work(newer), edit(), from(2));
    expect(next).toMatchObject({ moodBoardId: 'board-1', universeId: 'universe-1' });
    expect(next).not.toHaveProperty('posterFile');
  });

  it('lets the newer record replace a soundtrack the sender can represent', () => {
    const remote = { revision: 'r3', tracks: [{ ...basic.tracks[0], filename: 'other.wav' }] };
    expect(mergeWorkRecord(withSoundtrack(basic), edit(remote), from(1)).next.drafts[0].soundtrack).toEqual(remote);
  });

  it('keeps clip sound above 100% and followed pieces from a version 7 sender only', () => {
    const local = withSoundtrack({ revision: 'r4', tracks: [{ ...basic.tracks[0], followShots: { pieces: [] } }] });
    local.drafts[0].finishing = { revision: 'f1', shots: { a: { clipVolume: 3 } } };
    const capped = { revision: 'f2', shots: { a: { clipVolume: 1 } } };
    const remote = edit(basic);
    remote.drafts[0].finishing = capped;
    expect(mergeWorkRecord(local, remote, from(7)).next.drafts[0]).toMatchObject({ soundtrack: local.drafts[0].soundtrack, finishing: local.drafts[0].finishing });
    expect(mergeWorkRecord(local, remote, from(8)).next.drafts[0]).toMatchObject({ soundtrack: basic, finishing: capped });
  });

  it('keeps animated shot text from a version 8 sender and lets version 9 replace or clear it', () => {
    const textEffect = { text: 'A memory' };
    const local = work();
    local.drafts[0].finishing = { revision: 'f1', shots: { a: { textEffect, clipVolume: 3 } } };
    const stripped = { revision: 'f2', shots: { a: { clipVolume: 1 } } };
    const remote = edit();
    remote.drafts[0].finishing = stripped;
    for (const version of [7, 8]) {
      const { next } = mergeWorkRecord(local, remote, from(version));
      expect(next.drafts[0].finishing, `v${version}`).toEqual(local.drafts[0].finishing);
      expect(next.title, `v${version}`).toBe('Renamed');
      expect(next.updatedAt, `v${version}`).toBe('2026-01-05T00:00:00.001Z');
    }
    const replaced = mergeWorkRecord(local, remote, from(9)).next;
    expect(replaced.drafts[0].finishing).toEqual(stripped);
    expect(replaced.updatedAt).toBe('2026-01-05T00:00:00.000Z');
    const clearing = edit();
    expect(mergeWorkRecord(local, clearing, from(9)).next.drafts[0]).not.toHaveProperty('finishing');
    expect(mergeWorkRecord(local, clearing, from(8)).next.drafts[0].finishing).toEqual(local.drafts[0].finishing);
  });

  it('keeps the signal finish on a v10 edit and accepts a v11 clear', () => {
    const local = work();
    const finishing = { revision: 'f1', shots: { a: { glitches: [{ atSec: 1, style: 'sync-fold' }] } } };
    local.drafts[0].finishing = finishing;
    const remote = edit();
    const kept = mergeWorkRecord(local, remote, from(10)).next;
    expect(kept).toMatchObject({ title: 'Renamed', updatedAt: '2026-01-05T00:00:00.001Z' });
    expect(kept.drafts[0].finishing).toEqual(finishing);
    expect(mergeWorkRecord(local, remote, from(11)).next.drafts[0]).not.toHaveProperty('finishing');
  });

  it('preserves a shot crop and its cue through edits from v12, accepting explicit clears from v13', () => {
    const crop = { x: 100, y: 0 };
    const runwayCue = { picture: [{ shotId: 'a', crop: { aspect: '4:3', ...crop } }] };
    const local = withSoundtrack({ revision: 'r3', tracks: [{ ...basic.tracks[0], takes: [{ runwayCue }] }] });
    local.drafts[0].finishing = { revision: 'f1', frame: { aspect: '4:3', height: 720 }, shots: { a: { framing: { fit: 'crop', ...crop } } } };
    const remote = edit(basic);
    const kept = mergeWorkRecord(local, remote, from(12)).next;
    expect(kept.title).toBe('Renamed');
    expect(kept.drafts[0]).toMatchObject({ finishing: local.drafts[0].finishing, soundtrack: local.drafts[0].soundtrack });
    const cleared = mergeWorkRecord(local, remote, from(13)).next;
    expect(cleared.drafts[0]).not.toHaveProperty('finishing');
    expect(cleared.drafts[0].soundtrack).toEqual(basic);
  });

  it('keeps whole-shot tuning on a v13 edit and accepts a v14 clear', () => {
    const local = work();
    const signal = { atSec: 0, style: 'signal-tune', tuning: { axis: 'horizontal', zone: 'frame' }, wholeShot: true };
    const finishing = { revision: 'f1', frame: { aspect: '4:3', fit: 'crop' }, shots: { a: { glitches: [signal] } } };
    local.drafts[0].finishing = finishing;
    const remote = edit();
    const kept = mergeWorkRecord(local, remote, from(13)).next;
    expect(kept.title).toBe('Renamed');
    expect(kept.drafts[0].finishing).toEqual(finishing);
    expect(mergeWorkRecord(local, remote, from(14)).next.drafts[0]).not.toHaveProperty('finishing');
  });

  it('keeps a zoomed moving crop on a v19 edit and accepts a v20 clear', () => {
    const local = work();
    const finishing = { revision: 'f1', shots: { a: { framing: { fit: 'crop', x: 50, y: 50, zoom: 1.2, to: { x: 20, y: 50, zoom: 2 } } } } };
    local.drafts[0].finishing = finishing;
    const remote = edit();
    const kept = mergeWorkRecord(local, remote, from(19)).next;
    expect(kept.title).toBe('Renamed');
    expect(kept.drafts[0].finishing).toEqual(finishing);
    expect(mergeWorkRecord(local, remote, from(20)).next.drafts[0]).not.toHaveProperty('finishing');
  });

  it('restores nothing into a tombstone or over one', () => {
    const tombstone = { deleted: true, deletedAt: '2026-01-05T00:00:00.000Z' };
    const deleted = mergeWorkRecord(withSoundtrack(cued, newer), edit(undefined, tombstone), from(1)).next;
    expect(deleted).not.toHaveProperty('posterFile');
    expect(deleted.drafts[0]).not.toHaveProperty('soundtrack');
    expect(deleted.updatedAt).toBe('2026-01-05T00:00:00.000Z');
    const revived = mergeWorkRecord(withSoundtrack(cued, { ...newer, ...tombstone }), edit(), from(1)).next;
    expect(revived).not.toHaveProperty('posterFile');
    expect(revived.drafts[0]).not.toHaveProperty('soundtrack');
  });
});
