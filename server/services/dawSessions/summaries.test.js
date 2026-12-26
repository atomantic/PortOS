import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { dbQuery, tracksList, dawTrackSummaries } = vi.hoisted(() => ({
  dbQuery: vi.fn(),
  tracksList: vi.fn(async () => []),
  dawTrackSummaries: vi.fn(async () => []),
}));
const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-daw-summaries-' });
vi.mock('../../lib/fileUtils.js', async (original) => makeProxy(await original()));
vi.mock('../../lib/db.js', () => ({ query: dbQuery, withTransaction: vi.fn() }));
vi.mock('../tracks/index.js', () => ({ listTracks: tracksList, listDawTrackSummaries: dawTrackSummaries }));

const { sessionSummary } = await import('./logic.js');
const fileStore = await import('./file.js');
const dbStore = await import('./db.js');
const { listDawSessions } = await import('./index.js');
const { listDawProjects } = await import('./trackProject.js');

afterAll(cleanup);

beforeEach(() => {
  dbQuery.mockReset();
  tracksList.mockReset();
  tracksList.mockResolvedValue([]);
  dawTrackSummaries.mockReset();
  dawTrackSummaries.mockResolvedValue([]);
});

function stableProjectId(trackId) {
  const hash = createHash('sha256').update(`daw-library-project\0${trackId}`).digest('hex');
  return `daw-${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

describe('dawSessions/db.js SQL summary projection', () => {
  it('queries only summary fields with WHERE deleted = FALSE ORDER BY created_at ASC and never selects full data', async () => {
    dbQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'daw-1',
          title: 'Omitted trackId',
          hasTrackId: false,
          trackId: null,
          bpm: 127.5,
          bars: 16,
          timeSignature: [6, 8],
          laneCount: 3,
          kinds: ['synth', 'audio'],
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T01:00:00.000Z',
        },
        {
          id: 'daw-2',
          title: 'Null trackId',
          hasTrackId: true,
          trackId: null,
          bpm: 120,
          bars: 8,
          timeSignature: [4, 4],
          laneCount: 0,
          kinds: [],
          createdAt: '2026-12-02T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
        {
          id: 'daw-3',
          title: 'Linked track',
          hasTrackId: true,
          trackId: 'track-abc',
          bpm: 98.25,
          bars: 32,
          timeSignature: [3, 4],
          laneCount: 2,
          kinds: ['supercollider', 'midi'],
          createdAt: '2026-12-03T00:00:00.000Z',
          updatedAt: '2026-12-03T02:00:00.000Z',
        },
      ],
    });

    const summaries = await dbStore.listSummaries();
    expect(dbQuery).toHaveBeenCalledTimes(1);
    const [sql] = dbQuery.mock.calls[0];
    expect(sql).toMatch(/FROM daw_sessions WHERE deleted = FALSE ORDER BY created_at ASC/);
    // Must not select the whole `data` column (only JSONB operators like data->, data->>, data ?).
    expect(sql).not.toMatch(/\bSELECT\b[\s\S]*\bdata\s*(?:,|\bFROM\b)/i);

    expect(summaries).toEqual([
      {
        id: 'daw-1',
        title: 'Omitted trackId',
        trackId: undefined,
        bpm: 127.5,
        bars: 16,
        timeSignature: [6, 8],
        laneCount: 3,
        kinds: ['synth', 'audio'],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T01:00:00.000Z',
      },
      {
        id: 'daw-2',
        title: 'Null trackId',
        trackId: null,
        bpm: 120,
        bars: 8,
        timeSignature: [4, 4],
        laneCount: 0,
        kinds: [],
        createdAt: '2026-12-02T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      },
      {
        id: 'daw-3',
        title: 'Linked track',
        trackId: 'track-abc',
        bpm: 98.25,
        bars: 32,
        timeSignature: [3, 4],
        laneCount: 2,
        kinds: ['supercollider', 'midi'],
        createdAt: '2026-12-03T00:00:00.000Z',
        updatedAt: '2026-12-03T02:00:00.000Z',
      },
    ]);
    // Verify JSON serialization omits undefined trackId and preserves null trackId.
    expect(JSON.parse(JSON.stringify(summaries[0]))).not.toHaveProperty('trackId');
    expect(JSON.parse(JSON.stringify(summaries[1]))).toHaveProperty('trackId', null);
    expect(JSON.parse(JSON.stringify(summaries[2]))).toHaveProperty('trackId', 'track-abc');
    expect(summaries[0]).not.toHaveProperty('deleted');
  });

  it('projects live summaries and tombstone flags from one query when includeDeleted is true', async () => {
    dbQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'daw-live',
          deleted: false,
          title: 'Live session',
          hasTrackId: true,
          trackId: 'track-live',
          bpm: 128,
          bars: 8,
          timeSignature: [4, 4],
          laneCount: 1,
          kinds: ['synth'],
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        {
          id: 'daw-tombstone',
          deleted: true,
          title: null,
          hasTrackId: false,
          trackId: null,
          bpm: null,
          bars: null,
          timeSignature: null,
          laneCount: 0,
          kinds: [],
          createdAt: null,
          updatedAt: null,
        },
      ],
    });

    const summaries = await dbStore.listSummaries({ includeDeleted: true });
    expect(dbQuery).toHaveBeenCalledTimes(1);
    const [sql] = dbQuery.mock.calls[0];
    expect(sql).toMatch(/FROM daw_sessions ORDER BY created_at ASC/);
    expect(sql).not.toMatch(/WHERE deleted = FALSE/);
    expect(sql).toMatch(/CASE WHEN deleted THEN/i);
    expect(sql).not.toMatch(/\bSELECT\b[\s\S]*\bdata\s*(?:,|\bFROM\b)/i);

    expect(summaries).toEqual([
      {
        id: 'daw-live',
        title: 'Live session',
        trackId: 'track-live',
        bpm: 128,
        bars: 8,
        timeSignature: [4, 4],
        laneCount: 1,
        kinds: ['synth'],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        deleted: false,
      },
      {
        id: 'daw-tombstone',
        deleted: true,
      },
    ]);
  });
});

function makeProjectRecord(id, trackId, title) {
  return {
    id,
    title,
    trackId,
    bpm: 120,
    bars: 8,
    timeSignature: [4, 4],
    sampleRate: 48000,
    loopRange: null,
    sections: [],
    master: { gainDb: 0, limiterTruePeak: true, targetLufs: null, preserveDynamics: false, eq: { lowDb: 0, midDb: 0, highDb: 0 } },
    groups: [],
    lanes: [],
    ingredients: [],
    bounces: [],
    importedCodeInert: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    deleted: false,
  };
}

describe('dawSessions/file.js summaries, listDawSessions, and listDawProjects', () => {
  it('matches sessionSummary() across edge cases and exposes tombstones via single-snapshot listSummaries({ includeDeleted: true })', async () => {
    const empty = await fileStore.create({ title: 'Zero lanes', bpm: 124.5 });
    const withNullTrack = await fileStore.create({
      title: 'Repeated kinds',
      trackId: null,
      bpm: 132.25,
      bars: 12,
      timeSignature: [7, 8],
      lanes: [
        { id: 'l1', name: 'Synth A', kind: 'synth', synthSource: '// ' + 'a'.repeat(1024) },
        { id: 'l2', name: 'Audio B', kind: 'audio' },
        { id: 'l3', name: 'Synth C', kind: 'synth' },
        { id: 'l4', name: 'MIDI D', kind: 'midi' },
      ],
    });
    const deletedTrackId = 'track-deleted-1';
    const liveTrackId = 'track-live-1';
    const deletedProject = await fileStore.createIfAbsent(
      makeProjectRecord(stableProjectId(deletedTrackId), deletedTrackId, 'Deleted track project'),
    );
    await fileStore.remove(deletedProject.id);

    const summaries = await fileStore.listSummaries();
    const expected = (await fileStore.list()).map(sessionSummary);
    expect(summaries).toEqual(expected);
    expect(JSON.stringify(summaries)).toBe(JSON.stringify(expected));

    expect(summaries.find((s) => s.id === empty.id)).toMatchObject({
      title: 'Zero lanes', bpm: 124.5, laneCount: 0, kinds: [],
    });
    expect(summaries.find((s) => s.id === empty.id).trackId).toBeUndefined();
    expect(summaries.find((s) => s.id === withNullTrack.id)).toMatchObject({
      title: 'Repeated kinds', trackId: null, bpm: 132.25, bars: 12, timeSignature: [7, 8],
      laneCount: 4, kinds: ['synth', 'audio', 'midi'],
    });
    expect(summaries.some((s) => s.id === deletedProject.id)).toBe(false);

    const allSummaries = await fileStore.listSummaries({ includeDeleted: true });
    expect(allSummaries.find((s) => s.id === deletedProject.id)).toEqual({ id: deletedProject.id, deleted: true });
    expect(allSummaries.find((s) => s.id === empty.id)).toEqual({ ...expected.find((s) => s.id === empty.id), deleted: false });

    // listDawSessions delegates to listSummaries(), never list().
    const listSpy = vi.spyOn(fileStore, 'list');
    const summariesSpy = vi.spyOn(fileStore, 'listSummaries');

    const sessions = await listDawSessions();
    expect(sessions).toEqual(summaries);
    expect(summariesSpy).toHaveBeenCalledTimes(1);
    expect(summariesSpy).toHaveBeenCalledWith();
    expect(listSpy).not.toHaveBeenCalled();

    // listDawProjects delegates to one listSummaries({ includeDeleted: true }) call and listDawTrackSummaries(), never list() or listTracks().
    dawTrackSummaries.mockResolvedValueOnce([
      { id: deletedTrackId, title: 'Deleted Track', renderCount: 0, codeLanguage: '', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
      { id: liveTrackId, title: 'Uninitialized Track', renderCount: 0, codeLanguage: '', createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' },
    ]);
    summariesSpy.mockClear();
    listSpy.mockClear();

    const projects = await listDawProjects();
    expect(summariesSpy).toHaveBeenCalledTimes(1);
    expect(summariesSpy).toHaveBeenCalledWith({ includeDeleted: true });
    expect(listSpy).not.toHaveBeenCalled();
    expect(dawTrackSummaries).toHaveBeenCalledTimes(1);
    expect(tracksList).not.toHaveBeenCalled();
    expect(projects.sessions).toEqual(summaries);
    expect(projects.sessions.every((session) => !('deleted' in session))).toBe(true);
    expect(projects.library.map((item) => item.trackId)).toEqual([liveTrackId]);
    listSpy.mockRestore();
    summariesSpy.mockRestore();
  });

  it('preserves single-snapshot consistency across concurrent legacy track conversion and session deletion', async () => {
    const convertingTrackId = 'track-concurrent-convert';
    const convertingSessionId = stableProjectId(convertingTrackId);
    const deletingTrackId = 'track-concurrent-delete';
    const deletingSessionId = stableProjectId(deletingTrackId);

    await fileStore.createIfAbsent(makeProjectRecord(deletingSessionId, deletingTrackId, 'Soon deleted'));

    const tracks = [
      { id: convertingTrackId, title: 'Converting Track', renderCount: 0, codeLanguage: '', createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z' },
      { id: deletingTrackId, title: 'Deleting Track', renderCount: 0, codeLanguage: '', createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z' },
    ];

    // Hold listDawTrackSummaries() open while listSummaries({ includeDeleted: true }) captures the pre-mutation snapshot,
    // then perform both a legacy track conversion and a session deletion before listDawProjects() finishes.
    let releaseTracks;
    const tracksGate = new Promise((resolve) => { releaseTracks = resolve; });
    dawTrackSummaries.mockImplementationOnce(async () => {
      await tracksGate;
      return tracks;
    });

    let notifySnapshotRead;
    const snapshotRead = new Promise((resolve) => { notifySnapshotRead = resolve; });
    const realListSummaries = fileStore.listSummaries;
    const summariesSpy = vi.spyOn(fileStore, 'listSummaries').mockImplementationOnce(async (options) => {
      const result = await realListSummaries(options);
      notifySnapshotRead();
      return result;
    });

    const inFlight = listDawProjects();
    await snapshotRead;

    // Mutate while listDawProjects() is still in flight.
    await Promise.all([
      fileStore.createIfAbsent(makeProjectRecord(convertingSessionId, convertingTrackId, 'Converted Track')),
      fileStore.remove(deletingSessionId),
    ]);
    releaseTracks();

    const beforeSnapshot = await inFlight;
    expect(summariesSpy).toHaveBeenCalledTimes(1);
    expect(summariesSpy).toHaveBeenCalledWith({ includeDeleted: true });
    summariesSpy.mockRestore();

    // Pre-mutation snapshot: convertingTrackId is in library (not sessions); deletingSessionId is live (not library).
    expect(beforeSnapshot.sessions.some((s) => s.id === convertingSessionId)).toBe(false);
    expect(beforeSnapshot.library.some((item) => item.trackId === convertingTrackId)).toBe(true);
    expect(beforeSnapshot.sessions.some((s) => s.id === deletingSessionId)).toBe(true);
    expect(beforeSnapshot.library.some((item) => item.trackId === deletingTrackId)).toBe(false);

    // Post-mutation snapshot: convertingTrackId moved atomically from library to sessions;
    // deletingSessionId disappeared from sessions while its tombstone still suppresses library.
    dawTrackSummaries.mockResolvedValueOnce(tracks);
    const afterSnapshot = await listDawProjects();
    expect(afterSnapshot.sessions.some((s) => s.id === convertingSessionId)).toBe(true);
    expect(afterSnapshot.library.some((item) => item.trackId === convertingTrackId)).toBe(false);
    expect(afterSnapshot.sessions.some((s) => s.id === deletingSessionId)).toBe(false);
    expect(afterSnapshot.library.some((item) => item.trackId === deletingTrackId)).toBe(false);

    // Real concurrent race: listDawProjects() racing directly with conversion + deletion must never split state.
    for (let i = 0; i < 6; i += 1) {
      const raceConvertTrackId = `track-race-convert-${i}`;
      const raceConvertSessionId = stableProjectId(raceConvertTrackId);
      const raceDeleteTrackId = `track-race-delete-${i}`;
      const raceDeleteSessionId = stableProjectId(raceDeleteTrackId);
      await fileStore.createIfAbsent(makeProjectRecord(raceDeleteSessionId, raceDeleteTrackId, `Delete ${i}`));

      dawTrackSummaries.mockResolvedValueOnce([
        { id: raceConvertTrackId, title: `Convert ${i}`, renderCount: 0, codeLanguage: '', createdAt: '2026-12-04T00:00:00.000Z', updatedAt: '2026-12-04T00:00:00.000Z' },
        { id: raceDeleteTrackId, title: `Delete ${i}`, renderCount: 0, codeLanguage: '', createdAt: '2026-12-04T00:00:00.000Z', updatedAt: '2026-12-04T00:00:00.000Z' },
      ]);

      const [raced] = await Promise.all([
        listDawProjects(),
        fileStore.createIfAbsent(makeProjectRecord(raceConvertSessionId, raceConvertTrackId, `Convert ${i}`)),
        fileStore.remove(raceDeleteSessionId),
      ]);

      const inSessions = raced.sessions.some((s) => s.id === raceConvertSessionId);
      const inLibrary = raced.library.some((item) => item.trackId === raceConvertTrackId);
      expect(inSessions !== inLibrary).toBe(true);
      expect(raced.library.some((item) => item.trackId === raceDeleteTrackId)).toBe(false);
      expect(raced.sessions.every((s) => !('deleted' in s))).toBe(true);
    }
  });
});
