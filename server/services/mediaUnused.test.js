import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { musicVideoLinkedReferenceId } from '../lib/musicVideo/musicVideoConditioning.js';

const state = vi.hoisted(() => ({ tables: {}, catalog: [], videos: [], collections: [], works: [], jobs: [], images: [], deleted: [], failing: new Set(), elsewhere: new Set(), beforeDelete: null, stamp: 0 }));
const dataRoot = createTempDataRoot('media-unused-');
vi.mock('../lib/fileUtils.js', async (orig) => makePathsProxy(await orig(), { dataRoot }));
vi.mock('../lib/db.js', () => ({ query: async (sql) => {
  if (sql.includes('UNION ALL')) return { rows: [{ i: 0, f: `s-${state.stamp}` }] };
  if (sql.includes('FROM catalog_ingredient_media m')) return { rows: state.catalog };
  return { rows: state.tables[/FROM (\w+)(?: c JOIN \w+ p ON p.id = c.project_id)? WHERE/.exec(sql)?.[1]] || [] };
} }));
vi.mock('../lib/pgFileFacade.js', () => ({ isFileBackend: () => false }));
vi.mock('./videoGen/history.js', () => ({ loadHistory: async () => state.videos, loadCompactHistory: async () => state.videos }));
vi.mock('./videoTimeline/local.js', () => ({ listProjects: async () => [] }));
vi.mock('./mediaJobQueue/state.js', () => ({ listJobs: ({ status }) => state.jobs.filter((job) => job.status === status) }));
vi.mock('./mediaCollections.js', () => ({ listCollections: async () => state.collections, getCollection: async () => null, bulkUpdateCollectionItems: async () => {}, musicVideoCollectionId: (id) => `mvc-${id}` }));
vi.mock('./writersRoom/store.js', () => ({ writersRoomStore: () => ({ listWorks: async () => state.works, listWorkHeaders: async () => state.works }) }));
vi.mock('./writersRoom/filmTakeUsage.js', async () => ({ ...await vi.importActual('./writersRoom/filmTakeUsage.js'), listFilmTakeUsageRows: async () => state.tables.film || [] }));
vi.mock('./mediaAssetIndex/db.js', () => ({ listGalleryImageRefs: async () => state.images }));
vi.mock('./musicVideo/projects/projects.js', () => ({
  listProjects: async () => (state.tables.music_video_projects || []).map(({ data }) => data),
  listProjectNames: async () => (state.tables.music_video_projects || []).map(({ id, title }) => ({ id, name: title })),
  mutateProjectRecord: async () => {}, withProjectMediaMutation: (fn) => fn({}),
}));
vi.mock('./musicVideo/requireProject.js', () => ({ requireProject: async () => ({}) }));
vi.mock('../lib/backupSnapshotBoundary.js', () => ({ withBackupAssetPublication: (fn) => fn() }));
vi.mock('./mediaRemoteDelete.js', () => ({ deleteMediaAnywhere: async (kind, id, { hereOnly }) => {
  if (!hereOnly) throw new Error('cleanup must never delete on another machine');
  if (state.elsewhere.has(id)) throw Object.assign(new Error('Another machine owns it'), { code: 'MEDIA_OWNED_ELSEWHERE' });
  await state.beforeDelete?.(id);
  if (state.failing.has(id)) throw new Error('disk is busy');
  state.deleted.push(`${kind}:${id}`);
  return { status: 'deleted' };
} }));
const storyboards = vi.hoisted(() => ({ removeUnusedPanelTakes: vi.fn(async () => {}) }));
vi.mock('./storyboards/index.js', () => storyboards);
const catalog = vi.hoisted(() => ({ detachMedia: vi.fn(async () => {}) }));
vi.mock('./catalogDB/media.js', () => catalog);
const drafts = vi.hoisted(() => ({ editActiveDraftBody: vi.fn(async () => {}) }));
vi.mock('./writersRoom/drafts.js', () => drafts);
vi.mock('./writersRoom/workManifest.js', () => ({ getWork: async () => ({ activeDraftVersionId: 'draft-1' }) }));

