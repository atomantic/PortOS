import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const db = vi.hoisted(() => ({ query: vi.fn(), stamp: 'a' }));
const fsStamps = vi.hoisted(() => new Map());
const videoHistory = vi.hoisted(() => ({
  entries: [{ id: 'video-render', filename: 'timeline-final.mp4' }, { id: 'vid-1', filename: 'clip-1.mp4' }, { id: 'vid-2', filename: 'clip-2.mp4' }, { id: 'vid-3', filename: 'clip-3.mp4' }],
  loadHistory: vi.fn(),
}));
const film = vi.hoisted(() => ({
  rows: [{ id: 'wr-work-1', title: 'Example Film', data: { shots: [
    { shotId: 's1', file: 'film-still.png', earlier: false },
    { shotId: 's1', file: 'clip-3.mp4', earlier: false },
    { shotId: 's2', file: 'old-still.png', earlier: true },
  ], posterFile: 'poster-pick.png' } }],
  listFilmTakeUsageRows: vi.fn(),
}));
const timeline = vi.hoisted(() => ({
  projects: [{ id: 'tl-1', name: 'Cut A', segments: [{ videoId: 'vid-2' }] }],
  listProjects: vi.fn(),
}));
const dataRoot = createTempDataRoot('media-usage-');
const works = vi.hoisted(() => ({ rows: [] }));
vi.mock('../lib/fileUtils.js', async (orig) => makePathsProxy(await orig(), { dataRoot }));
// The Development file store reads its root from here rather than from fileUtils.
vi.mock('../lib/paths.js', async (orig) => {
  const actual = await orig();
  const wrapped = makePathsProxy(actual, { dataRoot });
  return { ...actual, PATHS: new Proxy({}, { get: (_target, key) => wrapped.PATHS[key] }) };
});
vi.mock('./writersRoom/store.js', () => ({ writersRoomStore: () => ({ listWorkHeaders: async () => works.rows }) }));
vi.mock('node:fs/promises', async (orig) => {
  const actual = await orig();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    stat: vi.fn((file) => {
      for (const [suffix, stamp] of fsStamps.entries()) {
        if (String(file).endsWith(suffix)) return Promise.resolve(stamp);
      }
      return actual.stat(file);
    }),
  };
});
vi.mock('../lib/db.js', () => ({ query: db.query }));
vi.mock('../lib/pgFileFacade.js', () => ({ isFileBackend: () => false }));
vi.mock('./videoGen/history.js', () => ({ loadHistory: (...args) => videoHistory.loadHistory(...args) }));
vi.mock('./writersRoom/local.js', () => ({ getWork: async () => ({ drafts: [] }) }));
vi.mock('./writersRoom/filmTakeUsage.js', () => ({ listFilmTakeUsageRows: (...args) => film.listFilmTakeUsageRows(...args) }));
vi.mock('./videoTimeline/local.js', () => ({ listProjects: (...args) => timeline.listProjects(...args) }));

const { getMediaUsageIndex, assertMediaDeletable, assertMediaKeysDeletable, invalidateMediaUsageCache, readUsage, usageStamp } = await import('./mediaUsage.js');
const { saveAnalysis } = await import('./writersRoom/analysisSnapshots.js');
const { writersRoomEvents } = await import('./writersRoomEvents.js');
const { importFilmDevelopmentFile, removeFilmDevelopmentFile } = await import('./writersRoom/filmDevelopment.js');

const tables = {
  music_video_projects: [{
    id: 'mv-1', title: 'Example Song', data: {
      name: 'Example Song',
      renderHistoryId: 'vid-1',
      scenes: [
        { sceneId: 's-a', referenceImageId: 'still-a.png', takes: [{ kind: 'image', assetId: 'pool-only.png' }] },
        { sceneId: 's-b', videoHistoryId: 'vid-1' },
      ],
      assetMarks: { 'image:marked.png': 'bad' },
    },
  }],
  media_releases: [{ id: 'mp-video-render', title: 'Full episode', data: { renderHistoryId: 'video-render', source: { filename: 'timeline-final.mp4' } } }],
  storyboards: [{
    id: 'sb-1', title: 'Board', data: { beats: [
      { panels: [{ id: 'p-1', selectedTakeId: 't-2', takes: [{ id: 't-1', image: 'draft-take.png' }, { id: 't-2', image: 'chosen-take.png' }] }] },
      { panels: [{ id: 'p-2', image: '/data/images/still-a.png?v=2' }] },
    ] },
  }],
  decks: [{ id: 'deck-1', title: 'Deck', data: { deck: {}, cards: [{ primaryImageRef: 'card-art.png', imageRefs: ['card-art.png'] }] } }],
  tabletop_games: [{ id: 'tabletop-1', title: 'Harbor', data: { components: [{ primaryImageRef: 'token.png', imageRefs: ['token.png'] }] } }],
  mood_boards: [{
    id: 'mb-1', title: 'Mood', data: { items: [{ mediaKey: 'video:clip-2.mp4' }, { imageUrl: '/data/image-thumbnails/still-a.webp' }, { imageUrl: 'https://example.com/pin.jpg' }] },
  }],
};

