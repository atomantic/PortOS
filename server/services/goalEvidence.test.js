import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({}));
const read = (name) => vi.fn(async () => {
  store.reads[name] = (store.reads[name] ?? 0) + 1;
  if (store[name] instanceof Error) throw store[name];
  return store[name];
});
vi.mock('./musicVideo/projects/projects.js', () => ({ listProjectCardHeaders: read('videos') }));
vi.mock('./mediaAssetIndex/db.js', () => ({ listAssetPrompts: async (keys) => new Map([...store.renders].filter(([key]) => keys.includes(key))) }));
vi.mock('./tracks/index.js', () => ({ listTrackSummaries: read('tracks') }));
vi.mock('./writersRoom/local.js', () => ({ listWorks: read('works') }));
vi.mock('./meatspace/postSessionHistory.js', () => ({ getPostSessions: read('sessions') }));
vi.mock('./meatspace/meatspaceLoggingStats.js', () => ({ getLoggingStats: read('logs') }));
vi.mock('./instanceFeatures.js', () => ({ isInstanceFeatureEnabled: async (id) => !store.disabled.includes(id) }));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: async () => 'America/Los_Angeles' }));

import { readGoalEvidence } from './goalEvidence.js';

const goal = (fields) => ({ id: 'g', title: 'Example goal', status: 'active', category: 'creative', createdDate: '2026-01-01', ...fields });
const video = (id, createdAt, fields) => ({ id, name: `Video ${id}`, createdAt, status: 'complete', renderHistoryId: `render-${id}`, ...fields });
const track = (id, createdAt, fields) => ({ id, title: `Track ${id}`, createdAt, audioFilename: `${id}.mp3`, ...fields });
const areasOf = async (fields) => (await readGoalEvidence([goal(fields)])).g?.areas;

beforeEach(() => {
  Object.assign(store, { reads: {}, videos: [], renders: new Map(), tracks: [], works: [], sessions: [], logs: { activeDayKeys: [] }, disabled: [] });
});

describe('readGoalEvidence', () => {
  it('counts finished videos and tracks for a creative goal without links, and says nothing about the empty areas', async () => {
    store.videos = [
      // Started long before the check-in and finished after it.
      video('one', '2025-06-01T10:00:00.000Z'),
      video('two', '2026-04-01T10:00:00.000Z'),
      video('two-b', '2026-04-05T10:00:00.000Z', { rootProjectId: 'two' }),
      video('old', '2025-05-01T10:00:00.000Z'),
      video('draft', '2026-05-01T10:00:00.000Z', { status: 'draft', renderHistoryId: null }),
      video('reopened', '2026-05-01T10:00:00.000Z', { completion: { state: 'in-progress', markedAt: '2026-05-02T10:00:00.000Z' } }),
    ];
    store.renders = new Map([
      ['video:render-one', { createdAt: '2026-04-20T10:00:00.000Z' }],
      ['video:render-old', { createdAt: '2025-06-01T10:00:00.000Z' }],
    ]);
    store.tracks = [track('new', '2026-03-02T10:00:00.000Z'), track('silent', '2026-03-02T10:00:00.000Z', { audioFilename: null }), track('before', '2026-01-15T10:00:00.000Z')];

    expect(await readGoalEvidence([goal({ checkIns: [{ id: 'EXAMPLE', date: '2026-03-01', progressPct: 10 }] })])).toEqual({
      g: {
        sinceCheckIn: true,
        areas: [
          { area: 'musicVideo', count: 2, newest: { title: 'Video one', to: '/music-video/one' } },
          { area: 'music', count: 1, newest: { title: 'Track new', to: '/music/tracks/new' } },
        ],
      },
    });
  });

  it('has no entry for a goal with nothing new, a finished goal or one without a date', async () => {
    store.tracks = [track('t', '2025-01-01T10:00:00.000Z')];
    expect(await readGoalEvidence([goal(), goal({ id: 'done', status: 'completed', createdDate: '2020-01-01' }), goal({ id: 'undated', createdDate: undefined })])).toEqual({});
  });

  it('treats the day of a check-in without a time as covered by it, in the user\'s timezone', async () => {
    // 05:00 UTC on 2 March is still the evening of 1 March in Los Angeles.
    store.tracks = [track('same-day', '2026-03-02T05:00:00.000Z')];
    const checkIns = [{ id: 'EXAMPLE', date: '2026-03-01', progressPct: 10 }];
    expect(await areasOf({ checkIns })).toBeUndefined();
    store.tracks = [track('next-day', '2026-03-02T09:00:00.000Z')];
    expect(await areasOf({ checkIns })).toMatchObject([{ area: 'music', count: 1 }]);
    // An update made in PortOS has a time, so later work on the same day is new.
    store.tracks = [track('later', '2026-03-02T09:00:00.000Z')];
    const updated = (timestamp) => areasOf({ progressHistory: [{ date: '2026-03-02', value: 20, timestamp }] });
    expect(await updated('2026-03-02T08:30:00.000Z')).toMatchObject([{ area: 'music', count: 1 }]);
    expect(await updated('2026-03-02T09:30:00.000Z')).toBeUndefined();
  });

  it('starts at a logged progress entry', async () => {
    store.tracks = [track('before', '2026-03-01T20:00:00.000Z'), track('after', '2026-03-05T20:00:00.000Z')];
    const progressLog = [{ id: 'prog-1', date: '2026-03-03', note: 'Two hours' }];
    expect(await readGoalEvidence([goal({ progressLog })])).toMatchObject({ g: { sinceCheckIn: true, areas: [{ area: 'music', count: 1 }] } });
  });

  it('reports a failed count as null beside the counts that worked', async () => {
    store.videos = new Error('connection refused');
    store.tracks = [track('new', '2026-03-02T10:00:00.000Z')];
    expect(await areasOf()).toMatchObject([{ area: 'musicVideo', count: null }, { area: 'music', count: 1 }]);
  });

  it('reads each area once for all goals and only the areas a goal has', async () => {
    store.works = [
      { id: 'w1', title: 'Script', kind: 'screenplay', updatedAt: '2026-03-01T10:00:00.000Z' },
      { id: 'w2', title: 'Essay', kind: 'essay', updatedAt: '2026-03-01T10:00:00.000Z' },
    ];
    const evidence = await readGoalEvidence([goal({ id: 'a' }), goal({ id: 'b' }), goal({ id: 'c', featureAreas: ['writersRoom', 'areaOfANewerInstall'] })]);
    expect(store.reads).toEqual({ videos: 1, tracks: 1, works: 1 });
    expect(evidence.a.areas).toEqual([
      { area: 'film', count: 1, newest: { title: 'Script', to: '/film/w1' } },
      { area: 'writersRoom', count: 1, newest: { title: 'Essay', to: '/writers-room/works/w2' } },
    ]);
    expect(evidence.c.areas.map(({ area }) => area)).toEqual(['writersRoom']);
  });

  it('counts POST sessions and health log days, and skips a feature that is switched off', async () => {
    store.sessions = [{ startedAt: '2026-02-01T10:00:00.000Z', date: '2026-02-01' }, { startedAt: '2025-02-01T10:00:00.000Z', date: '2025-02-01' }];
    store.logs = { activeDayKeys: ['2025-12-31', '2026-01-02', '2026-01-03'] };
    expect(await areasOf({ category: 'health' })).toEqual([{ area: 'post', count: 1 }, { area: 'bodyHealth', count: 2 }]);
    store.disabled = ['health'];
    expect(await areasOf({ category: 'health' })).toEqual([{ area: 'post', count: 1 }]);
  });
});