const { summarizeUnusedMedia, unusedMediaScope } = await import('./mediaUnused.js');
const { deleteUnusedMedia } = await import('./mediaUnusedDelete.js');
const { saveAnalysis } = await import('./writersRoom/analysisSnapshots.js');
afterAll(() => rmSync(dataRoot, { recursive: true, force: true }));

const musicVideo = (data) => ({ id: 'mv-1', title: 'Example Song', data });
const listed = async (use, project) => {
  const { mediaKeys, excludeKeys } = await unusedMediaScope({ use, project });
  const all = [...state.images.map((ref) => `image:${ref}`), ...state.videos.map(({ id }) => `video:${id}`)];
  return all.filter((key) => (!mediaKeys || mediaKeys.has(key)) && !excludeKeys?.has(key)).sort();
};

beforeEach(() => {
  Object.assign(state, { tables: {}, catalog: [], videos: [], collections: [], works: [], jobs: [], images: [], deleted: [], failing: new Set(), elsewhere: new Set(), beforeDelete: null, stamp: state.stamp + 1 });
  vi.clearAllMocks();
  rmSync(join(dataRoot, 'settings.json'), { force: true });
  rmSync(join(dataRoot, 'writers-room'), { recursive: true, force: true });
});

describe('unused media', () => {
  it('separates earlier takes from media in no project, and leaves used, undecided and queued media out', async () => {
    state.images = ['now.png', 'before.png', 'undecided.png', 'ingredient.png', 'cast-now.png', 'cast-before.png', 'stray.png', 'queued.png', 'collected.png', 'synced.png'];
    state.videos = [
      { id: 'v-now', filename: 'v-now.mp4' }, { id: 'v-before', filename: 'v-before.mp4' },
      { id: 'v-final', filename: 'v-final.mp4', modelId: 'music-video' }, { id: 'v-joined', filename: 'v-joined.mp4', stitchedFrom: ['v-now'] },
    ];
    state.collections = [{ id: 'mine', name: 'Mine', source: 'user', items: [{ kind: 'image', ref: 'collected.png' }] },
      { id: '00000000-0000-4000-8000-000000000001', name: 'From another machine', items: [{ kind: 'image', ref: 'synced.png' }] },
      { id: '00000000-0000-4000-8000-000000000002', name: 'Film renders', source: 'auto', items: [{ kind: 'image', ref: 'stray.png' }] }];
    state.jobs = [{ status: 'queued', params: { sourceImage: '/data/images/queued.png' } }];
    state.tables.music_video_projects = [musicVideo({
      assetMarks: { 'image:ingredient.png': 'ingredient' },
      castAndSets: { images: { hero: { imageId: 'cast-now.png', history: ['cast-before.png'] } } },
      scenes: [
        { sceneId: 'a', referenceImageId: 'now.png', videoHistoryId: 'v-now', takes: [
          { kind: 'image', assetId: 'before.png' }, { kind: 'image', assetId: 'now.png' }, { kind: 'video', assetId: 'v-before' }] },
        { sceneId: 'b', takes: [{ kind: 'image', assetId: 'undecided.png' }] },
      ],
    })];
    expect(await listed('replaced')).toEqual(['image:before.png', 'image:cast-before.png', 'video:v-before']);
    expect(await listed('unlinked')).toEqual(['image:stray.png']);
    expect(await listed('unused')).toEqual(['image:before.png', 'image:cast-before.png', 'image:stray.png', 'video:v-before']);
    const { describe: note } = await unusedMediaScope({ use: 'unused' });
    expect(note('image:before.png')).toEqual([{ label: 'Music video', title: 'Example Song', role: 'Shot 1 still', href: '/music-video/mv-1/scene/a',
      state: 'replaced', by: { key: 'image:now.png', thumbnailUrl: '/data/image-thumbnails/now.webp' } }]);
    expect(note('image:stray.png')).toEqual([]);
  });

  it('keeps an earlier take that another record uses', async () => {
    state.images = ['now.png', 'before.png'];
    state.tables.music_video_projects = [musicVideo({ scenes: [{ sceneId: 'a', referenceImageId: 'now.png', takes: [{ kind: 'image', assetId: 'before.png' }] }] })];
    state.tables.mood_boards = [{ id: 'mb-1', title: 'Mood', data: { items: [{ mediaKey: 'image:before.png' }] } }];
    expect(await listed('unused')).toEqual([]);
  });

  it('keeps an older catalog sheet while a shot still picks it', async () => {
    state.images = ['sheet-1.png', 'sheet-2.png', 'sheet-3.png'];
    state.catalog = state.images.map((media_key, i) => ({ media_key, kind: 'reference', role: 'sheet:turnaround', library: {},
      created_at: `2026-01-0${i + 1}T00:00:00Z`, id: 'chr-1', name: 'Alice', type: 'character' }));
    state.tables.music_video_projects = [musicVideo({ scenes: [{ sceneId: 'a', referenceIds: [musicVideoLinkedReferenceId('sheet-1.png')] }] })];
    expect(await listed('unused')).toEqual(['image:sheet-2.png']);
    // A saved cut holds on to the sheet it was made with, after the project lets go of it.
    state.tables.music_video_cuts = [{ id: 'cut-1', title: 'Cut', data: { projectId: 'mv-1', edit: { scenes: [{ frameReferenceIds: [musicVideoLinkedReferenceId('sheet-1.png')] }] } } }];
    state.tables.music_video_projects = [];
    state.stamp += 1;
    expect(await listed('unused')).toEqual(['image:sheet-2.png']);
  });

  it('narrows to one project: its earlier takes and the unlinked media in its collection', async () => {
    state.images = ['now.png', 'before.png', 'filed.png', 'stray.png'];
    state.tables.music_video_projects = [musicVideo({ scenes: [{ sceneId: 'a', referenceImageId: 'now.png', takes: [{ kind: 'image', assetId: 'before.png' }] }] })];
    state.collections = [{ id: 'mvc-mv-1', name: 'Music video: Example Song', items: [{ kind: 'image', ref: 'filed.png' }, { kind: 'image', ref: 'now.png' }] }];
    expect(await listed('unused', 'music-video:mv-1')).toEqual(['image:before.png', 'image:filed.png']);
    expect(await listed('unlinked', 'music-video:mv-1')).toEqual(['image:filed.png']);
    expect(await summarizeUnusedMedia({ project: 'music-video:mv-1' })).toEqual({
      replaced: { count: 1, bytes: 0 }, unlinked: { count: 1, bytes: 0 }, unread: [], unreadable: [],
      projects: [{ id: 'music-video:mv-1', label: 'Music video', title: 'Example Song', count: 2 }],
    });
    expect((await summarizeUnusedMedia()).unlinked.count).toBe(2);
  });

  it('names the project an unplaced render was made for, and links to it while it exists', async () => {
    state.images = ['filed.png', 'of-deleted.png', 'of-film.png', 'stray.png'];
    state.tables.music_video_projects = [musicVideo({ scenes: [] })];
    state.works = [{ id: 'wr-1', title: 'Example Film', mediaCollectionId: 'col-film' }];
    state.collections = [
      { id: 'mvc-mv-1', name: 'Music video: Example Song', items: [{ kind: 'image', ref: 'filed.png' }] },
      { id: 'mvc-mv-gone', name: 'Music video: Deleted Song', items: [{ kind: 'image', ref: 'of-deleted.png' }] },
      { id: 'col-film', name: 'Example Film', source: 'auto', items: [{ kind: 'image', ref: 'of-film.png' }] },
    ];
    const { describe: note } = await unusedMediaScope({ use: 'unlinked' });
    const filed = { role: null, state: 'filed', by: null };
    expect(note('image:filed.png')).toEqual([{ ...filed, label: 'Music video', title: 'Example Song', href: '/music-video/mv-1/assets' }]);
    expect(note('image:of-deleted.png')).toEqual([{ ...filed, label: 'Music video', title: 'Deleted Song', href: null }]);
    expect(note('image:of-film.png')).toEqual([{ ...filed, label: 'Film', title: 'Example Film', href: '/film/wr-1' }]);
    expect(note('image:stray.png')).toEqual([]);
  });
});