function fakeQuery(sql) {
  if (sql.includes('UNION ALL')) return { rows: [{ i: 0, f: db.stamp }] };
  if (sql.includes('FROM catalog_ingredient_media m')) {
    return { rows: [
      { media_key: 'still-a.png', kind: 'reference', role: 'sheet:turnaround', id: 'cat-chr-1', name: 'Alice', type: 'character' },
      { media_key: 'set.png', kind: 'reference', role: 'plate', id: 'cat-plc-1', name: 'Example Set', type: 'place' },
    ] };
  }
  const name = /FROM (\w+) WHERE/.exec(sql)?.[1];
  return { rows: tables[name] || [] };
}

const fullStamps = () => Array.from({ length: 35 }, (_, i) => `s${i}-v1`);
const queryWithStamps = (stamps) => (sql) => {
  if (sql.includes('UNION ALL')) return { rows: stamps.map((f, i) => ({ i, f })) };
  return fakeQuery(sql);
};

let run = 0;
beforeEach(() => {
  works.rows = [];
  rmSync(join(dataRoot, 'settings.json'), { force: true });
  rmSync(join(dataRoot, 'writers-room'), { recursive: true, force: true });
  rmSync(join(dataRoot, 'film-development'), { recursive: true, force: true });
  // A fresh fingerprint per test, so no test reads another's cached index.
  db.stamp = `t-${++run}`;
  fsStamps.clear();
  db.query.mockReset();
  db.query.mockImplementation(async (sql) => fakeQuery(sql));
  videoHistory.loadHistory.mockReset();
  videoHistory.loadHistory.mockImplementation(async () => videoHistory.entries);
  film.listFilmTakeUsageRows.mockReset();
  film.listFilmTakeUsageRows.mockImplementation(async () => film.rows);
  timeline.listProjects.mockReset();
  timeline.listProjects.mockImplementation(async () => timeline.projects);
});

