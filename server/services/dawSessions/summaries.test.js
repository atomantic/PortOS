import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { dbQuery, tracksList } = vi.hoisted(() => ({
  dbQuery: vi.fn(),
  tracksList: vi.fn(async () => []),
}));
const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-daw-summaries-' });
vi.mock('../../lib/fileUtils.js', async (original) => makeProxy(await original()));
vi.mock('../../lib/db.js', () => ({ query: dbQuery, withTransaction: vi.fn() }));
vi.mock('../tracks/index.js', () => ({ listTracks: tracksList }));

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
  });

  it('exports listIds querying only id column with optional includeDeleted', async () => {
    dbQuery.mockResolvedValueOnce({ rows: [{ id: 'daw-1' }, { id: 'daw-2' }] });
    const ids = await dbStore.listIds({ includeDeleted: true });
    expect(ids).toEqual(['daw-1', 'daw-2']);
    expect(dbQuery.mock.calls[0][0]).toBe('SELECT id FROM daw_sessions');
  });
});

describe('dawSessions/file.js summaries, listIds, listDawSessions, and listDawProjects', () => {
  it('matches sessionSummary() across edge cases and excludes tombstones from listSummaries while keeping them in listIds({ includeDeleted: true })', async () => {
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
    const deletedProject = await fileStore.createIfAbsent({
      id: stableProjectId(deletedTrackId),
      title: 'Deleted track project',
      trackId: deletedTrackId,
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
    });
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

    expect(await fileStore.listIds()).not.toContain(deletedProject.id);
    expect(await fileStore.listIds({ includeDeleted: true })).toContain(deletedProject.id);

    // listDawSessions delegates to listSummaries, never list().
    const listSpy = vi.spyOn(fileStore, 'list');
    const summariesSpy = vi.spyOn(fileStore, 'listSummaries');
    const idsSpy = vi.spyOn(fileStore, 'listIds');

    const sessions = await listDawSessions();
    expect(sessions).toEqual(summaries);
    expect(summariesSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).not.toHaveBeenCalled();

    // listDawProjects delegates to listSummaries and listIds({ includeDeleted: true }), never list().
    tracksList.mockResolvedValueOnce([
      { id: deletedTrackId, title: 'Deleted Track', renders: [], createdAt: '2026-12-01T00:00:00.000Z' },
      { id: liveTrackId, title: 'Uninitialized Track', renders: [], createdAt: '2026-12-02T00:00:00.000Z' },
    ]);
    summariesSpy.mockClear();
    idsSpy.mockClear();
    listSpy.mockClear();

    const projects = await listDawProjects();
    expect(summariesSpy).toHaveBeenCalledTimes(1);
    expect(idsSpy).toHaveBeenCalledWith({ includeDeleted: true });
    expect(listSpy).not.toHaveBeenCalled();
    expect(projects.sessions).toEqual(summaries);
    expect(projects.library.map((item) => item.trackId)).toEqual([liveTrackId]);
  });
});