describe('deleteUnusedMedia', () => {
  it('deletes what is still unused, skips what is used now, goes on past a failure, and drops the takes', async () => {
    state.images = ['now.png', 'before.png', 'panel-old.png', 'film-old.png', 'sheet-old.png', 'busy.png'];
    state.failing.add('busy.png');
    state.tables.music_video_projects = [musicVideo({ scenes: [{ sceneId: 'a', referenceImageId: 'now.png', takes: [{ kind: 'image', assetId: 'before.png' }] }] })];
    state.tables.storyboards = [{ id: 'sb-1', title: 'Board', data: { beats: [{ panels: [{ id: 'p', selectedTakeId: 't2',
      takes: [{ id: 't1', image: 'panel-old.png' }, { id: 't2', image: 'panel-now.png' }] }] }] } }];
    state.tables.film = [{ id: 'wr-1', title: 'Film', data: { shots: [
      { shotId: 's1', file: 'film-now.png', earlier: false }, { shotId: 's1', file: 'film-old.png', earlier: false, spare: { by: 'film-now.png' } }] } }];
    state.catalog = ['sheet-old.png', 'sheet-now.png'].map((media_key, i) => ({ media_key, kind: 'reference', role: 'sheet:turnaround', library: {},
      created_at: `2026-01-0${i + 1}T00:00:00Z`, id: 'chr-1', name: 'Alice', type: 'character' }));
    const result = await deleteUnusedMedia(state.images.map((ref) => `image:${ref}`));
    expect(result.skipped).toEqual(['image:now.png']);
    expect(state.deleted).toEqual(['image:before.png', 'image:panel-old.png', 'image:film-old.png', 'image:sheet-old.png']);
    expect(result.items.at(-1)).toEqual({ key: 'image:busy.png', status: 'failed', gone: false, error: 'disk is busy' });
    expect(storyboards.removeUnusedPanelTakes).toHaveBeenCalledWith('sb-1', new Set(['panel-old.png']));
    expect(catalog.detachMedia.mock.calls).toEqual([['chr-1', 'sheet-old.png', 'reference']]);
    const [workId, draftId, edit] = drafts.editActiveDraftBody.mock.calls[0];
    expect([workId, draftId]).toEqual(['wr-1', 'draft-1']);
    const script = (...takes) => `INT. HARBOR - DAY\n\n[[SHOT s1 4s]]\n${takes.map((file) => `[[TAKE ${file}]]\n`).join('')}Waves.\n`;
    expect(edit(script('film-now.png', 'film-old.png', 'other.png', 'film-old.png'))).toBe(script('film-now.png', 'other.png'));
  });

  const filmTakes = (chosen) => [{ id: 'wr-1', title: 'Film', data: { shots: ['one.png', 'two.png', 'three.png']
    .map((file) => ({ shotId: 's1', file, earlier: false, ...(file === chosen ? {} : { spare: { by: chosen } }) })) } }];

  it('keeps a take chosen while an earlier file of the batch was being deleted', async () => {
    state.images = ['one.png', 'two.png', 'three.png'];
    state.tables.film = filmTakes('three.png');
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    state.beforeDelete = (id) => { if (id !== 'one.png') return undefined; started.resolve(); return gate.promise; };
    const running = deleteUnusedMedia(['image:one.png', 'image:two.png']);
    await started.promise;
    state.tables.film = filmTakes('two.png');
    state.stamp += 1;
    gate.resolve();
    expect(await running).toEqual({ items: [{ key: 'image:one.png', status: 'deleted', gone: true }], skipped: ['image:two.png'] });
    expect(state.deleted).toEqual(['image:one.png']);
  });

  it('keeps the note of a deleted take that the shot uses by now', async () => {
    state.images = ['one.png'];
    state.tables.film = filmTakes('three.png');
    await deleteUnusedMedia(['image:one.png']);
    const edit = drafts.editActiveDraftBody.mock.calls[0][2];
    const body = 'INT. HARBOR - DAY\n\n[[SHOT s1 4s]]\n[[TAKE one.png]]\n[[TAKE three.png]]\nWaves.\n';
    expect(edit(body)).toBe(body);
  });

  it('reports a file another machine owns and leaves its record alone', async () => {
    state.images = ['one.png'];
    state.elsewhere.add('one.png');
    state.tables.film = filmTakes('three.png');
    expect((await deleteUnusedMedia(['image:one.png'])).items).toEqual([{ key: 'image:one.png', status: 'elsewhere', gone: false, error: 'Another machine owns it' }]);
    expect(drafts.editActiveDraftBody).not.toHaveBeenCalled();
  });

  it('deletes nothing while a saved version of a film is not on this machine', async () => {
    state.images = ['stray.png'];
    state.tables.film = [{ id: 'wr-1', title: 'Late Film', earlierTextPending: true, data: { shots: [] } }];
    await expect(deleteUnusedMedia(['image:stray.png'])).rejects.toMatchObject({ status: 409, code: 'MEDIA_USE_UNKNOWN' });
    expect(state.deleted).toEqual([]);
    expect((await summarizeUnusedMedia()).unread).toEqual(['Late Film']);
  });
});