describe('media usage index', () => {
  it('finds what records use now, with a link to the shot, panel or record tab', async () => {
    const index = await getMediaUsageIndex();
    expect(index['image:still-a.png']).toEqual([
      { source: 'music-video', label: 'Music video', id: 'mv-1', title: 'Example Song', role: 'Shot 1', href: '/music-video/mv-1/scene/s-a' },
      { source: 'storyboard', label: 'Storyboard', id: 'sb-1', title: 'Board', role: 'Panel 2', href: '/storyboards/sb-1/panel/p-2' },
      { source: 'catalog', label: 'Casting', id: 'cat-chr-1', title: 'Alice', role: 'Sheet', href: '/casting/cat-chr-1/sheets' },
    ]);
    expect(index['video:vid-1'].map((u) => u.role)).toEqual(['Final render', 'Shot 2']);
    expect(index['video:vid-2'].map((u) => [u.source, u.href])).toEqual([['mood-board', '/mood-boards/mb-1'], ['video-timeline', '/media/timeline/tl-1']]);
    expect(index['image:set.png'][0].href).toBe('/environments/cat-plc-1/plates');
    // A panel's chosen take and deck card art are uses.
    expect(index['image:chosen-take.png']).toEqual([
      { source: 'storyboard', label: 'Storyboard', id: 'sb-1', title: 'Board', role: 'Panel 1', href: '/storyboards/sb-1/panel/p-1' },
    ]);
    expect(index['image:card-art.png'].map((u) => [u.source, u.href])).toEqual([['deck', '/decks/deck-1']]);
    expect(index['image:token.png'].map((u) => [u.source, u.href, u.role])).toEqual([['tabletop', '/tabletop/tabletop-1/components', 'Component art']]);
    // Unused takes, marks, thumbnails and outside URLs are not uses.
    expect(index['image:draft-take.png']).toBeUndefined();
    expect(index['image:pool-only.png']).toBeUndefined();
    expect(index['image:marked.png']).toBeUndefined();
    expect(index['image:still-a.webp']).toBeUndefined();
    expect(index['image:pin.jpg']).toBeUndefined();
  });

  it('protects an exact master once a release uses it and links back to that kit', async () => {
    const index = await getMediaUsageIndex();
    expect(index['video:video-render']).toEqual([
      { source: 'media-release', label: 'Media release', id: 'mp-video-render', title: 'Full episode', href: '/media/publish/mp-video-render', role: 'Master render' },
    ]);
    await expect(assertMediaDeletable('video:video-render')).rejects.toMatchObject({ code: 'MEDIA_IN_USE' });
  });

  it('distinguishes historical Film master/receipt metadata from actual current native media and source refs', async () => {
    const saved = tables.media_releases;
    const source = { kind: 'film', workId: 'work', chapterId: null, timelineId: 'cut' };
    tables.media_releases = [{ id: 'mp-video-render', title: 'Story', data: {
      source: { ...source, filename: 'timeline-final.mp4' }, renderHistoryId: 'video-render',
      nativeRenders: [{ renderHistoryId: 'vid-2', source: { ...source, filename: 'clip-2.mp4' } }],
      versionHistory: [{ renderHistoryId: 'vid-1', source: { ...source, filename: 'clip-1.mp4' }, publishKit: { coverArt: { filename: 'old-cover.png' } } }],
      publishKit: { postOptions: { youtube: { releaseRenderId: 'vid-1' }, shorts: { releaseRenderId: 'vid-2' } }, posts: { youtube: { preparedRender: { renderHistoryId: 'vid-1', source: { ...source, filename: 'clip-1.mp4' } } } },
        postHistory: [{ receipt: { preparedRender: { renderHistoryId: 'vid-1', source: { ...source, filename: 'clip-1.mp4' } } } }] },
    } }];
    const savedMusic = tables.music_video_projects;
    tables.music_video_projects = [];
    try {
      const index = await getMediaUsageIndex();
      expect(index['video:vid-1']).toEqual([expect.objectContaining({ source: 'media-release', role: 'Historical Film render metadata' })]);
      await expect(assertMediaDeletable('video:vid-1')).rejects.toMatchObject({ code: 'MEDIA_IN_USE' });
      await expect(assertMediaDeletable('video:vid-1', { ignoreHistoricalFilmRenders: true })).resolves.toBeUndefined();
      await expect(assertMediaDeletable('video:video-render', { ignoreHistoricalFilmRenders: true })).rejects.toMatchObject({ code: 'MEDIA_IN_USE' });
      await expect(assertMediaDeletable('video:vid-2', { ignoreHistoricalFilmRenders: true })).rejects.toMatchObject({ code: 'MEDIA_IN_USE' });
      await expect(assertMediaDeletable('image:old-cover.png', { ignoreHistoricalFilmRenders: true })).rejects.toMatchObject({ code: 'MEDIA_IN_USE' });
    } finally { tables.media_releases = saved; tables.music_video_projects = savedMusic; }
  });

  it('rebuilds only when a source changes', async () => {
    await getMediaUsageIndex();
    const scans = db.query.mock.calls.length;
    await getMediaUsageIndex();
    expect(db.query.mock.calls.length).toBe(scans + 1);
    db.stamp = `${db.stamp}-changed`;
    await getMediaUsageIndex();
    expect(db.query.mock.calls.length).toBeGreaterThan(scans + 2);
  });
});

