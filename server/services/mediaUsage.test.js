import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => ({ query: vi.fn(), stamp: 'a' }));
const film = vi.hoisted(() => ({
  rows: [{ id: 'wr-work-1', title: 'Example Film', data: { shots: [
    { shotId: 's1', file: 'film-still.png', earlier: false },
    { shotId: 's1', file: 'clip-3.mp4', earlier: false },
    { shotId: 's2', file: 'old-still.png', earlier: true },
  ], posterFile: 'poster-pick.png' } }],
}));
vi.mock('../lib/db.js', () => ({ query: db.query }));
vi.mock('../lib/pgFileFacade.js', () => ({ isFileBackend: () => false }));
vi.mock('./videoGen/history.js', () => ({
  loadHistory: async () => [{ id: 'vid-1', filename: 'clip-1.mp4' }, { id: 'vid-2', filename: 'clip-2.mp4' }, { id: 'vid-3', filename: 'clip-3.mp4' }],
}));
vi.mock('./writersRoom/filmTakeUsage.js', () => ({ listFilmTakeUsageRows: async () => film.rows }));
vi.mock('./videoTimeline/local.js', () => ({
  listProjects: async () => [{ id: 'tl-1', name: 'Cut A', segments: [{ videoId: 'vid-2' }] }],
}));

const { getMediaUsageIndex, assertMediaDeletable, assertMediaKeysDeletable, invalidateMediaUsageCache } = await import('./mediaUsage.js');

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

let run = 0;
beforeEach(() => {
  // A fresh fingerprint per test, so no test reads another's cached index.
  db.stamp = `t-${++run}`;
  db.query.mockReset();
  db.query.mockImplementation(async (sql) => fakeQuery(sql));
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