describe('media kept outside a database row', () => {
  const WORK = 'wr-work-a1';
  const attach = (filename) => saveAnalysis(WORK, { id: 'script', sceneImages: { 'scene-1': { filename } } });
  const pickSheet = (picks) => writeFileSync(join(dataRoot, 'settings.json'), JSON.stringify({ musicVideoCharacterStyles: picks }));
  beforeEach(() => { state.works = [{ id: WORK, title: 'Example Story' }]; });

  it('leaves out and skips a scene picture and a style sheet, until the sheet is cleared', async () => {
    state.images = ['scene.png', 'sheet.png', 'stray.png'];
    await attach('scene.png');
    pickSheet({ 'example-style': { referenceImageId: 'sheet.png' } });
    expect(await listed('unused')).toEqual(['image:stray.png']);
    expect((await deleteUnusedMedia(state.images.map((ref) => `image:${ref}`))).skipped).toEqual(['image:scene.png', 'image:sheet.png']);
    expect(state.deleted).toEqual(['image:stray.png']);
    pickSheet({});
    expect(await listed('unused')).toEqual(['image:sheet.png', 'image:stray.png']);
  });

  it('keeps a picture attached while an earlier file of the batch was being deleted', async () => {
    state.images = ['one.png', 'two.png'];
    state.beforeDelete = (id) => (id === 'one.png' ? attach('two.png') : undefined);
    expect((await deleteUnusedMedia(['image:one.png', 'image:two.png'])).skipped).toEqual(['image:two.png']);
    expect(state.deleted).toEqual(['image:one.png']);
  });

  it('deletes nothing while an analysis file cannot be read, and names the work', async () => {
    state.images = ['stray.png'];
    const dir = join(dataRoot, 'writers-room', 'works', WORK, 'analysis');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'script.json'), 'not json');
    await expect(deleteUnusedMedia(['image:stray.png'])).rejects.toMatchObject({
      status: 409, code: 'MEDIA_USE_UNKNOWN', message: expect.stringContaining('"Example Story"'),
    });
    expect(state.deleted).toEqual([]);
    expect((await summarizeUnusedMedia()).unreadable).toEqual(['Example Story']);
  });
});