describe('invalidateMediaUsageCache (live database restore)', () => {
  const restoredRow = { id: 'deck-restored', title: 'Restored', data: { deck: {}, cards: [{ primaryImageRef: 'restored-art.png' }] } };
  afterEach(() => { tables.decks = tables.decks.filter((d) => d !== restoredRow); });

  it('serves restored rows even when the restore leaves the fingerprint unchanged', async () => {
    expect((await getMediaUsageIndex())['image:restored-art.png']).toBeUndefined();
    tables.decks = [...tables.decks, restoredRow];
    // Same stamp: without invalidation the cached index still answers.
    expect((await getMediaUsageIndex())['image:restored-art.png']).toBeUndefined();
    invalidateMediaUsageCache();
    expect((await getMediaUsageIndex())['image:restored-art.png']).toHaveLength(1);
    await expect(assertMediaDeletable('image:restored-art.png')).rejects.toMatchObject({ code: 'MEDIA_IN_USE' });
  });

  // The decks row scan, not the shared fingerprint query that also names the table.
  const isDeckRows = (sql) => !sql.includes('UNION ALL') && sql.includes('FROM decks WHERE');

  it('does not let a build spanning the restore publish its pre-restore index', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    db.query.mockImplementation(async (sql) => {
      const result = fakeQuery(sql);
      // Rows are read before the restore lands, then delivered after it.
      if (isDeckRows(sql)) await gate;
      return result;
    });
    const stale = getMediaUsageIndex();
    await vi.waitFor(() => expect(db.query.mock.calls.some(([sql]) => isDeckRows(sql))).toBe(true));
    invalidateMediaUsageCache();
    tables.decks = [...tables.decks, restoredRow];
    release();
    await stale;
    db.query.mockImplementation(async (sql) => fakeQuery(sql));
    expect((await getMediaUsageIndex())['image:restored-art.png']).toHaveLength(1);
  });
});

describe('assertMediaDeletable', () => {
  it('refuses a used file with its usages unless forced', async () => {
    const err = await assertMediaDeletable('image:still-a.png').catch((e) => e);
    expect(err.status).toBe(409);
    expect(err.code).toBe('MEDIA_IN_USE');
    expect(err.context.usages).toHaveLength(3);
    expect(err.message).toContain('Music video "Example Song" Shot 1');
    await expect(assertMediaDeletable('image:still-a.png', { force: true })).resolves.toBeUndefined();
    await expect(assertMediaDeletable('image:unused.png')).resolves.toBeUndefined();
  });
});

describe('assertMediaKeysDeletable', () => {
  it('refuses a batch if any file is used, and skips the sources the caller vets itself', async () => {
    const keys = ['image:unused.png', 'image:still-a.png'];
    await expect(assertMediaKeysDeletable(keys)).rejects.toMatchObject({ code: 'MEDIA_IN_USE' });
    await expect(assertMediaKeysDeletable(keys, { force: true })).resolves.toBeUndefined();
    // Still used by a storyboard and a mood board besides the music video.
    await expect(assertMediaKeysDeletable(keys, { ignoreSources: ['music-video'] })).rejects.toMatchObject({ code: 'MEDIA_IN_USE' });
    await expect(assertMediaKeysDeletable(['video:vid-1'], { ignoreSources: ['music-video'] })).resolves.toBeUndefined();
  });
});

describe('Film takes', () => {
  it('lists the picture and clip a shot uses, with a link to the shot', async () => {
    const index = await getMediaUsageIndex();
    expect(index['image:film-still.png']).toEqual([
      { source: 'film', label: 'Film', id: 'wr-work-1', title: 'Example Film', role: 'Shot s1 take', href: '/film/wr-work-1/shot/s1' },
    ]);
    expect(index['video:vid-3']).toEqual([
      { source: 'film', label: 'Film', id: 'wr-work-1', title: 'Example Film', role: 'Shot s1 take', href: '/film/wr-work-1/shot/s1' },
    ]);
  });

  it('counts the chosen poster as a use and refuses to delete it unless forced', async () => {
    expect((await getMediaUsageIndex())['image:poster-pick.png']).toEqual([
      { source: 'film', label: 'Film', id: 'wr-work-1', title: 'Example Film', role: 'Poster', href: '/film/wr-work-1' },
    ]);
    await expect(assertMediaDeletable('image:poster-pick.png')).rejects.toMatchObject({ status: 409, code: 'MEDIA_IN_USE' });
    await expect(assertMediaDeletable('image:poster-pick.png', { force: true })).resolves.toBeUndefined();
  });

  it('marks a take that only an earlier version lists and links to the film', async () => {
    expect((await getMediaUsageIndex())['image:old-still.png']).toEqual([
      { source: 'film', label: 'Film', id: 'wr-work-1', title: 'Example Film', role: 'Shot s2 take (earlier version)', href: '/film/wr-work-1' },
    ]);
  });

  it('refuses to delete a take, naming the film and shot, unless forced', async () => {
    for (const key of ['image:film-still.png', 'video:vid-3']) {
      const err = await assertMediaDeletable(key).catch((e) => e);
      expect(err).toMatchObject({ status: 409, code: 'MEDIA_IN_USE' });
      expect(err.message).toContain('Film "Example Film" Shot s1 take');
      expect(err.context.usages[0].href).toBe('/film/wr-work-1/shot/s1');
      await expect(assertMediaDeletable(key, { force: true })).resolves.toBeUndefined();
    }
  });

  it('fingerprints the work rows and their draft hashes, so filing a take rebuilds the index', async () => {
    await getMediaUsageIndex();
    const fingerprint = db.query.mock.calls.map(([sql]) => sql).find((sql) => sql.includes('UNION ALL'));
    expect(fingerprint).toContain('writers_room_works');
    expect(fingerprint).toContain('writers_room_draft_versions');
    expect(fingerprint).toContain('content_hash');
    film.rows = [{ ...film.rows[0], data: { shots: [...film.rows[0].data.shots, { shotId: 's3', file: 'filed-later.png', earlier: false }] } }];
    // Same stamp: the cached index still answers until the fingerprint moves.
    expect((await getMediaUsageIndex())['image:filed-later.png']).toBeUndefined();
    db.stamp = `${db.stamp}-filed`;
    expect((await getMediaUsageIndex())['image:filed-later.png']).toHaveLength(1);
  });
});

describe('a synced script whose text is still on its way', () => {
  let original;
  beforeEach(() => { original = film.rows; invalidateMediaUsageCache(); });
  afterEach(() => { film.rows = original; film.listFilmTakeUsageRows.mockImplementation(async () => film.rows); });

  it('refuses single-file deletion when a saved Film draft cannot be read', async () => {
    film.rows = [{ id: 'wr-work-2', title: 'Unreadable Film', unreadable: true, data: { shots: [] } }];
    expect((await readUsage()).unreadableTitles).toEqual(['Unreadable Film']);
    await expect(assertMediaDeletable('image:unused.png')).rejects.toMatchObject({
      status: 409, code: 'MEDIA_IN_USE', message: expect.stringContaining('A saved draft of "Unreadable Film" cannot be read'),
    });
  });

  it('refuses a file with no known use, unless forced or the caller vets Film itself', async () => {
    film.rows = [{ id: 'wr-work-2', title: 'Late Film', textPending: true, data: { shots: [] } }];
    await expect(assertMediaDeletable('image:unused.png')).rejects.toMatchObject({
      status: 409, code: 'MEDIA_IN_USE', context: { usages: [] }, message: expect.stringContaining('"Late Film" is not on this machine yet'),
    });
    await expect(assertMediaDeletable('image:unused.png', { force: true })).resolves.toBeUndefined();
    await expect(assertMediaKeysDeletable(['image:unused.png'], { ignoreSources: ['film'] })).resolves.toBeUndefined();
  });

  it('still deletes a single file while only an older version is on its way', async () => {
    film.rows = [{ id: 'wr-work-2', title: 'Late Film', earlierTextPending: true, data: { shots: [] } }];
    await expect(assertMediaDeletable('image:unused.png')).resolves.toBeUndefined();
  });

  it.each(['body', 'all'])('does not cache a Film read that a changed text overtook (%s)', async (part) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    film.listFilmTakeUsageRows.mockClear();
    film.listFilmTakeUsageRows.mockImplementationOnce(async () => { const stale = film.rows; await gate; return stale; });
    const inFlight = getMediaUsageIndex();
    await vi.waitFor(() => expect(film.listFilmTakeUsageRows).toHaveBeenCalled());
    film.rows = [{ ...original[0], data: { shots: [{ shotId: 's1', file: 'arrived.png', earlier: false }] } }];
    writersRoomEvents.emit('work-changed', { workId: 'wr-work-1', draftId: 'd', part });
    release();
    expect((await inFlight)['image:arrived.png']).toBeUndefined();
    expect((await getMediaUsageIndex())['image:arrived.png']).toHaveLength(1);
  });
});

const WORK = 'wr-work-a1';
const attach = (filename) => saveAnalysis(WORK, { id: 'script', sceneImages: { 'scene-1': { filename } } });
const writeSettings = (content) => writeFileSync(join(dataRoot, 'settings.json'), content);
const styleSettings = (picks) => JSON.stringify({ musicVideoCharacterStyles: picks });
afterAll(() => rmSync(dataRoot, { recursive: true, force: true }));

describe('Writers Room scene pictures', () => {
  beforeEach(() => { works.rows = [{ id: WORK, title: 'Example Story' }]; });

  it('protects a picture attached after the index was built, and asks before a single delete', async () => {
    await expect(assertMediaDeletable('image:scene one.png')).resolves.toBeUndefined();
    await attach('scene one.png');
    expect((await getMediaUsageIndex())['image:scene one.png']).toEqual([{
      source: 'writers-room-scene', label: 'Writers Room storyboard', id: WORK, title: 'Example Story',
      role: 'Scene picture', href: `/writers-room/works/${WORK}`,
    }]);
    await expect(assertMediaDeletable('image:scene one.png')).rejects.toMatchObject({
      status: 409, code: 'MEDIA_IN_USE', message: expect.stringContaining('Writers Room storyboard "Example Story"'),
    });
    // A delete batch already under way reads the stamp to know whether to look again.
    const stamps = fullStamps();
    db.query.mockImplementation(async (sql) => queryWithStamps(stamps)(sql));
    const settled = await usageStamp();
    await attach('scene-two.png');
    expect(settled).not.toBeNull();
    expect(await usageStamp()).not.toBe(settled);
  });

  it('reuses unchanged scene projections across index rebuilds', async () => {
    const path = join(dataRoot, 'writers-room', 'works', WORK, 'analysis', 'script.json');
    await attach('first.png');
    vi.mocked(readFile).mockClear();
    expect((await getMediaUsageIndex())['image:first.png']).toHaveLength(1);
    invalidateMediaUsageCache();
    expect((await getMediaUsageIndex())['image:first.png']).toHaveLength(1);
    expect(vi.mocked(readFile).mock.calls.filter(([file]) => file === path)).toHaveLength(1);
    await attach('second.png');
    const next = await getMediaUsageIndex();
    expect(next['image:first.png']).toBeUndefined();
    expect(next['image:second.png']).toHaveLength(1);
    expect(vi.mocked(readFile).mock.calls.filter(([file]) => file === path)).toHaveLength(2);
  });

  it('names a work whose analysis cannot be parsed, until the file is readable again', async () => {
    const dir = join(dataRoot, 'writers-room', 'works', WORK, 'analysis');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'script.json'), '{"sceneImages":');
    expect((await readUsage()).unreadableTitles).toEqual(['Example Story']);
    // Repaired by hand: no announcement and no fingerprint change.
    writeFileSync(join(dir, 'script.json'), JSON.stringify({ sceneImages: { s: { filename: 'kept.png' } } }));
    const usage = await readUsage();
    expect(usage.unreadableTitles).toEqual([]);
    expect(usage.index['image:kept.png']).toHaveLength(1);
  });
});

describe('Film scene studies', () => {
  const view = 'summary';
  const saveStudy = async (notes) => {
    const tempPath = join(dataRoot, 'study-upload.md');
    writeFileSync(tempPath, '# Study');
    const { artifact } = await importFilmDevelopmentFile(WORK, { tempPath, originalName: 'study.md', kind: 'plan', notes }, view);
    return artifact.id;
  };
  beforeEach(() => { works.rows = [{ id: WORK, title: 'Example Film' }]; });

  it('protects the clips and frames of a study saved after the index was built, until it is deleted', async () => {
    const keys = ['video:vid-1', 'image:frame one.png', 'video:vid-2'];
    expect((await getMediaUsageIndex())['image:frame one.png']).toBeUndefined();
    // vid-2 stands for a render whose clip is not noted yet: only its job id names it.
    const id = await saveStudy([
      { target: 'Study clip', text: 'clip-1.mp4' },
      { target: 'Study frame', text: 'frame one.png · 1.50s · Composition' },
      { target: 'Study job', text: 'vid-2' },
    ]);
    const index = await getMediaUsageIndex();
    for (const [key, role] of [[keys[0], 'Study clip'], [keys[1], 'Study frame'], [keys[2], 'Study clip']]) {
      expect(index[key]).toContainEqual({
        source: 'film-scene-study', label: 'Film scene study', id: WORK, title: 'Example Film', role, href: `/film/${WORK}`,
      });
    }
    await expect(assertMediaDeletable('image:frame one.png')).rejects.toMatchObject({
      status: 409, code: 'MEDIA_IN_USE', message: expect.stringContaining('Film scene study "Example Film"'),
    });

    await removeFilmDevelopmentFile(WORK, id, view);
    await expect(assertMediaDeletable('image:frame one.png')).resolves.toBeUndefined();
    expect((await getMediaUsageIndex())['video:vid-2'].map((u) => u.source)).not.toContain('film-scene-study');
  });

  it('names a work whose library cannot be read, so cleanup refuses', async () => {
    mkdirSync(join(dataRoot, 'film-development', WORK), { recursive: true });
    writeFileSync(join(dataRoot, 'film-development', WORK, 'library.json'), '{"devArtifacts":');
    expect((await readUsage()).unreadableTitles).toEqual(['Example Film']);

    const path = join(dataRoot, 'film-development', WORK, 'library.json');
    rmSync(path);
    await saveStudy([{ target: 'Study frame', text: 'recovered.png' }]);
    vi.mocked(readFile).mockClear();
    const repaired = await readUsage();
    expect(repaired.unreadableTitles).toEqual([]);
    expect(repaired.index['image:recovered.png']).toHaveLength(1);
    invalidateMediaUsageCache();
    expect((await getMediaUsageIndex())['image:recovered.png']).toHaveLength(1);
    expect(vi.mocked(readFile).mock.calls.filter(([file]) => file === path)).toHaveLength(1);
  });
});

describe('Music Video character style sheets', () => {
  it('protects a picked sheet and lets go of it once cleared', async () => {
    writeSettings(styleSettings({ 'example-style': { referenceImageId: 'sheet.png' } }));
    expect((await getMediaUsageIndex())['image:sheet.png']).toEqual([{
      source: 'music-video-style', label: 'Music Video character style', id: 'example-style', title: 'example-style',
      role: 'Character sheet', href: '/music-video',
    }]);
    await expect(assertMediaDeletable('image:sheet.png')).rejects.toMatchObject({
      code: 'MEDIA_IN_USE', message: expect.stringContaining('Music Video character style "example-style"'),
    });
    // The same size and time on disk must not keep the old answer.
    fsStamps.set('settings.json', { size: 1, mtimeMs: 1 });
    writeSettings(styleSettings({}));
    expect((await getMediaUsageIndex())['image:sheet.png']).toBeUndefined();
  });

  it('does not read a corrupt settings file as no styles', async () => {
    writeSettings('{"musicVideoCharacterStyles":');
    expect((await readUsage()).unreadableTitles).toEqual(['Music Video character styles']);
  });
});

describe('partitioned source cache and bounded-parallel rebuilds', () => {

  afterEach(() => {
    tables.storyboards = tables.storyboards.filter((s) => s.id !== 'sb-edited');
    videoHistory.entries = videoHistory.entries.filter((v) => v.id !== 'vid-4');
    invalidateMediaUsageCache();
  });

  it('re-queries only the changed source on a single-table edit and matches a full build', async () => {
    const stamps = fullStamps();
    db.query.mockImplementation(async (sql) => queryWithStamps(stamps)(sql));
    invalidateMediaUsageCache();
    await getMediaUsageIndex();

    db.query.mockClear();
    videoHistory.loadHistory.mockClear();
    film.listFilmTakeUsageRows.mockClear();
    timeline.listProjects.mockClear();

    // Edit only storyboards (index 2 in USAGE_SOURCES).
    tables.storyboards = [...tables.storyboards, {
      id: 'sb-edited', title: 'Edited Board', data: { beats: [{ panels: [{ id: 'p-new', image: 'edited-panel.png' }] }] },
    }];
    stamps[2] = 's2-v2';

    const incremental = await getMediaUsageIndex();
    expect(db.query.mock.calls).toHaveLength(2);
    expect(db.query.mock.calls[0][0]).toContain('UNION ALL');
    expect(db.query.mock.calls[1][0]).toContain('FROM storyboards WHERE');
    expect(videoHistory.loadHistory).not.toHaveBeenCalled();
    expect(film.listFilmTakeUsageRows).not.toHaveBeenCalled();
    expect(timeline.listProjects).not.toHaveBeenCalled();
    expect(incremental['image:edited-panel.png']).toEqual([
      { source: 'storyboard', label: 'Storyboard', id: 'sb-edited', title: 'Edited Board', role: 'Panel 1', href: '/storyboards/sb-edited/panel/p-new' },
    ]);

    invalidateMediaUsageCache();
    const full = await getMediaUsageIndex();
    expect(incremental).toEqual(full);
  });

  it('runs cold-cache source fetches concurrently within its cap and in parallel with videoLookup', async () => {
    const stamps = fullStamps();
    let inFlightSources = 0;
    let maxInFlightSources = 0;
    let videoLookupActive = false;
    let videoOverlappedSource = false;
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    db.query.mockImplementation(async (sql) => {
      if (sql.includes('UNION ALL')) return { rows: stamps.map((f, i) => ({ i, f })) };
      inFlightSources += 1;
      maxInFlightSources = Math.max(maxInFlightSources, inFlightSources);
      if (videoLookupActive) videoOverlappedSource = true;
      await delay(10);
      inFlightSources -= 1;
      return fakeQuery(sql);
    });
    videoHistory.loadHistory.mockImplementation(async () => {
      videoLookupActive = true;
      await delay(15);
      videoLookupActive = false;
      return videoHistory.entries;
    });

    invalidateMediaUsageCache();
    const index = await getMediaUsageIndex();
    expect(index['image:still-a.png']).toHaveLength(3);
    expect(maxInFlightSources).toBeGreaterThan(1);
    expect(maxInFlightSources).toBeLessThanOrEqual(5);
    expect(videoOverlappedSource).toBe(true);
  });

  it('forces a full rebuild across all sources when video-history.json changes', async () => {
    const stamps = fullStamps();
    db.query.mockImplementation(async (sql) => queryWithStamps(stamps)(sql));
    fsStamps.set('video-history.json', { size: 100, mtimeMs: 1000 });
    invalidateMediaUsageCache();
    await getMediaUsageIndex();

    db.query.mockClear();
    videoHistory.loadHistory.mockClear();
    film.listFilmTakeUsageRows.mockClear();
    timeline.listProjects.mockClear();

    fsStamps.set('video-history.json', { size: 140, mtimeMs: 2000 });
    videoHistory.entries = [...videoHistory.entries, { id: 'vid-4', filename: 'clip-4.mp4' }];

    await getMediaUsageIndex();
    // 1 fingerprint + 31 SQL USAGE_SOURCES + 1 catalog_ingredient_media = 33 SQL queries
    expect(db.query.mock.calls).toHaveLength(33);
    expect(videoHistory.loadHistory).toHaveBeenCalledTimes(1);
    expect(film.listFilmTakeUsageRows).toHaveBeenCalledTimes(1);
    expect(timeline.listProjects).toHaveBeenCalledTimes(1);
  });

  it('prevents a pre-restore in-flight build from populating any per-source slice', async () => {
    const stamps = fullStamps();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const isDeckRows = (sql) => !sql.includes('UNION ALL') && sql.includes('FROM decks WHERE');

    db.query.mockImplementation(async (sql) => {
      const result = queryWithStamps(stamps)(sql);
      if (isDeckRows(sql)) await gate;
      return result;
    });

    invalidateMediaUsageCache();
    const stale = getMediaUsageIndex();
    await vi.waitFor(() => expect(db.query.mock.calls.some(([sql]) => isDeckRows(sql))).toBe(true));

    // Storyboards already completed before restore, but invalidation must discard all slices.
    invalidateMediaUsageCache();
    tables.storyboards = [...tables.storyboards, {
      id: 'sb-edited', title: 'Restored Board', data: { beats: [{ panels: [{ id: 'p-restored', image: 'edited-panel.png' }] }] },
    }];
    release();
    await stale;

    db.query.mockImplementation(async (sql) => queryWithStamps(stamps)(sql));
    const fresh = await getMediaUsageIndex();
    expect(fresh['image:edited-panel.png']).toHaveLength(1);
  });
});
