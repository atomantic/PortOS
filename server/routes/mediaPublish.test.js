import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { timelineCutHash } from '../lib/video/timelineRenders.js';

// The browser adapter handoff uses synthetic local bytes, not a real media
// upload; the independent location-sanitizer suite covers decoding metadata.
vi.mock('../lib/sharing/withoutLocation.js', async original => ({ ...await original(), withoutLocation: vi.fn(async source => source) }));
vi.mock('../lib/paths.js', async original => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('media-publish-') }));
const state = vi.hoisted(() => ({
  records: new Map(), history: [], currentHistory: null, timelines: [], platforms: {}, corruptSettings: false, revision: null, revisionsByWorkId: null,
  validateWorkId: false,
  emit: vi.fn(), retire: vi.fn(async () => {}), createNativeCut: vi.fn(),
  listProjects: vi.fn(), readHistorySnapshot: vi.fn(), readHistoryById: vi.fn(), getWork: vi.fn(), getActiveDraftsByWorkIds: vi.fn(),
}));
vi.mock('../lib/db.js', async original => {
  const query = async (sql, [id, json] = []) => {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.startsWith('INSERT INTO media_releases') || sql.startsWith('UPDATE media_releases')) {
      state.records.set(id, JSON.parse(json));
      return { rows: [] };
    }
    if (sql.startsWith('SELECT data FROM media_releases')) return { rows: state.records.has(id) ? [{ data: state.records.get(id) }] : [] };
    if (sql.includes("WHERE data->>'trackId'")) {
      return { rows: Array.from(state.records).filter(([, data]) => data.trackId === id).map(([key, data]) => ({ id: key, name: data.name })) };
    }
    if (sql.includes("data ? 'publishKit'")) {
      return { rows: Array.from(state.records, ([key, data]) => ({ id: key, data: structuredClone(data) })).filter(row => row.data.publishKit) };
    }
    if (sql.includes("data->>'filmCanonical' = 'true'")) return { rows: Array.from(state.records, ([key, data]) => ({ id: key, data }))
      .filter(({ data }) => data.filmCanonical === true && data.source?.kind === 'film' && (data.renderHistoryId === id || data.versionHistory?.some(record => record.renderHistoryId === id)))
      .map(({ id, data }) => ({ id, source: data.source })) };
    if (sql.startsWith('SELECT id, data')) return { rows: Array.from(state.records, ([key, data]) => ({ id: key, name: data.name, source: data.source, archivedAt: data.archivedAt, unprepared: data.unprepared, filmCanonical: data.filmCanonical, renderHistoryId: data.renderHistoryId, posts: data.publishKit?.posts, skippedTargets: data.publishKit?.skippedTargets, postOptions: data.publishKit?.postOptions, nativeRenders: data.nativeRenders })).filter(row => !sql.includes("WHERE data#>>'{source,workId}'") || row.source?.workId === id) };
    throw new Error('Unexpected database operation');
  };
  return { ...await original(), query, withTransaction: fn => fn({ query }) };
});
vi.mock('../services/settings.js', async original => ({
  ...await original(), getSettings: async () => ({ musicVideoPublishing: { platforms: state.platforms } }),
  getSettingsWithStatus: async () => ({
    corrupt: state.corruptSettings, settings: { musicVideoPublishing: { platforms: state.platforms } },
  }),
}));
vi.mock('../services/videoGen/history.js', async original => ({
  ...await original(),
  readHistorySnapshot: async () => { state.readHistorySnapshot(); return state.history; },
  readHistoryById: async () => {
    state.readHistoryById();
    const byId = new Map();
    for (const item of state.currentHistory ?? state.history) {
      if (item?.id !== undefined && !byId.has(item.id)) byId.set(item.id, item);
    }
    return byId;
  },
  getHistoryItem: async id => (state.currentHistory ?? state.history).find(item => item.id === id),
  mutateVideoHistory: async mutator => (state.history = await mutator(state.history)),
}));
const portraitModel = vi.hoisted(() => ({ resolveProvider: vi.fn(), run: vi.fn(), verifyImages: vi.fn() }));
vi.mock('../services/promptRunner.js', async original => ({
  ...await original(), resolveProviderAndModel: (...args) => portraitModel.resolveProvider(...args),
  runPromptThroughProvider: (...args) => portraitModel.run(...args), assertVisionRunUsedImages: (...args) => portraitModel.verifyImages(...args),
}));
vi.mock('../services/videoTimeline/local.js', async original => ({
  ...await original(),
  listProjects: async () => { state.listProjects(); return state.timelines; },
  getProject: async id => state.timelines.find(t => t.id === id), retireFilmReleaseRenderStorage: state.retire,
}));
vi.mock('../services/writersRoom/filmChapterCut.js', async original => ({ ...await original(), createFilmChapterCut: state.createNativeCut }));
vi.mock('../services/writersRoom/workManifest.js', async original => {
  const { assertValidWorkId } = await import('../services/writersRoom/_shared.js');
  return {
    ...await original(),
    getWork: async id => {
      state.getWork(id);
      if (state.validateWorkId) assertValidWorkId(id);
      const rev = state.revisionsByWorkId ? state.revisionsByWorkId.get(id) : state.revision;
      return rev ? { activeDraftVersionId: rev.id, drafts: [rev] } : null;
    },
    getActiveDraftsByWorkIds: async workIds => {
      const ids = [...new Set([...(workIds || [])].filter(Boolean))];
      state.getActiveDraftsByWorkIds(ids);
      if (state.validateWorkId) {
        for (const id of ids) assertValidWorkId(id);
      }
      const active = new Map();
      for (const id of ids) {
        const rev = state.revisionsByWorkId ? state.revisionsByWorkId.get(id) : state.revision;
        if (rev) active.set(id, rev);
      }
      return active;
    },
  };
});
vi.mock('../services/socketIo.js', async original => ({ ...await original(), emitToOperators: state.emit }));
vi.mock('../services/tracks/index.js', async original => ({
  ...await original(), getTrack: async id => ({
    score: { id, title: 'Soundtrack', audioFilename: 'score.wav' }, kept: { id, title: 'Kept Song', audioFilename: 'kept.wav' },
  })[id] ?? null,
}));
// `pg` stands in for the PostgreSQL backend, the only one that holds releases.
vi.mock('../lib/pgFileFacade.js', async original => {
  const actual = await original();
  return { ...actual, isFileBackend: () => !state.pg && actual.isFileBackend() };
});

const { mkdir, readFile, rm, writeFile } = await import('node:fs/promises');
const { join } = await import('node:path');
const { PATHS } = await import('../lib/paths.js');
const { default: timeline } = await import('./videoTimeline.js');
const { default: publishing } = await import('./musicVideoPublish.js');
const { default: delivery } = await import('./musicVideoDelivery.js');
const { default: festival } = await import('./musicVideoFestivalPacket.js');
const { buildPublishPayload } = await import('../services/musicVideo/publish/payloads.js');
const app = express();
app.use(express.json());
app.use('/api/video-timeline', timeline);
app.use('/api/music-video', publishing, delivery, festival);
app.use(errorMiddleware);
const releases = '/api/video-timeline/releases';
const copy = '/api/music-video/mp-original/publish-kit/copy';
const cut = { id: 'cut', name: 'Full cut', source: { kind: 'film', workId: 'film', draftId: 'active', contentHash: 'current', soundtrackRevision: null, finishingRevision: null, chapterId: null }, segments: [], overlays: [], audio: { tracks: [], clipVolume: 1 } };
const master = { id: 'original', timelineProjectId: 'cut', filename: 'full.mp4', createdAt: '2026-01-01T00:00:00Z',
  timelineCutHash: timelineCutHash(cut), width: 1280, height: 720, numFrames: 2400, fps: 24 };
const evidenceFor = id => {
  const item = state.history.find(entry => entry.id === id);
  return { timelineId: item.timelineProjectId, filename: item.filename, renderedAt: item.createdAt, timelineCutHash: item.timelineCutHash, width: item.width, height: item.height };
};
beforeEach(async () => {
  state.records.clear();
  state.revision = { id: 'active', contentHash: 'current', finishing: { frame: { aspect: '16:9', height: 720 } } };
  state.revisionsByWorkId = null;
  state.validateWorkId = false;
  state.pg = false;
  state.platforms = {};
  state.corruptSettings = false;
  state.history = [{ ...master }];
  state.currentHistory = null;
  state.timelines = [{ ...cut }];
  state.emit.mockClear();
  state.listProjects.mockClear();
  state.readHistorySnapshot.mockClear();
  state.readHistoryById.mockClear();
  state.getWork.mockClear();
  state.getActiveDraftsByWorkIds.mockClear();
  await mkdir(PATHS.videos, { recursive: true });
  await writeFile(join(PATHS.videos, 'full.mp4'), 'full cut');
});
afterAll(cleanupTempDataRoots);

describe('publishing a Film or Timeline render', () => {
  it('defaults a fresh release to the main Substack post without an additional Note, then preserves explicit opt-in', async () => {
    state.platforms = { substack: { enabled: true }, substackNotes: { enabled: true } };
    const detail = await request(app).get(`${releases}/mp-original`);
    expect(detail.body).toMatchObject({ unprepared: true, publishKit: { skippedTargets: ['suno', 'sunoHook', 'distrokid', 'substackNotes'] } });
    expect(state.records.size).toBe(0);
    const listing = await request(app).get(releases);
    expect(listing.body.items[0].progress).toMatchObject({ included: ['substack'], posted: [], status: 'not-started' });
    const saved = await request(app).patch(copy).set('x-portos-release-render', 'original').send({ substack: { title: 'Main post' } });
    expect(saved.status).toBe(200);
    expect(saved.body.project.unprepared).toBeUndefined();
    expect(saved.body.project.publishKit.skippedTargets).toContain('substackNotes');
    expect(saved.body.project.publishKit.posts).toBeUndefined();
    const optedIn = await request(app).patch(copy).set('x-portos-release-render', 'original').send({ skippedTargets: [] });
    expect(optedIn.status).toBe(200);
    expect(optedIn.body.project.publishKit.skippedTargets).toBeUndefined();
    expect((await request(app).get(`${releases}/mp-original`)).body.publishKit.skippedTargets).toBeUndefined();
    expect((await request(app).get(releases)).body.items[0].progress).toMatchObject({ included: ['substack', 'substackNotes'], posted: [] });
  });

  it('includes Notes for a new Notes-only release and does not alter an existing release or separate receipt', async () => {
    state.platforms = { substack: { enabled: false }, substackNotes: { enabled: true } };
    const fresh = (await request(app).get(`${releases}/mp-original`)).body;
    expect(fresh.publishKit.skippedTargets).not.toContain('substackNotes');
    expect((await request(app).get(releases)).body.items[0].progress.included).toEqual(['substackNotes']);
    const existing = { name: fresh.name, source: fresh.source, renderHistoryId: 'original', filmCanonical: true,
      publishKit: { copy: { substackNotes: { caption: 'Separate note' } }, posts: { substackNotes: { url: 'https://example.test/note', postedAt: '2026-01-02T00:00:00Z' } } } };
    state.records.set('mp-original', existing);
    state.platforms.substack.enabled = true;
    const again = (await request(app).get(`${releases}/mp-original`)).body;
    expect(again.unprepared).toBeUndefined();
    expect(again.publishKit).toEqual(existing.publishKit);
    expect(state.records.get('mp-original')).toEqual(existing);
  });

  it('previews without creating a project, then persists only release choices through the shared API', async () => {
    const detail = await request(app).get(`${releases}/mp-original`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ name: 'Full cut', renderHistoryId: 'original', audioAnalysis: { durationSec: 100 },
      source: { kind: 'film', workId: 'film', timelineId: 'cut', filename: 'full.mp4' },
      publishKit: { skippedTargets: ['suno', 'sunoHook', 'distrokid'] } });
    expect(state.records.size).toBe(0);
    const patch = { youtube: { title: 'Episode one' }, facebook: { post: 'Remember this?' }, skippedTargets: ['x', 'suno'] };
    const saved = await request(app).patch(copy).set('x-portos-release-render', 'original').send(patch);
    expect(saved.status).toBe(200);
    expect(state.emit).toHaveBeenCalledWith('media-publish:changed', { id: 'mp-original' });
    const reopened = await request(app).get(`${releases}/mp-original`);
    expect(reopened.body.publishKit).toMatchObject({ copy: { youtube: patch.youtube, facebook: patch.facebook }, skippedTargets: patch.skippedTargets });
    expect((await request(app).patch(copy).set('x-portos-release-render', 'original').send({ skippedTargets: [] })).body.project.publishKit.skippedTargets).toBeUndefined();
    expect((await request(app).get(`${releases}/mp-original`)).body.publishKit.skippedTargets).toBeUndefined();
  });

  it('saves long X copy on the canonical release and previews the complete main and reply text', async () => {
    const hook = 'Director notes. '.repeat(100).trim();
    const story = 'Independent reply. '.repeat(50).trim();
    const followup = 'Separate follow-up. '.repeat(50).trim();
    const patch = { notes: hook, x: { hook, story }, postOptions: { x: { xFollowupText: followup } } };
    const saved = await request(app).patch(copy).set('x-portos-release-render', 'original').send(patch);
    expect(saved.status).toBe(200);
    expect(saved.body.project.publishKit).toMatchObject({ notes: hook, copy: { x: { hook, story } }, postOptions: { x: { xFollowupText: followup } } });
    state.platforms.x = { enabled: true };
    const preview = await request(app).post('/api/music-video/mp-original/publish/x/preview').set('x-portos-release-render', 'original').send({ releaseRenderId: 'original' });
    expect(preview.status).toBe(200);
    expect(preview.body.ready).toBe(true);
    expect(preview.body.parts.map(part => part.text)).toEqual(expect.arrayContaining([hook, story]));
    const later = await request(app).post('/api/music-video/mp-original/publish/x/preview').set('x-portos-release-render', 'original').send({ releaseRenderId: 'original', xFollowup: true, xFollowupText: followup });
    expect(later.body.ready).toBe(true);
    expect(later.body.parts.map(part => part.text)).toContain(followup);
    expect(state.records.get('mp-original').publishKit.posts).toBeUndefined();
    expect(state.records.get('mp-original').publishKit.copy.x).toEqual({ hook, story });
  });

  it('renames only the exact release, preserving saved copy, receipts and source identity', async () => {
    const source = { timelineId: 'cut', filename: 'full.mp4' };
    const endpoint = `${releases}/mp-original/name`;
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ youtube: { title: 'Saved destination title' }, x: { hook: 'Draft post' } });
    state.records.get('mp-original').publishKit.posts = { youtube: { url: 'https://example.org/posted' } };
    const before = structuredClone(state.records.get('mp-original'));
    state.emit.mockClear();
    for (const name of ['', '   ', 'x'.repeat(201)]) {
      expect((await request(app).patch(endpoint).send({ name, source })).status).toBe(400);
    }
    expect((await request(app).patch(endpoint).send({ name: 'Wrong source', source: { ...source, filename: 'other.mp4' } })).status).toBe(404);
    expect((await request(app).patch(endpoint).send({ name: 'Wrong edit', source, publishKit: {} })).status).toBe(400);
    expect(state.records.get('mp-original')).toEqual(before);
    expect(state.emit).not.toHaveBeenCalled();
    const renamed = await request(app).patch(endpoint).send({ name: '  The film title  ', source });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toEqual({ id: 'mp-original', name: 'The film title' });
    expect(state.records.get('mp-original')).toEqual({ ...before, name: 'The film title' });
    expect(state.timelines[0].name).toBe('Full cut');
    expect(state.history[0]).toEqual(master);
    expect(await readFile(join(PATHS.videos, 'full.mp4'), 'utf8')).toBe('full cut');
    expect(state.emit).toHaveBeenCalledExactlyOnceWith('media-publish:changed', { id: 'mp-original' });
    await request(app).patch(endpoint).send({ name: 'The film title', source });
    expect(state.emit).toHaveBeenCalledTimes(1);
    const detail = await request(app).get(`${releases}/mp-original`);
    expect(detail.body).toMatchObject({ name: 'The film title', source, publishKit: before.publishKit });
    expect((await request(app).get(`${releases}?search=The%20film%20title`)).body.items).toMatchObject([{ name: 'The film title', started: true }]);
    state.platforms = { youtube: { enabled: true } };
    const preview = await request(app).post('/api/music-video/mp-original/publish-kit/copy/preview').set('x-portos-release-render', 'original').send({ include: { title: true } });
    expect(preview.status).toBe(200);
    expect(preview.body.prompt).toContain('Video title: The film title');
    expect(preview.body.prompt).not.toContain('Video title: Full cut');
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Another draft' } });
    expect(state.records.get('mp-original').name).toBe('The film title');
  });

  it('renames an unprepared render without preparing a kit or hiding it', async () => {
    const source = { timelineId: 'cut', filename: 'full.mp4' };
    const endpoint = `${releases}/mp-original/name`;
    expect((await request(app).patch(endpoint).send({ name: 'Full cut', source })).status).toBe(200);
    expect(state.records.size).toBe(0);
    expect((await request(app).patch(endpoint).send({ name: 'Film name', source })).status).toBe(200);
    expect(state.records.get('mp-original')).toMatchObject({ name: 'Film name', source, unprepared: true });
    expect(state.records.get('mp-original')).not.toHaveProperty('publishKit');
    expect((await request(app).get(`${releases}?view=unprepared`)).body.items).toMatchObject([{ name: 'Film name', started: false }]);
    expect((await request(app).get(`${releases}?view=active`)).body.items).toEqual([]);
    await request(app).patch(`${releases}/mp-original/archive`).send({ archived: true, source });
    expect((await request(app).get(`${releases}?view=archived`)).body.items).toMatchObject([{ name: 'Film name', started: false }]);
    await request(app).patch(`${releases}/mp-original/archive`).send({ archived: false, source });
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Draft' } });
    expect((await request(app).get(`${releases}?view=active`)).body.items).toMatchObject([{ name: 'Film name', started: true }]);
  });

  it.each([
    [960, 720, '4:3'], [1104, 816, '4:3'], [1280, 720, '16:9'], [720, 1280, '9:16'], [720, 720, '1:1'], [undefined, undefined, '16:9'],
  ])('describes a %s x %s render as %s before and after saving options', async (width, height, aspectRatio) => {
    state.history = [{ ...master, width, height }];
    // The timeline's canvas changed after the export; the file's own shape still wins.
    state.timelines = [{ ...cut, source: null, finishing: { frame: { aspect: '9:16', height: 1920 } } }];
    expect((await request(app).get(`${releases}/mp-original`)).body.treatment.brief.aspectRatio).toBe(aspectRatio);
    const saved = await request(app).patch(copy).set('x-portos-release-render', 'original').send({ youtube: { title: 'Episode one' } });
    expect(saved.body.project.treatment.brief.aspectRatio).toBe(aspectRatio);
    expect((await request(app).get(`${releases}/mp-original`)).body.treatment.brief.aspectRatio).toBe(aspectRatio);
  });

  it('previews an existing square Film release as its exact master even without a vertical cut', async () => {
    state.history = [{ ...master, width: 1080, height: 1080 }];
    state.revision.finishing.frame = { aspect: '1:1', height: 1080 };
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ shorts: { title: 'Square film' } });
    const record = state.records.get('mp-original');
    record.publishKit.master = { filename: 'full.mp4', renderHistoryId: 'original' };
    const detail = await request(app).get(`${releases}/mp-original`);
    expect(detail.body.renderMedia).toEqual({ width: 1080, height: 1080, durationSec: 100 });
    expect(buildPublishPayload('shorts', detail.body).video.name).toBe('full.mp4');
    const preview = await request(app).post('/api/music-video/mp-original/publish/shorts/preview').set('x-portos-release-render', 'original').send({});
    expect(preview.status).toBe(200);
    expect(JSON.stringify(preview.body)).toContain('Original master · 1080 × 1080 · no crop');
  });

  it('queues Paint the title from a film release using the actual artwork admission policy', async () => {
    const { __setYoutubeThumbnailDepsForTests } = await import('../services/musicVideo/youtubeThumbnail.js');
    const { assertMusicVideoJobPolicy } = await import('../services/mediaJobQueue/execution.js');
    const { registerMediaRuntimeModules, MEDIA_RUNTIME_MODULES } = await import('../services/bootHookRegistry.js');
    const getMusicVideoProject = vi.fn(async () => null);
    registerMediaRuntimeModules(Object.fromEntries(MEDIA_RUNTIME_MODULES.map(name => [
      name, async () => name === 'musicVideoProjects' ? { getProject: getMusicVideoProject } : {},
    ])));
    const enqueue = vi.fn(async ({ kind, params }) => {
      await assertMusicVideoJobPolicy(kind, params);
      return { jobId: 'job-painted-thumbnail' };
    });
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ youtube: { title: 'Film title' } });
    state.records.get('mp-original').publishKit.thumbnails = ['frame.jpg'];
    await mkdir(PATHS.videoThumbnails, { recursive: true });
    await writeFile(join(PATHS.videoThumbnails, 'frame.jpg'), 'synthetic reference');
    __setYoutubeThumbnailDepsForTests({
      getSettings: async () => ({}), defaultRoute: async () => ({ mode: 'codex', model: null }),
      imageParams: async (_settings, route, common) => ({ ...common, mode: route.mode }),
      enqueue, jobStatus: async () => 'queued',
    });
    try {
      const res = await request(app).post('/api/music-video/mp-original/publish-kit/youtube-thumbnail/paint').set('x-portos-release-render', 'original').send({
        source: { kind: 'thumbnail', filename: 'frame.jpg' }, title: 'Film title',
      });
      expect(res.status).toBe(200);
      expect(enqueue).toHaveBeenCalledOnce();
      expect(getMusicVideoProject).not.toHaveBeenCalled();
      const [job] = enqueue.mock.calls[0];
      const requestId = job.params.musicVideo.youtubeThumbnail.requestId;
      expect(job).toMatchObject({ kind: 'image', owner: 'music-video-youtube-thumbnail:mp-original', params: {
        musicVideo: { projectId: 'mp-original', youtubeThumbnail: { requestId } },
        referenceImagePaths: [join(PATHS.videoThumbnails, 'frame.jpg')],
      } });
      expect(res.body.project.publishKit.youtubeThumbnail.pending).toMatchObject({ requestId, jobId: 'job-painted-thumbnail' });
      expect(state.records.get('mp-original').publishKit.youtubeThumbnail.lastError).toBeNull();
    } finally {
      __setYoutubeThumbnailDepsForTests({});
    }
  });

  it('uses the full master and social encode for drafts and refuses a skipped platform', async () => {
    const { project } = (await request(app).patch(copy).set('x-portos-release-render', 'original').send({
      youtube: { title: 'The complete opening' }, linkedin: { post: 'Take a look' },
    })).body;
    const owner = state.records.get(project.id);
    owner.publishKit.master = { renderHistoryId: 'original', filename: 'full.mp4' };
    owner.publishKit.exports = [{ kind: 'teaser', filename: 'preview.mp4' }, { kind: 'x-1080p', filename: 'social.mp4' }];
    const reopened = (await request(app).get('/api/video-timeline/releases/mp-original')).body;
    expect(buildPublishPayload('youtube', reopened).video.name).toBe('full.mp4');
    expect(buildPublishPayload('linkedin', reopened, { socialFormat: 'native' }).video.name).toBe('full.mp4');
    const blocked = await request(app).post('/api/music-video/mp-original/publish/suno/preview').set('x-portos-release-render', 'original').send({});
    expect(blocked.body).toMatchObject({ ready: false, problem: expect.stringMatching(/skipped/) });
  });

  it('keeps a saved earlier version distinct when a new render becomes available', async () => {
    state.timelines = [{ ...cut, source: null }];
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'First draft' } });
    state.history.push({ ...master, id: 'later', filename: 'next.mp4', createdAt: '2026-01-02T00:00:00Z' });
    await writeFile(join(PATHS.videos, 'next.mp4'), 'new cut');
    const index = await request(app).get(`${releases}?limit=2`);
    expect(index.body.items).toMatchObject([
      { id: 'mp-later', source: { kind: 'timeline' }, started: false, older: false },
      { id: 'mp-original', started: true, older: true },
    ]);
    expect((await request(app).get(`${releases}/mp-later`)).body.publishKit.copy).toBeUndefined();
    expect((await request(app).get(`${releases}/mp-original`)).body.publishKit.copy.x.hook).toBe('First draft');
    state.timelines[0].audio = { tracks: [], clipVolume: 0 };
    expect((await request(app).get(releases)).body.items).toMatchObject([{ id: 'mp-original', older: true }]);
    state.history[0].filename = 'next.mp4';
    expect((await request(app).get(`${releases}/mp-original`)).status).toBe(404);
  });

  it('searches names before pagination and only exposes the matched render thumbnail', async () => {
    state.timelines[0] = { ...cut, source: null };
    state.history[0].thumbnail = 'old-render.jpg';
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'First draft' } });
    state.timelines[0] = { ...cut, name: 'New cut' };
    state.history.push({ ...master, id: 'later', filename: 'next.mp4', thumbnail: '../wrong.jpg', createdAt: '2026-01-02T00:00:00Z' });
    await writeFile(join(PATHS.videos, 'next.mp4'), 'new cut');
    const first = (await request(app).get(releases + '?limit=1&search=new')).body;
    expect(first).toMatchObject({ total: 1, items: [{ id: 'mp-later', thumbnail: null }] });
    const previous = async () => (await request(app).get(releases + '?limit=1&search=FULL')).body;
    expect(await previous()).toMatchObject({ total: 1, items: [{ id: 'mp-original', thumbnail: 'old-render.jpg' }] });
    state.history[0].filename = 'replacement.mp4';
    expect(await previous()).toMatchObject({ total: 1, items: [{ id: 'mp-original', thumbnail: null, unavailable: true }] });
  });

  it.each([false, true])('withholds a stale history preview while retaining saved receipts (orphan: %s)', async orphan => {
    state.timelines[0] = { ...cut, source: null };
    state.history[0].thumbnail = 'old-render.jpg';
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Draft' } });
    state.records.get('mp-original').publishKit.posts = { youtube: { url: 'https://example.org/video' } };
    if (orphan) state.timelines = [];
    await writeFile(join(PATHS.videos, 'replacement.mp4'), 'replacement cut');
    state.currentHistory = [{ ...master, filename: 'replacement.mp4', thumbnail: 'replacement.jpg' }];
    expect((await request(app).get(releases)).body.items).toMatchObject([{
      id: 'mp-original', source: { filename: 'full.mp4' }, unavailable: true,
      thumbnail: null, renderMedia: null,
      progress: { posted: [{ target: 'youtube', url: 'https://example.org/video' }] },
    }]);
    expect((await request(app).get(releases + '/mp-original')).status).toBe(404);
  });

  it('uses the latest preview only when the render identity still matches', async () => {
    state.timelines[0] = { ...cut, source: null };
    state.history[0].thumbnail = 'old-render.jpg';
    state.history.push({ ...master, thumbnail: 'duplicate.jpg' });
    state.currentHistory = [{ ...master, thumbnail: 'replacement.jpg' }];
    expect((await request(app).get(releases)).body.items).toMatchObject([{ id: 'mp-original', thumbnail: 'replacement.jpg', unavailable: false }]);
    state.currentHistory[0].timelineProjectId = 'other-cut';
    expect((await request(app).get(releases)).body.items).toMatchObject([{ id: 'mp-original', thumbnail: null, unavailable: true }]);
  });

  it('summarizes current included destinations and keeps historical receipts when settings change', async () => {
    state.platforms = { youtube: { enabled: true }, x: { enabled: true }, suno: { enabled: true } };
    const list = async (query = '') => (await request(app).get(releases + query)).body.items;
    expect((await list())[0].progress).toEqual({ status: 'not-started', included: ['youtube', 'x'], posted: [], done: 0 });
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Draft' } });
    expect((await list())[0].progress.status).toBe('in-progress');
    const record = state.records.get('mp-original');
    record.publishKit.posts = { youtube: { url: 'https://example.org/video' }, x: { reception: 'good' }, reddit: { postedAt: '2026-01-01' } };
    expect((await list())[0].progress).toEqual({ status: 'in-progress', included: ['youtube', 'x'], done: 1,
      posted: [{ target: 'youtube', url: 'https://example.org/video' }, { target: 'reddit', url: null }] });
    record.publishKit.skippedTargets = ['x', 'suno'];
    expect((await list())[0].progress).toMatchObject({ status: 'complete', included: ['youtube'], done: 1 });
    state.platforms.youtube.enabled = false;
    expect((await list())[0].progress).toMatchObject({ status: 'no-targets', included: [], done: 0, posted: [{ target: 'youtube' }, { target: 'reddit' }] });
    state.corruptSettings = true;
    expect((await list())[0].progress).toMatchObject({ status: 'unknown', included: null, done: null, posted: [{ target: 'youtube' }, { target: 'reddit' }] });
  });

  it('filters active, completed and archived releases before pagination and search; restores according to current settings', async () => {
    state.platforms = { youtube: { enabled: true } };
    state.timelines[0] = { ...cut, source: null };
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ youtube: { title: 'Draft' } });
    state.records.get('mp-original').publishKit.posts = { youtube: { url: 'https://example.org/video' } };
    state.history.push({ ...master, id: 'later', filename: 'next.mp4', createdAt: '2026-01-02T00:00:00Z' });
    await writeFile(join(PATHS.videos, 'next.mp4'), 'new cut');
    const list = async view => (await request(app).get(`${releases}?view=${view}&limit=1&search=full`)).body;
    expect(await list('active')).toMatchObject({ total: 0, items: [] });
    expect(await list('unprepared')).toMatchObject({ total: 1, items: [{ id: 'mp-later' }] });
    expect(await list('completed')).toMatchObject({ total: 1, items: [{ id: 'mp-original', progress: { status: 'complete', posted: [{ target: 'youtube' }] } }] });
    expect(await list('archived')).toMatchObject({ total: 0, items: [] });
    await request(app).patch(`${releases}/mp-original/archive`).send({ archived: true });
    expect(await list('completed')).toMatchObject({ total: 0, items: [] });
    expect(await list('active')).toMatchObject({ total: 0, items: [] });
    expect(await list('unprepared')).toMatchObject({ total: 1, items: [{ id: 'mp-later' }] });
    expect(await list('archived')).toMatchObject({ total: 1, items: [{ id: 'mp-original', progress: { status: 'complete' } }] });
    await request(app).patch(`${releases}/mp-original/archive`).send({ archived: false });
    expect(await list('completed')).toMatchObject({ total: 1, items: [{ id: 'mp-original' }] });
    state.platforms.x = { enabled: true };
    expect(await list('completed')).toMatchObject({ total: 0, items: [] });
    expect(await list('active')).toMatchObject({ total: 1, items: [{ id: 'mp-original' }] });
    const prepared = structuredClone(state.records.get('mp-original'));
    state.platforms.x.enabled = false;
    expect(await list('completed')).toMatchObject({ total: 1, items: [{ id: 'mp-original' }] });
    expect(state.records.get('mp-original')).toEqual(prepared);
    state.platforms.x.enabled = true;
    await request(app).patch(`${releases}/mp-original/archive`).send({ archived: true });
    expect(await list('archived')).toMatchObject({ total: 1, items: [{ id: 'mp-original', progress: { status: 'in-progress' } }] });
    await request(app).patch(`${releases}/mp-original/archive`).send({ archived: false });
    state.platforms = {};
    expect(await list('active')).toMatchObject({ total: 1 });
    expect(await list('unprepared')).toMatchObject({ total: 1 });
    expect(await list('completed')).toMatchObject({ total: 0 });
    state.corruptSettings = true;
    expect(await list('active')).toMatchObject({ total: 1 });
    expect(await list('unprepared')).toMatchObject({ total: 1 });
    expect(await list('completed')).toMatchObject({ total: 0 });
    expect((await request(app).get(releases + '?view=invalid')).status).toBe(400);
  });

  it('archives and restores an unprepared exact render without starting a release or creating a kit', async () => {
    state.platforms = { youtube: { enabled: true } };
    const endpoint = `${releases}/mp-original/archive`;
    const source = { timelineId: 'cut', filename: 'full.mp4' };
    const list = async view => (await request(app).get(`${releases}?view=${view}`)).body.items;
    expect(await list('unprepared')).toMatchObject([{ id: 'mp-original', started: false, progress: { status: 'not-started' } }]);
    expect(await list('active')).toEqual([]);
    expect((await request(app).patch(endpoint).send({ archived: true, source: { ...source, filename: 'wrong.mp4' } })).status).toBe(404);
    expect(state.records.size).toBe(0);
    expect((await request(app).patch(endpoint).send({ archived: true, source })).status).toBe(200);
    expect(state.records.get('mp-original')).toMatchObject({ unprepared: true, source, archivedAt: expect.any(String) });
    expect(state.records.get('mp-original')).not.toHaveProperty('publishKit');
    expect(await list('unprepared')).toEqual([]);
    expect(await list('active')).toEqual([]);
    expect(await list('archived')).toMatchObject([{ id: 'mp-original', started: false, progress: { status: 'not-started', included: ['youtube'] } }]);
    expect((await request(app).get(`${releases}/mp-original`)).body.publishKit.skippedTargets).toContain('suno');
    expect((await request(app).patch(endpoint).send({ archived: false, source })).status).toBe(200);
    expect(await list('archived')).toEqual([]);
    expect(await list('unprepared')).toMatchObject([{ id: 'mp-original', started: false }]);
    expect(state.records.get('mp-original')).not.toHaveProperty('publishKit');
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'First draft' } });
    expect(state.records.get('mp-original')).not.toHaveProperty('unprepared');
    expect(await list('unprepared')).toEqual([]);
    expect(await list('active')).toMatchObject([{ id: 'mp-original', started: true }]);
  });

  it('restores only the deliberately retained earlier render when the timeline gets a new master', async () => {
    state.timelines[0] = { ...cut, source: null };
    const endpoint = `${releases}/mp-original/archive`;
    const source = { timelineId: 'cut', filename: 'full.mp4' };
    await request(app).patch(endpoint).send({ archived: true, source });
    state.history.push(
      { ...master, id: 'middle', filename: 'middle.mp4', createdAt: '2026-01-02T00:00:00Z' },
      { ...master, id: 'latest', filename: 'latest.mp4', createdAt: '2026-01-03T00:00:00Z' },
    );
    await writeFile(join(PATHS.videos, 'middle.mp4'), 'middle');
    await writeFile(join(PATHS.videos, 'latest.mp4'), 'latest');
    const list = async view => (await request(app).get(`${releases}?view=${view}`)).body.items;
    expect(await list('unprepared')).toMatchObject([{ id: 'mp-latest', older: false }]);
    expect(await list('archived')).toMatchObject([{ id: 'mp-original', older: true, started: false, source }]);
    await request(app).patch(endpoint).send({ archived: false, source });
    expect(await list('unprepared')).toMatchObject([{ id: 'mp-latest', older: false }, { id: 'mp-original', older: true, started: false, source }]);
    expect(await list('active')).toEqual([]);
    expect(state.records.get('mp-original')).not.toHaveProperty('publishKit');
  });

  it('retains an unavailable unprepared marker with no false preview and rejects a replacement binding', async () => {
    const endpoint = `${releases}/mp-original/archive`;
    const source = { timelineId: 'cut', filename: 'full.mp4' };
    await rm(join(PATHS.videos, 'full.mp4'));
    expect((await request(app).patch(endpoint).send({ archived: true, source })).status).toBe(200);
    state.history[0].filename = 'replacement.mp4';
    await writeFile(join(PATHS.videos, 'replacement.mp4'), 'other cut');
    expect((await request(app).get(releases + '?view=archived')).body.items).toMatchObject([{ id: 'mp-original', started: false, unavailable: true, thumbnail: null, source }]);
    expect((await request(app).patch(endpoint).send({ archived: false, source: { ...source, filename: 'replacement.mp4' } })).status).toBe(404);
    expect((await request(app).patch(endpoint).send({ archived: false, source })).status).toBe(200);
    expect((await request(app).get(releases + '?view=unprepared')).body.items).toMatchObject([{ id: 'mp-original', started: false, unavailable: true, source }]);
    expect(state.records.get('mp-original')).not.toHaveProperty('publishKit');
  });

  it('serializes a first publish edit and archive without losing either', async () => {
    const source = { timelineId: 'cut', filename: 'full.mp4' };
    const [archive, edit] = await Promise.all([
      request(app).patch(`${releases}/mp-original/archive`).send({ archived: true, source }),
      request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Draft' } }),
    ]);
    expect(archive.status).toBe(200);
    expect(edit.status).toBe(200);
    expect(state.records.get('mp-original')).toMatchObject({ archivedAt: expect.any(String), publishKit: { copy: { x: { hook: 'Draft' } } } });
    expect(state.records.get('mp-original')).not.toHaveProperty('unprepared');
    expect((await request(app).get(releases + '?view=archived')).body.items).toMatchObject([{ id: 'mp-original', started: true }]);
  });

  it('archives and restores a workflow without changing its draft, receipt, media or timeline', async () => {
    state.timelines[0] = { ...cut, source: null };
    const endpoint = `${releases}/mp-original/archive`;
    expect((await request(app).patch(endpoint).send({ archived: true })).status).toBe(404);
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Draft' } });
    state.records.get('mp-original').publishKit.posts = { youtube: { url: 'https://example.org/video' } };
    const before = structuredClone(state.records.get('mp-original'));
    expect((await request(app).patch(endpoint).send({ archived: 'true' })).status).toBe(400);
    expect((await request(app).patch(endpoint).send({ archived: true })).body.archivedAt).toBeTruthy();
    expect((await request(app).get(releases)).body.items).toEqual([]);
    const archived = (await request(app).get(releases + '?archived=true')).body.items;
    expect(archived).toMatchObject([{ id: 'mp-original', progress: { posted: [{ target: 'youtube', url: 'https://example.org/video' }] } }]);
    expect(state.records.get('mp-original')).toMatchObject(before);
    expect((await request(app).get(`${releases}/mp-original`)).status).toBe(200);
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Updated draft' } });
    expect(state.records.get('mp-original').archivedAt).toBeTruthy();
    // Reused history id must never rebind to the replacement file or hide the saved workflow.
    state.history = [{ ...master, filename: 'replacement.mp4' }];
    expect((await request(app).get(releases + '?archived=true')).body.items).toMatchObject([{ id: 'mp-original', unavailable: true, source: before.source,
      progress: { posted: [{ target: 'youtube', url: 'https://example.org/video' }] } }]);
    expect((await request(app).get(`${releases}/mp-original`)).status).toBe(404);
    expect((await request(app).patch(endpoint).send({ archived: false })).body.archivedAt).toBeNull();
    expect((await request(app).get(releases)).body.items).toMatchObject([{ id: 'mp-original', unavailable: true, source: before.source,
      progress: { posted: [{ target: 'youtube', url: 'https://example.org/video' }] } }]);
    await request(app).patch(endpoint).send({ archived: true });
    state.history = [];
    expect((await request(app).get(releases + '?archived=true')).body.items).toMatchObject([{ id: 'mp-original', unavailable: true }]);
    expect((await request(app).patch(endpoint).send({ archived: false })).body.archivedAt).toBeNull();
    expect((await request(app).get(releases)).body.items).toMatchObject([{ id: 'mp-original', unavailable: true, progress: { posted: [{ target: 'youtube' }] } }]);
    expect(state.timelines).toEqual([{ ...cut, source: null }]);
  });

  it('lists the current Film once and labels a saved master on another timeline as earlier', async () => {
    const film = (id, contentHash) => ({ ...cut, id, source: { ...cut.source, contentHash } });
    state.timelines = [film('other', 'old'), film('cut', 'current')];
    state.history.push({ ...master, id: 'earlier', timelineProjectId: 'other' });
    const list = async () => (await request(app).get(releases)).body.items;
    expect((await list()).map(row => row.id)).toEqual(['mp-original']);
    state.records.set('mp-earlier', { name: 'Release', source: { kind: 'film', workId: 'film', timelineId: 'other', filename: master.filename, chapterId: null }, renderHistoryId: 'earlier' });
    expect(await list()).toMatchObject([{ id: 'mp-earlier', filmVersion: { state: 'earlier' }, started: true }]);
  });

  it('keeps a saved Film release listed and readable, but blocks publishing edits after its timeline is deleted', async () => {
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Posted draft' } });
    state.records.get('mp-original').publishKit.links = { youtube: 'https://example.com/watch' };
    state.timelines = [];

    expect((await request(app).get(releases)).body.items).toMatchObject([
      { id: 'mp-original', name: 'Full cut', older: true, started: true, source: { timelineId: 'cut', timelineMissing: true } },
    ]);
    const opened = await request(app).get(`${releases}/mp-original`);
    expect(opened.status).toBe(200);
    expect(opened.body).toMatchObject({ name: 'Full cut', source: { kind: 'film', workId: 'film', filename: 'full.mp4', timelineMissing: true },
      publishKit: { copy: { x: { hook: 'Posted draft' } }, links: { youtube: 'https://example.com/watch' } } });
    const edited = await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Edited after delete' } });
    expect(edited.status).toBe(409);
    expect(state.records.get('mp-original').source).not.toHaveProperty('timelineMissing');
    expect(state.records.get('mp-original').publishKit).toMatchObject({ copy: { x: { hook: 'Posted draft' } }, links: { youtube: 'https://example.com/watch' } });
  });

  it.each([{ filename: 'other.mp4' }, { timelineProjectId: 'another-cut' }])('refuses a saved release of a deleted timeline when history has %o', async patch => {
    state.timelines[0] = { ...cut, source: null };
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Kept' } });
    const stored = structuredClone(state.records.get('mp-original'));
    state.timelines = [];
    state.history = [{ ...master, ...patch }];
    await writeFile(join(PATHS.videos, 'other.mp4'), 'other cut');
    expect((await request(app).get(releases)).body.items).toMatchObject([{ id: 'mp-original', unavailable: true, source: stored.source }]);
    expect((await request(app).get(`${releases}/mp-original`)).status).toBe(404);
    expect((await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Overwritten' } })).status).toBe(404);
    expect(state.records.get('mp-original')).toEqual(stored);
  });

  it('keeps a saved release unavailable when its MP4 is gone', async () => {
    state.timelines[0] = { ...cut, source: null };
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Kept' } });
    state.timelines = [];
    await rm(join(PATHS.videos, 'full.mp4'));
    expect((await request(app).get(`${releases}/mp-original`)).status).toBe(404);
  });

  it('groups competing legacy Film records, preserving each and allowing one deliberate active choice', async () => {
    const original = (await request(app).get(`${releases}/mp-original`)).body;
    const first = { name: 'Earlier release', source: original.source, renderHistoryId: 'original', publishKit: { copy: { x: { hook: 'Earlier' } }, posts: { youtube: { url: 'https://example.com/earlier' } } } };
    state.records.set('mp-original', first);
    state.history.push({ ...master, id: 'later', filename: 'latest.mp4', createdAt: '2026-01-02T00:00:00Z' });
    await writeFile(join(PATHS.videos, 'latest.mp4'), 'current');
    const next = (await request(app).get(`${releases}/mp-later`)).body;
    state.records.set('mp-later', { name: 'Latest release', source: next.source, renderHistoryId: 'later', publishKit: { copy: { x: { hook: 'Later' } } } });
    expect((await request(app).get(releases)).body.items).toMatchObject([{ id: 'mp-later', filmVersion: { conflict: true } }]);
    expect((await request(app).patch('/api/music-video/mp-later/publish-kit/copy').set('x-portos-release-render', 'later').send({ x: { hook: 'Blocked' } })).status).toBe(409);
    expect((await request(app).post(`${releases}/mp-later/select-film-release`).send({})).status).toBe(200);
    expect((await request(app).get(releases)).body.items).toMatchObject([{ id: 'mp-later', filmVersion: { state: 'current', conflict: false }, historical: [{ id: 'mp-original' }] }]);
    expect((await request(app).get(`${releases}/mp-original`)).body.filmVersion).toMatchObject({ canPublish: false, canonicalId: 'mp-later' });
    expect(state.records.get('mp-original')).toEqual(first);
    expect((await request(app).patch('/api/music-video/mp-later/publish-kit/copy').set('x-portos-release-render', 'later').send({ x: { hook: 'Chosen' } })).status).toBe(200);
  });

  it('preserves an include-all selection after adopting a newer master even with both Substack destinations enabled', async () => {
    state.platforms = { substack: { enabled: true }, substackNotes: { enabled: true } };
    const initial = await request(app).patch(copy).set('x-portos-release-render', 'original').send({ skippedTargets: [] });
    expect(initial.status).toBe(200);
    expect(initial.body.project.publishKit.skippedTargets).toBeUndefined();
    state.revision = { ...state.revision, contentHash: 'new', id: 'new-draft' };
    state.timelines[0] = { ...cut, source: { ...cut.source, draftId: 'new-draft', contentHash: 'new' } };
    state.history.push({ ...master, id: 'later', filename: 'latest.mp4', createdAt: '2026-01-02T00:00:00Z' });
    await writeFile(join(PATHS.videos, 'latest.mp4'), 'current cut');
    const update = await request(app).post(`${releases}/mp-original/update-film-render`).send({ expectedRenderHistoryId: 'original', latestReleaseId: 'mp-later', expected: evidenceFor('later') });
    expect(update.status).toBe(200);
    expect((await request(app).get(`${releases}/mp-original`)).body.publishKit.skippedTargets).toEqual([]);
    expect((await request(app).get(releases)).body.items[0].progress.included).toEqual(['substack', 'substackNotes']);
  });

  it('updates a single canonical Film release only on explicit adoption, preserving all old prepared data and receipts', async () => {
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Original draft' } });
    const old = state.records.get('mp-original');
    old.publishKit.posts = { youtube: { url: 'https://example.com/old', postedAt: '2026-01-01T00:00:00Z' } };
    old.publishKit.exports = [{ filename: 'old-social.mp4' }];
    old.trackId = 'score';
    old.songTitle = 'Soundtrack';
    const snapshot = structuredClone(old);
    state.revision = { ...state.revision, contentHash: 'new', id: 'new-draft' };
    expect((await request(app).get(`${releases}/mp-original`)).body.filmVersion).toMatchObject({ state: 'unrendered', canPublish: false });
    expect((await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Blocked' } })).status).toBe(409);
    state.timelines[0] = { ...cut, source: { ...cut.source, draftId: 'new-draft', contentHash: 'new' } };
    state.history.push({ ...master, id: 'later', filename: 'latest.mp4', createdAt: '2026-01-02T00:00:00Z' });
    await writeFile(join(PATHS.videos, 'latest.mp4'), 'current cut');
    const list = await request(app).get(releases);
    expect(list.body.items).toMatchObject([{ id: 'mp-original', filmVersion: { state: 'earlier', latestReleaseId: 'mp-later' } }]);
    expect((await request(app).patch('/api/music-video/mp-later/publish-kit/copy').send({ x: { hook: 'Duplicate' } })).status).toBe(409);
    expect(state.records.get('mp-original')).toEqual(snapshot);
    const update = await request(app).post(`${releases}/mp-original/update-film-render`).send({ expectedRenderHistoryId: 'original', latestReleaseId: 'mp-later', expected: evidenceFor('later') });
    expect(update.status).toBe(200);
    expect(state.retire).toHaveBeenCalledWith('mp-original', 'later', 'original');
    const current = (await request(app).get(`${releases}/mp-original`)).body;
    expect(current).toMatchObject({ id: 'mp-original', renderHistoryId: 'later', source: { filename: 'latest.mp4' },
      filmVersion: { state: 'current', canPublish: true }, trackId: 'score', versionHistory: [snapshot] });
    expect(current.publishKit.posts).toBeUndefined();
    expect(current.publishKit.copy.x.hook).toBe('Original draft');
    expect(current.publishKit.postOptions.youtube.releaseRenderId).toBe('later');
    expect(current.publishKit.exports).toBeUndefined();
    expect(state.records.size).toBe(1);
    expect((await request(app).get(releases)).body.items).toMatchObject([{ id: 'mp-original', filmVersion: { state: 'current' } }]);
    expect((await request(app).put('/api/music-video/mp-original/publish/posts/youtube').set('x-portos-release-render', 'original').send({ url: 'https://example.com/wrong' })).status).toBe(409);
    expect((await request(app).put('/api/music-video/mp-original/publish/posts/youtube').send({ url: 'https://example.com/unbound' })).status).toBe(409);
    expect((await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Stale tab' } })).status).toBe(409);
    expect((await request(app).patch(copy).send({ x: { hook: 'Unbound tab' } })).status).toBe(409);
    expect((await request(app).put('/api/music-video/mp-original/festival-packet').set('x-portos-release-render', 'original').send({ version: 1, fields: {}, include: [] })).status).toBe(409);
    expect((await request(app).post('/api/music-video/mp-original/dcp/build').set('x-portos-release-render', 'original').send({ grade: 'rec709', renderHistoryId: 'original', sourceSha256: 'a'.repeat(64) })).status).toBe(409);
    expect((await request(app).post(`${releases}/mp-original/carry`).set('x-portos-release-render', 'original').send({})).status).toBe(409);
    expect((await request(app).patch(`${releases}/mp-original/song`).set('x-portos-release-render', 'original').send({ trackId: 'kept' })).status).toBe(409);

    expect((await request(app).patch(copy).set('x-portos-release-render', 'later').send({ x: { hook: 'Revised' } })).status).toBe(200);
    expect(state.records.get('mp-original').versionHistory).toEqual([snapshot]);
  });

  it('keeps the release of an unchanged film open when its MP4 has the rate of its first take, until the cut is edited (#28368)', async () => {
    // As a film from before cuts stored their rate reads now: at 24 fps, with an MP4 whose hash has no rate.
    const film = { ...cut, source: { ...cut.source, managed: true }, canvas: { width: 1280, height: 720 }, fps: 24 };
    state.timelines = [film];
    state.history = [{ ...master, fps: 30, numFrames: 3000, timelineCutHash: timelineCutHash({ ...film, fps: undefined }) }];
    const save = (title) => request(app).patch(copy).set('x-portos-release-render', 'original').send({ youtube: { title } });
    expect((await request(app).get(`${releases}/mp-original`)).body.filmVersion).toMatchObject({ state: 'current', canPublish: true });
    expect((await save('Saved title')).status).toBe(200);

    state.timelines = [{ ...film, audio: { ...film.audio, clipVolume: 0.5 } }];
    expect((await request(app).get(`${releases}/mp-original`)).body.filmVersion).toMatchObject({ state: 'unrendered', canPublish: false });
    expect((await save('Later title')).body.code).toBe('FILM_RELEASE_NOT_CURRENT');
  });

  it('asks for no new render once a finishing change is taken back, and for one while it stands (#28730)', async () => {
    const { nativeFilmContentHash } = await import('../lib/film/filmNativeRenderProof.js');
    const { filmFinishingFingerprint } = await import('../lib/film/filmCutStatus.js');
    const finishing = { revision: 'f1', frame: { aspect: '16:9', height: 720 }, shots: { a: { mirror: true } } };
    const wide = { ...cut, source: { ...cut.source, finishingRevision: 'f1', finishingFingerprint: filmFinishingFingerprint(finishing) },
      canvas: { width: 1280, height: 720 }, segments: [{ type: 'clip', clipId: 'shot', inSec: 0, outSec: 10 }] };
    const tall = { ...wide, id: 'portrait-cut', source: { ...wide.source, independent: true, nativeReleaseId: 'mp-original', nativeContentHash: nativeFilmContentHash(wide) }, canvas: { width: 1080, height: 1920 } };
    state.timelines = [wide, tall];
    state.history = [{ ...master, numFrames: 240, timelineCutHash: timelineCutHash(wide) },
      { ...master, id: 'portrait', timelineProjectId: tall.id, filename: 'portrait.mp4', numFrames: 240, width: 1080, height: 1920, timelineCutHash: timelineCutHash(tall) }];
    await writeFile(join(PATHS.videos, 'portrait.mp4'), 'synthetic portrait export');
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ youtube: { title: 'Film' } });
    const save = change => { state.revision = { ...state.revision, finishing: { ...finishing, ...change } }; };
    const version = async () => (await request(app).get(`${releases}/mp-original`)).body.filmVersion;
    save({ revision: 'f1' });
    const before = await version();
    expect(before).toMatchObject({ state: 'current', canPublish: true });

    save({ revision: 'f2', shots: {} });
    expect(await version()).toMatchObject({ state: 'unrendered', canPublish: false });
    save({ revision: 'f3' });
    // The same key too: a designed portrait is stored with it.
    expect(await version()).toMatchObject({ state: 'current', canPublish: true, revisionKey: before.revisionKey });
    const natives = await request(app).get(`${releases}/mp-original/native-renders`);
    expect(natives.body.map(render => render.renderHistoryId)).toEqual(['portrait']);
    expect((await request(app).post(`${releases}/mp-original/native-renders`).set('x-portos-release-render', 'original')
      .send({ renderHistoryId: 'portrait', expected: evidenceFor('portrait') })).status).toBe(200);
  });

  it('resolves the latest Film export to its canonical release and keeps copy/settings on deliberate same-format adoption', async () => {
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({
      youtube: { title: 'Saved title', description: 'Saved description' }, skippedTargets: ['tiktok'], notes: 'Review the ending',
      links: { youtube: 'https://example.org/prior', song: 'https://example.org/song' },
      postOptions: { youtube: { releaseRenderId: 'original', youtubeAiDisclosure: 'yes' }, x: { xScheduleAt: '2027-01-01T00:00:00Z', xFollowup: true, xFollowupText: 'Earlier follow-up', singlePost: true, cutId: 'old-cut' } },
    });
    const old = state.records.get('mp-original');
    old.name = 'Saved release title';
    old.publishKit.posts = { youtube: { url: 'https://example.org/prior', postedAt: '2026-01-01T00:00:00Z' } };
    const snapshot = structuredClone(old);
    state.revision = { ...state.revision, contentHash: 'new', id: 'new-draft', finishing: { frame: { aspect: '4:3', height: 720 } } };
    state.timelines[0] = { ...cut, canvas: { width: 960, height: 720 }, source: { ...cut.source, draftId: 'new-draft', contentHash: 'new' } };
    state.history.push({ ...master, id: 'latest-four-three', filename: 'latest.mp4', thumbnail: 'latest.png', width: 960, height: 720,
      timelineCutHash: timelineCutHash(state.timelines[0]), createdAt: '2026-01-02T00:00:00Z' });
    await writeFile(join(PATHS.videos, 'latest.mp4'), 'new Film export');
    const alias = await request(app).get(`${releases}/mp-latest-four-three`);
    expect(alias.body.filmVersion).toMatchObject({ canonicalId: 'mp-original', canPublish: false, state: 'current' });
    const listed = await request(app).get(releases);
    expect(listed.body.items).toHaveLength(1);
    expect(listed.body.items[0]).toMatchObject({ id: 'mp-original', name: 'Saved release title', source: { filename: 'full.mp4' },
      filmVersion: { state: 'earlier', canPublish: false }, latestPreview: { releaseId: 'mp-latest-four-three', thumbnail: 'latest.png', renderMedia: { width: 960, height: 720 } } });
    // Candidate verification reads a fresher history item than the list snapshot.
    // Never combine its identity/date with dimensions or a thumbnail from the stale snapshot.
    for (const change of [{ createdAt: '2026-01-02T00:01:00Z' }, { width: 1280 }]) {
      state.currentHistory = [master, { ...state.history[1], ...change }];
      const stalePreview = (await request(app).get(releases)).body.items[0];
      expect(stalePreview.filmVersion.currentRenders[0]).toMatchObject({ renderHistoryId: 'latest-four-three' });
      expect(stalePreview.latestPreview).toBeUndefined();
    }
    state.currentHistory = null;
    expect(state.records.get('mp-original')).toEqual(snapshot);
    const { holdFilmReleaseRequest } = await import('../services/mediaPublish/filmCanonical.js');
    const finishRequest = holdFilmReleaseRequest('mp-original');
    try {
      expect((await request(app).post(`${releases}/mp-original/update-film-render`).send({
        expectedRenderHistoryId: 'original', latestReleaseId: 'mp-latest-four-three', expected: evidenceFor('latest-four-three'),
      })).status).toBe(409);
      expect(state.records.get('mp-original')).toEqual(snapshot);
    } finally { finishRequest(); }
    const adopted = await request(app).post(`${releases}/mp-original/update-film-render`).send({
      expectedRenderHistoryId: 'original', latestReleaseId: 'mp-latest-four-three', expected: evidenceFor('latest-four-three'),
    });
    expect(adopted.status).toBe(200);
    const refreshed = (await request(app).get(`${releases}/mp-original`)).body;
    expect(refreshed).toMatchObject({ id: 'mp-original', name: 'Saved release title', source: { filename: 'latest.mp4' }, filmVersion: { canPublish: true }, versionHistory: [snapshot] });
    expect(refreshed.publishKit).toMatchObject({ copy: { youtube: { title: 'Saved title', description: 'Saved description' } }, skippedTargets: ['tiktok'],
      links: { song: 'https://example.org/song' }, notes: 'Review the ending', postOptions: { youtube: { releaseRenderId: 'latest-four-three', youtubeAiDisclosure: 'yes' }, x: { singlePost: true } } });
    expect(refreshed.publishKit.links.youtube).toBeUndefined();
    expect(refreshed.publishKit.postOptions.x.xScheduleAt).toBeUndefined();
    expect(refreshed.publishKit.postOptions.x.xFollowup).toBeUndefined();
    expect(refreshed.publishKit.postOptions.x.xFollowupText).toBeUndefined();
    expect(refreshed.versionHistory[0].publishKit.postOptions.x).toMatchObject({ xFollowup: true, xFollowupText: 'Earlier follow-up' });
    expect(refreshed.publishKit.postOptions.x.cutId).toBeUndefined();
    expect(refreshed.publishKit.posts).toBeUndefined();
    // Blank titles remain linked to the canonical name after adopting the new
    // render; the custom YouTube title and the earlier receipt remain intact.
    const stacker = buildPublishPayload('stackerNews', { ...refreshed, publishKit: { ...refreshed.publishKit, links: { youtube: 'https://example.org/latest' } } });
    expect(stacker.title).toBe('Saved release title');
    expect(buildPublishPayload('youtube', refreshed, { releaseRenderId: 'latest-four-three' }).title).toBe('Saved title');
    expect(refreshed.publishKit.copy.stackerNews).toBeUndefined();
    expect(state.records.size).toBe(1);
    expect((await request(app).get(releases)).body.items).toHaveLength(1);
    // Retired output aliases resolve to the stable owner, never to a writable old row.
    state.records.get('mp-original').versionHistory.push({ renderHistoryId: 'retired-alias', source: snapshot.source });
    expect((await request(app).get(`${releases}/mp-retired-alias`)).body).toEqual({ redirectReleaseId: 'mp-original' });
    expect((await request(app).patch('/api/music-video/mp-retired-alias/publish-kit/copy').set('x-portos-release-render', 'retired-alias').send({ x: { hook: 'Wrong' } })).status).toBe(404);
  });

  it.each([
    ['prepared include-all', { publishKit: { copy: { substackNotes: { caption: 'Intentional separate Note' } } } }, []],
    ['prepared explicit skips', { publishKit: { skippedTargets: ['substack'] } }, ['substack']],
    ['unprepared marker', { unprepared: true }, ['suno', 'sunoHook', 'distrokid', 'substackNotes']],
  ])('honors the retained %s destination choice when adopting', async (_case, newer, expectedSkips) => {
    state.platforms = { substack: { enabled: true }, substackNotes: { enabled: true } };
    const initial = await request(app).patch(copy).set('x-portos-release-render', 'original').send({ substack: { title: 'Old newsletter' } });
    expect(initial.body.project.publishKit.skippedTargets).toContain('substackNotes');
    const old = structuredClone(state.records.get('mp-original'));
    state.history.push({ ...master, id: 'later', filename: 'latest.mp4', createdAt: '2026-01-02T00:00:00Z' });
    await writeFile(join(PATHS.videos, 'latest.mp4'), 'current cut');
    const next = (await request(app).get(`${releases}/mp-later`)).body;
    const retained = { name: 'Latest', source: next.source, renderHistoryId: 'later', ...newer };
    state.records.set('mp-later', retained);
    const adoption = await request(app).post(`${releases}/mp-original/update-film-render`).send({ expectedRenderHistoryId: 'original', latestReleaseId: 'mp-later', expected: evidenceFor('later') });
    expect(adoption.status).toBe(200);
    expect(state.records.get('mp-original').publishKit.skippedTargets).toEqual(expectedSkips);
    expect(state.records.get('mp-original').versionHistory).toEqual([old]);
    expect(state.records.get('mp-later')).toEqual(retained);
  });

  it('adopts a legacy current release into the chosen stable owner without losing either saved record', async () => {
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Original draft' } });
    const old = structuredClone(state.records.get('mp-original'));
    state.history.push({ ...master, id: 'later', filename: 'latest.mp4', createdAt: '2026-01-02T00:00:00Z' });
    await writeFile(join(PATHS.videos, 'latest.mp4'), 'current cut');
    const next = (await request(app).get(`${releases}/mp-later`)).body;
    const retained = { name: 'Latest', source: next.source, renderHistoryId: 'later', publishKit: { posts: { youtube: { postedAt: '2026-01-02', url: 'https://example.org/latest' } }, copy: { x: { hook: 'Latest copy' } } } };
    state.records.set('mp-later', retained);
    expect((await request(app).post(`${releases}/mp-original/update-film-render`).send({ expectedRenderHistoryId: 'original', latestReleaseId: 'mp-later', expected: evidenceFor('later') })).status).toBe(200);
    expect(state.records.get('mp-original')).toMatchObject({ renderHistoryId: 'later', inheritedReceiptFrom: 'mp-later', publishKit: retained.publishKit, versionHistory: [old] });
    expect(state.records.get('mp-later')).toEqual(retained);
    expect((await request(app).get(`${releases}/mp-later`)).body.filmVersion).toMatchObject({ canPublish: false, canonicalId: 'mp-original' });
  });

  it('releases the release writer before native draft creation waits on the project writer', async () => {
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ shorts: { title: 'Portrait' } });
    const entered = Promise.withResolvers();
    const projectWriter = Promise.withResolvers();
    state.createNativeCut.mockClear().mockImplementation(async (_workId, _input, options) => {
      entered.resolve();
      await projectWriter.promise;
      const draft = { ...cut, id: 'native-draft', source: { ...cut.source, independent: true, nativeReleaseId: options.nativeReleaseId }, canvas: options.canvas };
      state.timelines.push(draft);
      return draft;
    });
    const open = () => request(app).post(`${releases}/mp-original/native-edit`).set('x-portos-release-render', 'original')
      .send({ orientation: 'vertical' }).then(result => result);
    const first = open();
    await entered.promise;
    const second = open();
    const { withReleaseWrite } = await import('../services/mediaPublish/releaseWrite.js');
    const { hasActiveFilmReleaseRequest } = await import('../services/mediaPublish/filmCanonical.js');
    // Simulate cleanup already holding the project writer and requesting this
    // release. It must be able to inspect the reservation and leave bytes alone.
    const checked = vi.fn();
    const retirement = withReleaseWrite('mp-original', async () => {
      expect(hasActiveFilmReleaseRequest('mp-original')).toBe(true);
      expect(state.records.get('mp-original').renderHistoryId).toBe('original');
      checked();
    });
    try {
      await vi.waitFor(() => expect(checked).toHaveBeenCalledTimes(1), { timeout: 1000 });
      await retirement;
    } finally { projectWriter.resolve(); }
    expect((await first).body.draft).toMatchObject({ timelineId: 'native-draft', orientation: 'vertical' });
    expect((await second).body.draft).toMatchObject({ timelineId: 'native-draft', orientation: 'vertical' });
    expect(state.createNativeCut).toHaveBeenCalledTimes(1);
    expect(hasActiveFilmReleaseRequest('mp-original')).toBe(false);
    expect(await readFile(join(PATHS.videos, 'full.mp4'), 'utf8')).toBe('full cut');
  });

  it('retires only the exact previous native slot after the new binding commits', async () => {
    state.retire.mockClear();
    const { nativeFilmContentHash } = await import('../lib/film/filmNativeRenderProof.js');
    const wide = { ...cut, canvas: { width: 1280, height: 720 }, segments: [{ type: 'clip', clipId: 'shot', inSec: 0, outSec: 10 }] };
    state.timelines = [wide];
    state.history = [{ ...master, numFrames: 240, timelineCutHash: timelineCutHash(wide) }];
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ shorts: { title: 'Portrait' } });
    const tall = { ...wide, id: 'portrait-cut', source: { ...wide.source, independent: true, nativeReleaseId: 'mp-original', nativeContentHash: nativeFilmContentHash(wide) }, canvas: { width: 1080, height: 1920 } };
    state.timelines.push(tall);
    const first = { ...master, id: 'portrait-first', timelineProjectId: tall.id, filename: 'portrait-first.mp4', createdAt: '2026-01-02T00:00:00Z', numFrames: 240, width: 1080, height: 1920, timelineCutHash: timelineCutHash(tall) };
    const later = { ...first, id: 'portrait-later', filename: 'portrait-later.mp4', createdAt: '2026-01-03T00:00:00Z' };
    const attach = entry => request(app).post(`${releases}/mp-original/native-renders`).set('x-portos-release-render', 'original').send({ renderHistoryId: entry.id, expected: evidenceFor(entry.id) });
    state.history.push(first);
    await writeFile(join(PATHS.videos, first.filename), 'first portrait');
    expect((await attach(first)).status).toBe(200);
    expect(state.retire).toHaveBeenLastCalledWith('mp-original', first.id, undefined);
    expect((await attach(first)).status).toBe(200);
    expect(state.retire).toHaveBeenCalledTimes(1);
    state.history.push(later);
    await writeFile(join(PATHS.videos, later.filename), 'later portrait');
    expect((await attach(later)).status).toBe(200);
    expect(state.records.get('mp-original').nativeRenders).toMatchObject([{ renderHistoryId: later.id }]);
    expect(state.retire).toHaveBeenLastCalledWith('mp-original', later.id, first.id);
    expect(state.retire).toHaveBeenCalledTimes(2);
  });

  it('publishes only current native format selections, retains prior receipts, and can adopt a current portrait before landscape is rerendered', async () => {
    const { nativeFilmContentHash } = await import('../lib/film/filmNativeRenderProof.js');
    const wide = { ...cut, canvas: { width: 1280, height: 720 }, segments: [{ type: 'clip', clipId: 'shot', inSec: 0, outSec: 10 }] };
    state.timelines = [wide];
    state.history = [{ ...master, numFrames: 240, timelineCutHash: timelineCutHash(wide) }];
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ youtube: { title: 'Film' }, shorts: { title: 'Portrait' } });
    const tall = { ...wide, id: 'portrait-cut', source: { ...wide.source, independent: true, nativeReleaseId: 'mp-original', nativeContentHash: nativeFilmContentHash(wide) }, canvas: { width: 1080, height: 1920 } };
    state.timelines.push(tall);
    const tallEntry = { ...master, id: 'portrait', timelineProjectId: tall.id, filename: 'portrait.mp4', numFrames: 240, width: 1080, height: 1920, timelineCutHash: timelineCutHash(tall) };
    state.history.push(tallEntry);
    await writeFile(join(PATHS.videos, 'portrait.mp4'), 'synthetic portrait export');
    const expected = { timelineId: tallEntry.timelineProjectId, filename: tallEntry.filename, renderedAt: tallEntry.createdAt, timelineCutHash: tallEntry.timelineCutHash, width: tallEntry.width, height: tallEntry.height };
    expect((await request(app).post(`${releases}/mp-original/native-renders`).set('x-portos-release-render', 'original').send({ renderHistoryId: 'portrait', expected: { ...expected, filename: 'other.mp4' } })).status).toBe(422);
    const native = await request(app).post(`${releases}/mp-original/native-renders`).set('x-portos-release-render', 'original').send({ renderHistoryId: 'portrait', expected });
    expect(native.status).toBe(200);
    expect(native.body.nativeRenders).toMatchObject([{ renderHistoryId: 'portrait', width: 1080, height: 1920 }]);
    expect(buildPublishPayload('youtube', native.body, { releaseRenderId: 'original' }).video.name).toBe('full.mp4');
    expect(buildPublishPayload('shorts', native.body, { releaseRenderId: 'portrait' }).video.name).toBe('portrait.mp4');
    const { resolvePublishFiles } = await import('../services/musicVideo/publish/files.js');
    const handoff = resolvePublishFiles(buildPublishPayload('shorts', native.body, { releaseRenderId: 'portrait' }));
    expect(handoff.video.path).toBe(join(PATHS.videos, 'portrait.mp4'));
    expect(await readFile(handoff.video.path, 'utf8')).toBe('synthetic portrait export');
    const landscape = resolvePublishFiles(buildPublishPayload('youtube', native.body, { releaseRenderId: 'original' }));
    expect(landscape.video.path).toBe(join(PATHS.videos, 'full.mp4'));
    const { preparePublishDraft, discardPublishDraft } = await import('../services/musicVideo/publish/index.js');
    const page = { isClosed: () => false, bringToFront: async () => {}, screenshot: async () => Buffer.from('fixture'), once: () => {}, close: async () => {} };
    const connect = vi.fn(async () => ({ browser: { close: async () => {} }, context: {
      newPage: async () => page, newCDPSession: async () => ({ send: async () => ({ targetInfo: { targetId: 'synthetic-page' } }), detach: async () => {} }),
    } }));
    const prepare = vi.fn(async () => ({}));
    const deps = { connect, adapters: { shorts: { label: 'Shorts', prepare }, youtube: { label: 'YouTube', prepare } }, platforms: { shorts: { enabled: true }, youtube: { enabled: true } } };
    for (const [target, id, filename] of [['shorts', 'portrait', 'portrait.mp4'], ['youtube', 'original', 'full.mp4']]) {
      const draft = await preparePublishDraft('mp-original', target, { releaseRenderId: id }, deps);
      expect(prepare).toHaveBeenLastCalledWith(page, expect.objectContaining({ video: expect.objectContaining({ path: join(PATHS.videos, filename) }) }));
      await discardPublishDraft('mp-original', draft.draftId, deps);
    }


    expect(() => buildPublishPayload('youtube', native.body, { releaseRenderId: 'portrait' })).toThrow(/current native Film render/);
    expect(() => buildPublishPayload('shorts', native.body, { releaseRenderId: 'original' })).toThrow(/current native Film render/);
    // A manual link for another selected format cannot inherit a filled tab's
    // source by accident. X accepts both orientations, unlike Shorts/YouTube.
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Example' } });
    const xDraft = await preparePublishDraft('mp-original', 'x', { releaseRenderId: 'original', singlePost: true }, { ...deps, adapters: { x: { label: 'X', prepare } }, platforms: { x: { enabled: true } } });
    expect((await request(app).put('/api/music-video/mp-original/publish/posts/x').set('x-portos-release-render', 'original').send({ url: 'https://example.org/wrong-format', releaseRenderId: 'portrait' })).status).toBe(409);
    expect(state.records.get('mp-original').publishKit.posts?.x).toBeUndefined();
    await discardPublishDraft('mp-original', xDraft.draftId, deps);
    const { nativeRenderCurrent } = await import('../lib/musicVideo/releaseVariants.js');
    expect(nativeRenderCurrent({ ...native.body, nativeRenders: [] }, native.body.nativeRenders[0])).toBe(false);

    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ postOptions: { shorts: { releaseRenderId: 'portrait' } } });
    const receipt = await request(app).put('/api/music-video/mp-original/publish/posts/shorts').set('x-portos-release-render', 'original').send({ url: 'https://example.org/old', releaseRenderId: 'portrait' });
    expect(receipt.body.post.preparedRender.renderHistoryId).toBe('portrait');
    const manual = body => request(app).put('/api/music-video/mp-original/publish/posts/x').set('x-portos-release-render', 'original').send(body);
    const firstMark = await manual({ posted: true, releaseRenderId: 'original', reception: 'good', notes: 'Earlier rating' });
    expect(firstMark.body.post.preparedRender.renderHistoryId).toBe('original');
    const secondMark = await manual({ posted: true, releaseRenderId: 'portrait' });
    expect(secondMark.body.post.preparedRender.renderHistoryId).toBe('portrait');
    expect(secondMark.body.project.publishKit.postHistory).toMatchObject([{ target: 'x', receipt: { reception: 'good', notes: 'Earlier rating', preparedRender: { renderHistoryId: 'original' } } }]);
    expect(secondMark.body.post.reception).toBeUndefined();
    await manual({ url: 'https://example.org/portrait', releaseRenderId: 'portrait' });
    expect((await manual({ url: 'https://example.org/portrait', releaseRenderId: 'original' })).status).toBe(409);

    state.revision = { ...state.revision, id: 'new', soundtrack: { revision: 'new-score' } };
    for (const target of ['youtube', 'shorts']) {
      expect((await request(app).post(`/api/music-video/mp-original/publish/${target}/preview`).set('x-portos-release-render', 'original').send({})).status).toBe(409);
    }
    const tall2 = { ...tall, id: 'portrait-new', source: { ...tall.source, draftId: 'new', soundtrackRevision: 'new-score' } };
    state.timelines.push(tall2);
    state.history.push({ ...tallEntry, id: 'portrait-new', timelineProjectId: tall2.id, filename: 'portrait-new.mp4', timelineCutHash: timelineCutHash(tall2), createdAt: '2026-01-03T00:00:00Z' });
    await writeFile(join(PATHS.videos, 'portrait-new.mp4'), 'synthetic portrait revision');
    expect((await request(app).post(`${releases}/mp-original/update-film-render`).send({ expectedRenderHistoryId: 'original', latestReleaseId: 'mp-portrait-new', expected: evidenceFor('portrait-new') })).status).toBe(200);
    const detail = (await request(app).get(`${releases}/mp-original`)).body;
    expect(detail.filmVersion.canPublish).toBe(true);
    expect(detail.nativeRenders).toEqual([]);
    expect(detail.publishKit.postOptions.shorts.releaseRenderId).toBe('portrait');
    expect(detail.publishKit.postOptions.youtube.releaseRenderId).toBe('original');

    expect(detail.versionHistory[0].publishKit.posts.shorts.url).toBe('https://example.org/old');
    await request(app).patch(copy).set('x-portos-release-render', 'portrait-new').send({ youtube: { title: 'Film' }, shorts: { title: 'New' } });
    const fresh = (await request(app).get(`${releases}/mp-original`)).body;
    const stalePreview = await request(app).post('/api/music-video/mp-original/publish/shorts/preview').set('x-portos-release-render', 'portrait-new').send({});
    expect(stalePreview.body.ready).toBe(false);
    const chosenPreview = await request(app).post('/api/music-video/mp-original/publish/shorts/preview').set('x-portos-release-render', 'portrait-new').send({ releaseRenderId: 'portrait-new' });
    expect(chosenPreview.body.ready).toBe(true);

    expect(buildPublishPayload('shorts', fresh).video.name).toBe('portrait-new.mp4');
    expect(() => buildPublishPayload('youtube', fresh)).toThrow(/current native Film render/);
    expect((await request(app).get(releases)).body.items).toHaveLength(1);
  });

  it('offers nothing to a source with no earlier release that has text', async () => {
    state.timelines = [{ ...cut, source: null }, { ...cut, id: 'other', source: null }];
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ skippedTargets: ['x'] });
    state.history.push({ ...master, id: 'later', filename: 'next.mp4', createdAt: '2026-01-02T00:00:00Z' },
      { ...master, id: 'elsewhere', timelineProjectId: 'other', filename: 'other.mp4' });
    await writeFile(join(PATHS.videos, 'next.mp4'), 'new cut');
    await writeFile(join(PATHS.videos, 'other.mp4'), 'other cut');
    // The same timeline's release holds only destinations, which is not text to carry.
    expect((await request(app).get(`${releases}/mp-later`)).body.earlierRelease).toBeNull();
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ x: { hook: 'Written' } });
    expect((await request(app).get(`${releases}/mp-later`)).body.earlierRelease).toMatchObject({ id: 'mp-original' });
    expect((await request(app).get(`${releases}/mp-elsewhere`)).body.earlierRelease).toBeNull();
  });

  it('rejects forged render pointers, unrelated history and missing files', async () => {
    expect((await request(app).patch(copy).set('x-portos-release-render', 'original').send({ renderHistoryId: 'other' })).status).toBe(400);
    expect((await request(app).get(`${releases}/mv-original`)).status).toBe(404);
    state.history = [{ ...master, timelineProjectId: 'unknown' }];
    expect((await request(app).get(`${releases}/mp-original`)).status).toBe(404);
    expect((await request(app).get(releases)).body.items).toEqual([]);
    for (const patch of [{ timelineProjectId: null }, { timelineProjectId: 'unknown' }, { filename: 'missing.mp4' }]) {
      state.history = [{ ...master, ...patch }];
      expect((await request(app).patch(copy).set('x-portos-release-render', 'original').send({ notes: 'should not save' })).status).toBe(404);
    }
    expect(state.records.size).toBe(0);
  });

  it('can attach or remove a separate library song without replacing the video', async () => {
    const path = `${releases}/mp-original/song`;
    expect((await request(app).patch(path).set('x-portos-release-render', 'original').send({ trackId: 'missing' })).status).toBe(422);
    const selected = await request(app).patch(path).set('x-portos-release-render', 'original').send({ trackId: 'score' });
    expect(selected.body).toMatchObject({ trackId: 'score', songTitle: 'Soundtrack', name: 'Full cut', renderHistoryId: 'original' });
    expect((await request(app).patch(path).set('x-portos-release-render', 'original').send({ trackId: null })).body.trackId).toBeNull();
  });

  it('moves a release to the kept track of a merge, with its title', async () => {
    state.pg = true;
    await request(app).patch(`${releases}/mp-original/song`).set('x-portos-release-render', 'original').send({ trackId: 'score' });
    const { listReleasesWithSong, repointReleaseSong } = await import('../services/mediaPublish/releases.js');
    expect(await listReleasesWithSong('score')).toEqual([{ id: 'mp-original', name: 'Full cut' }]);

    await repointReleaseSong('score', { id: 'kept', title: 'Kept Song' });

    expect((await request(app).get(`${releases}/mp-original`)).body).toMatchObject({ trackId: 'kept', songTitle: 'Kept Song' });
    expect(await listReleasesWithSong('score')).toEqual([]);
  });

  it('clears a Paint reservation with no job on read, but leaves a fresh or live one alone', async () => {
    const { __setYoutubeThumbnailDepsForTests } = await import('../services/musicVideo/youtubeThumbnail.js');
    const { __setCoverArtDepsForTests } = await import('../services/musicVideo/coverArt.js');
    const stamp = (pending) => { state.records.get('mp-original').publishKit.youtubeThumbnail = { pending, lastError: null }; };
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ youtube: { title: 'Film title' } });
    const stale = { requestId: 'req-dead', jobId: null, mode: 'codex', requestedAt: new Date(Date.now() - 3 * 60 * 1000).toISOString() };
    __setYoutubeThumbnailDepsForTests({ jobStatus: async () => null });
    try {
      stamp(stale);
      const healed = await request(app).get(`${releases}/mp-original`);
      expect(healed.status).toBe(200);
      expect(healed.body.publishKit.youtubeThumbnail).toMatchObject({ pending: null, lastError: 'The render job no longer exists' });
      expect(state.records.get('mp-original').publishKit.youtubeThumbnail.pending).toBeNull();

      const fresh = { requestId: 'req-fresh', jobId: null, mode: 'codex', requestedAt: new Date().toISOString() };
      stamp(fresh);
      expect((await request(app).get(`${releases}/mp-original`)).body.publishKit.youtubeThumbnail.pending).toMatchObject({ requestId: 'req-fresh' });
      stamp({ ...stale, jobId: 'job-live' });
      __setYoutubeThumbnailDepsForTests({ jobStatus: async () => 'running' });
      expect((await request(app).get(`${releases}/mp-original`)).body.publishKit.youtubeThumbnail.pending).toMatchObject({ jobId: 'job-live' });
    } finally {
      __setYoutubeThumbnailDepsForTests({});
    }

    __setCoverArtDepsForTests({ jobStatus: async () => null });
    try {
      state.records.get('mp-original').publishKit.coverArt = { pending: { requestId: 'cover-dead', jobId: null, requestedAt: stale.requestedAt }, lastError: null };
      const cover = await request(app).get(`${releases}/mp-original`);
      expect(cover.body.publishKit.coverArt).toMatchObject({ pending: null, lastError: 'The render job no longer exists' });
    } finally {
      __setCoverArtDepsForTests({});
    }
  });

  it('reads a release without a reservation without writing it', async () => {
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ youtube: { title: 'Film title' } });
    const before = JSON.stringify(state.records.get('mp-original'));
    const res = await request(app).get(`${releases}/mp-original`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(state.records.get('mp-original'))).toBe(before);
  });

  it('batches work active-draft lookups and reuses request snapshots across multiple films', async () => {
    const filmIds = ['film-1', 'film-2', 'film-3', 'film-4'];
    state.revisionsByWorkId = new Map(filmIds.map(id => [id, { id: `draft-${id}`, contentHash: `hash-${id}`, finishing: { frame: { aspect: '16:9', height: 720 } } }]));
    state.timelines = [];
    state.history = [];
    for (let i = 0; i < filmIds.length; i++) {
      const workId = filmIds[i];
      const timelineId = `tl-${workId}`;
      const timeline = {
        ...cut, id: timelineId, name: `Film ${i + 1}`,
        source: { kind: 'film', workId, draftId: `draft-${workId}`, contentHash: `hash-${workId}`, soundtrackRevision: null, finishingRevision: null, chapterId: null },
      };
      const filename = `${workId}.mp4`;
      await writeFile(join(PATHS.videos, filename), `video-${workId}`);
      state.timelines.push(timeline);
      state.history.push({
        ...master, id: `render-${workId}`, timelineProjectId: timelineId, filename,
        createdAt: `2026-01-0${i + 1}T00:00:00Z`, timelineCutHash: timelineCutHash(timeline),
      });
    }
    state.listProjects.mockClear();
    state.readHistorySnapshot.mockClear();
    state.readHistoryById.mockClear();
    state.getWork.mockClear();
    state.getActiveDraftsByWorkIds.mockClear();

    const res = await request(app).get(releases);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(filmIds.length);
    expect(res.body.items.map(item => item.id)).toEqual(['mp-render-film-4', 'mp-render-film-3', 'mp-render-film-2', 'mp-render-film-1']);
    expect(res.body.items.every(item => item.filmVersion?.state === 'current')).toBe(true);
    expect(state.listProjects).toHaveBeenCalledTimes(1);
    expect(state.getActiveDraftsByWorkIds).toHaveBeenCalledTimes(1);
    expect(new Set(state.getActiveDraftsByWorkIds.mock.calls[0][0])).toEqual(new Set(filmIds));
    expect(state.getWork).not.toHaveBeenCalled();
    expect(state.readHistorySnapshot).toHaveBeenCalledTimes(1);
    expect(state.readHistoryById).toHaveBeenCalledTimes(1);
  });

  it('skips unrelated independent and unrendered film timelines when batching active-draft lookups', async () => {
    const validWorkId = 'wr-work-11111111-1111-1111-1111-111111111111';
    state.validateWorkId = true;
    state.revisionsByWorkId = new Map([
      [validWorkId, { id: 'wr-draft-11111111-1111-1111-1111-111111111111', contentHash: 'current', finishing: { frame: { aspect: '16:9', height: 720 } } }],
    ]);
    const validTimeline = {
      ...cut,
      id: 'valid-cut',
      name: 'Valid Film',
      source: { kind: 'film', workId: validWorkId, draftId: 'wr-draft-11111111-1111-1111-1111-111111111111', contentHash: 'current', soundtrackRevision: null, finishingRevision: null, chapterId: null },
    };
    const independentUnrendered = {
      ...cut,
      id: 'legacy-independent',
      name: 'Legacy Independent',
      source: { kind: 'film', workId: 'legacy-work', independent: true, contentHash: 'old', chapterId: null },
    };
    const unhashedUnrendered = {
      ...cut,
      id: 'legacy-no-hash',
      name: 'Legacy No Hash',
      source: { kind: 'film', workId: 'legacy-no-hash-work', chapterId: null },
    };
    state.timelines = [validTimeline, independentUnrendered, unhashedUnrendered];
    state.history = [{
      ...master,
      id: 'valid-render',
      timelineProjectId: validTimeline.id,
      filename: 'full.mp4',
      timelineCutHash: timelineCutHash(validTimeline),
    }];
    state.getWork.mockClear();
    state.getActiveDraftsByWorkIds.mockClear();

    const res = await request(app).get(releases);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ id: 'mp-valid-render', name: 'Valid Film', filmVersion: { state: 'current' } });
    expect(state.getActiveDraftsByWorkIds).toHaveBeenCalledTimes(1);
    expect(state.getActiveDraftsByWorkIds).toHaveBeenCalledWith([validWorkId]);
    expect(state.getWork).not.toHaveBeenCalled();
  });

  it('batches active-draft lookups for orphaned saved film releases whose timeline was deleted', async () => {
    const liveWorkId = 'wr-work-22222222-2222-2222-2222-222222222222';
    const orphanWorkId = 'wr-work-33333333-3333-3333-3333-333333333333';
    state.validateWorkId = true;
    state.revisionsByWorkId = new Map([
      [liveWorkId, { id: 'wr-draft-2222', contentHash: 'live-hash', finishing: { frame: { aspect: '16:9', height: 720 } } }],
      [orphanWorkId, { id: 'wr-draft-3333', contentHash: 'orphan-hash', finishing: { frame: { aspect: '16:9', height: 720 } } }],
    ]);
    const liveTimeline = {
      ...cut,
      id: 'live-cut',
      name: 'Live Film',
      source: { kind: 'film', workId: liveWorkId, draftId: 'wr-draft-2222', contentHash: 'live-hash', soundtrackRevision: null, finishingRevision: null, chapterId: null },
    };
    state.timelines = [liveTimeline];
    state.history = [{
      ...master,
      id: 'live-render',
      timelineProjectId: liveTimeline.id,
      filename: 'full.mp4',
      createdAt: '2026-01-02T00:00:00Z',
      timelineCutHash: timelineCutHash(liveTimeline),
    }];
    state.records.set('mp-orphan-render', {
      name: 'Orphaned Film',
      filmCanonical: true,
      renderHistoryId: 'orphan-render',
      source: { kind: 'film', workId: orphanWorkId, timelineId: 'deleted-cut', chapterId: null, filename: 'missing.mp4', renderedAt: '2026-01-01T00:00:00Z' },
    });
    state.getWork.mockClear();
    state.getActiveDraftsByWorkIds.mockClear();

    const res = await request(app).get(releases);
    expect(res.status).toBe(200);
    expect(res.body.items.map(item => item.id)).toEqual(['mp-live-render', 'mp-orphan-render']);
    expect(res.body.items[1]).toMatchObject({ id: 'mp-orphan-render', unavailable: true, filmVersion: { state: 'unknown', activeDraftId: 'wr-draft-3333' } });
    expect(state.getActiveDraftsByWorkIds.mock.calls).toEqual([[[liveWorkId]], [[orphanWorkId]]]);
    expect(state.getWork).not.toHaveBeenCalled();
  });
});

// Synthetic full-cut fixture: no user media, live provider or external publish action.
const { findFfmpeg, findFfprobe, runFfmpegProcess } = await import('../lib/ffmpeg.js');
const portraitFfmpeg = await findFfmpeg();
const portraitFfprobe = await findFfprobe();
describe.skipIf(!portraitFfmpeg || !portraitFfprobe)('designed portrait release proof', () => {
  const path = `${releases}/mp-original/portrait-design`;
  const header = 'x-portos-release-render';
  const artwork = { top: 'test-portrait-top.png', bottom: 'test-portrait-bottom.png' };
  async function realMaster({ omittedSar = false } = {}) {
    const canvas = { width: 960, height: 720 };
    const film = { ...cut, canvas };
    state.timelines = [film];
    state.revision.finishing.frame = { aspect: '4:3', height: 720 };
    state.history = [{ ...master, width: 960, height: 720, numFrames: 24, durationSec: 1, timelineCutHash: timelineCutHash(film) }];
    const filename = join(PATHS.videos, 'full.mp4');
    const result = await runFfmpegProcess({ bin: portraitFfmpeg, args: ['-v','error','-f','lavfi','-i','color=red:size=960x720:rate=24:duration=1','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=1',...(omittedSar ? ['-vf','setsar=0'] : []),'-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-y',filename] });
    expect(result.ok).toBe(true);
    const detail = await request(app).get(`${releases}/mp-original`);
    expect(detail.body.filmVersion.canPublish).toBe(true);
    await mkdir(PATHS.images, {recursive:true});
    const sharp = (await import('sharp')).default;
    for (const image of Object.values(artwork)) await sharp({create:{width:1080,height:555,channels:3,background:'#456789'}}).png().toFile(join(PATHS.images,image));
  }
  async function ready() {
    for (let count=0; count<150; count++) {
      const res=await request(app).get(path);
      if (res.body?.status === 'ready') return res.body;
      if (res.body?.status === 'error') throw new Error(res.body.error);
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw new Error('Portrait did not settle');
  }
  it('uses exact reviewed bands, and attaches only explicit current proof; master changes invalidate output', async () => {
    await realMaster();
    portraitModel.run.mockClear();
    const prepared = await request(app).patch(copy).set(header,'original').send({youtube:{title:'Preserve this copy'}});
    expect(prepared.status).toBe(200);
    const before = structuredClone(state.records.get('mp-original'));
    expect((await request(app).post(path).set(header,'stale').send({brief:'Use artwork',artwork})).status).toBe(409);
    expect((await request(app).post(path).set(header,'original').send({brief:'Use artwork',artwork:{...artwork,top:'../outside.png'}})).status).toBe(400);
    expect((await request(app).post(path).set(header,'original').send({brief:'Use artwork',artwork})).status).toBe(202);
    expect((await request(app).post(path).set(header,'original').send({brief:'Duplicate',artwork})).status).toBe(409);
    const result=await ready();
    expect(result.render).toMatchObject({kind:'designed-portrait',width:1080,height:1920,durationSec:1});
    expect(portraitModel.run).not.toHaveBeenCalled();
    expect(state.records.get('mp-original')).toEqual(before);
    const historyEntry=state.history.find(entry=>entry.id===result.render.renderHistoryId);
    expect(historyEntry.timelineProjectId).toBeUndefined();
    const {timelineId,filename,renderedAt,timelineCutHash}=result.render.source;
    const expected={timelineId,filename,renderedAt,timelineCutHash,width:1080,height:1920};
    const candidates=await request(app).get(`${releases}/mp-original/native-renders`);
    expect(candidates.body).toContainEqual(result.render);
    const attached=await request(app).post(`${releases}/mp-original/native-renders`).set(header,'original').send({renderHistoryId:result.render.renderHistoryId,expected});
    expect(attached.status).toBe(200);
    expect(attached.body.renderHistoryId).toBe('original');
    expect(attached.body.nativeRenders).toEqual([result.render]);
    expect(attached.body.publishKit.copy.youtube.title).toBe('Preserve this copy');
    expect(attached.body.filmVersion.currentRenders.some(item=>item.renderHistoryId===result.render.renderHistoryId)).toBe(true);
    await writeFile(join(PATHS.videos,'full.mp4'),'replaced master');
    expect((await request(app).get(path)).body.status).toBe('stale');
    const after=await request(app).get(`${releases}/mp-original`);
    expect(after.body.filmVersion.currentRenders.some(item=>item.renderHistoryId===result.render.renderHistoryId)).toBe(false);
  },60_000);
  it('runs only the pinned image-capable provider with immutable source frame references and strict data output', async () => {
    await realMaster();
    const provider={id:'vision',type:'api',enabled:true};
    portraitModel.resolveProvider.mockResolvedValue({provider,selectedModel:'model'});
    const band={background:'#123456',accent:'#334455',foreground:'#ffffff',motif:'grid',title:'Sample',subtitle:'Visual rhythm'};
    portraitModel.run.mockResolvedValue({model:'model',runId:'run-fixture',text:JSON.stringify({top:band,bottom:band,rationale:'Cohesive design'})});
    const rejected=await request(app).post(path).set(header,'original').send({brief:'Design',providerId:'vision',model:'other'});
    expect(rejected.status).toBe(422);
    const started=await request(app).post(path).set(header,'original').send({brief:'Design',providerId:'vision',model:'model',effort:'max'});
    expect(started.status).toBe(202);
    const result=await ready();
    expect(result.providerRunId).toBe('run-fixture');
    expect(portraitModel.run).toHaveBeenCalledWith(expect.objectContaining({provider,model:'model',effort:'max',toolFree:true,allowFallback:false,screenshots:expect.arrayContaining([expect.stringMatching(/reference-f\d+\.jpg$/)])}));
    expect(portraitModel.verifyImages).toHaveBeenCalled();
    expect(state.records.size).toBe(0);
  },60_000);
  it('verifies exact uploaded MP4 bytes against a fixed trusted replay from a canonical omitted-SAR master and refuses changed picture or wrong SHA', async () => {
    await realMaster({omittedSar:true});
    const { portraitFileHash, portraitMediaFacts, renderPortraitPresentation } = await import('../services/mediaPublish/portraitDesignRender.js');
    const directory = join(PATHS.data,'authored-fixture');
    await mkdir(directory,{recursive:true});
    const sourcePath = join(PATHS.videos,'full.mp4');
    const source = await portraitMediaFacts(sourcePath,{canonicalCanvas:{width:960,height:720}});
    expect(source.pixelAspectEvidence).toBe('canonical-square-canvas-omitted-sar');
    const replay = join(directory,'reference.mp4');
    const profile = 'h264-fast-crf17-6threads';
    await renderPortraitPresentation({sourcePath,source,artwork,directory,output:replay,profile});
    const filename = 'upload-fixture.mp4', original = join(PATHS.videos,filename);
    // The original mux differs in metadata bytes, not decoded picture or mix.
    expect((await runFfmpegProcess({bin:portraitFfmpeg,args:['-v','error','-i',replay,'-map','0','-c','copy','-metadata','title=Original authored export','-n',original]})).ok).toBe(true);
    const sha256 = await portraitFileHash(original);
    expect(sha256).not.toBe(await portraitFileHash(replay));
    state.history.push({id:'upload-fixture',source:'upload',filename,createdAt:'2026-01-01T00:00:00Z',width:1080,height:1920});
    const requestInput = {brief:'Reviewed exact export',artwork,importedVideo:{videoHistoryId:'upload-fixture',sha256,profile}};
    const before=structuredClone(state.records);
    const waitError = async () => {
      for(let count=0;count<150;count++){
        const status=(await request(app).get(path)).body;
        if(status?.status==='error') return status.error;
        if(status?.status==='ready') throw new Error('Unexpected unverified ready portrait');
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      throw new Error('Import did not settle');
    };
    expect((await request(app).post(path).set(header,'original').send({...requestInput,importedVideo:{...requestInput.importedVideo,sha256:'a'.repeat(64)}})).status).toBe(202);
    expect(await waitError()).toMatch(/SHA-256/);
    expect(state.history).toHaveLength(2);
    // Same geometry/raster/frame count/audio, different visual content.
    const bad=join(PATHS.videos,'upload-changed.mp4');
    expect((await runFfmpegProcess({bin:portraitFfmpeg,args:['-v','error','-i',replay,'-vf','drawbox=x=20:y=600:w=300:h=300:color=black:t=fill:enable=eq(n\\,12)','-c:v','libx264','-c:a','copy','-n',bad]})).ok).toBe(true);
    state.history.push({id:'upload-changed',source:'upload',filename:'upload-changed.mp4',createdAt:'2026-01-01T00:00:00Z'});
    expect((await request(app).post(path).set(header,'original').send({...requestInput,importedVideo:{...requestInput.importedVideo,videoHistoryId:'upload-changed',sha256:await portraitFileHash(bad)}})).status).toBe(202);
    expect(await waitError()).toMatch(/does not exactly match/);
    expect(state.history).toHaveLength(3);
    expect((await request(app).post(path).set(header,'original').send(requestInput)).status).toBe(202);
    const result=await ready();
    expect(result.importedVideo).toEqual(requestInput.importedVideo);
    expect(result.authoredProof).toMatchObject({method:'exact-decoded-replay-v1',frames:24,maxPresentationDriftSec:expect.any(Number)});
    expect(await portraitFileHash(join(PATHS.videos,result.render.source.filename))).toBe(sha256);
    expect(state.records).toEqual(before);
    expect(state.history).toHaveLength(4);
    const {timelineId,filename:stored,renderedAt,timelineCutHash}=result.render.source;
    const expected={timelineId,filename:stored,renderedAt,timelineCutHash,width:1080,height:1920};
    const attached=await request(app).post(`${releases}/mp-original/native-renders`).set(header,'original').send({renderHistoryId:result.render.renderHistoryId,expected});
    expect(attached.status).toBe(200);
    expect(attached.body.renderHistoryId).toBe('original');
    expect(attached.body.nativeRenders).toEqual([result.render]);
  },60_000);

  it('refuses an omitted-SAR historical cut with no explicit saved canvas even when history reports matching dimensions', async () => {
    await realMaster({omittedSar:true});
    const [film] = state.timelines;
    const {canvas:_canvas,...legacy}=film;
    state.timelines=[legacy];
    state.history=[{...state.history[0],timelineCutHash:timelineCutHash(legacy)}];
    const detail=await request(app).get(`${releases}/mp-original`);
    expect(detail.body.filmVersion.canPublish).toBe(true);
    expect((await request(app).post(path).set(header,'original').send({brief:'Use artwork',artwork})).status).toBe(202);
    await expect(ready()).rejects.toThrow(/square pixels/);
    expect(state.history).toHaveLength(1);
    expect(state.records.size).toBe(0);
  },60_000);

});

// A teaser carries no chapter either, and must never be taken for the whole Film (#28339).
describe('publishing a Film teaser', () => {
  it('releases a teaser on its own and leaves the full Film release current', async () => {
    const teaser = { ...cut, id: 'teaser', name: 'Example teaser', source: { ...cut.source, independent: true, copy: true, shotIds: ['a'] } };
    state.timelines = [{ ...cut }, teaser];
    state.history.push({ ...master, id: 'short', timelineProjectId: 'teaser', filename: 'short.mp4', createdAt: '2026-01-02T00:00:00Z', timelineCutHash: timelineCutHash(teaser), numFrames: 480 });
    await writeFile(join(PATHS.videos, 'short.mp4'), 'short');
    await request(app).patch(copy).set('x-portos-release-render', 'original').send({ youtube: { title: 'The whole film' } });

    const saved = await request(app).patch('/api/music-video/mp-short/publish-kit/copy').set('x-portos-release-render', 'short').send({ youtube: { title: 'The teaser' } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(state.records.get('mp-short').source).toMatchObject({ kind: 'timeline', timelineId: 'teaser', filename: 'short.mp4' });
    expect(state.records.get('mp-short').source).not.toHaveProperty('workId');
    expect(state.records.get('mp-short').filmCanonical).toBeUndefined();

    const full = (await request(app).get(`${releases}/mp-original`)).body;
    expect(full.filmVersion).toMatchObject({ canPublish: true, canonicalId: 'mp-original', conflict: false, state: 'current', historical: [] });
    expect(full.filmVersion.currentRenders.map(render => render.releaseId)).toEqual(['mp-original']);
    expect((await request(app).get(`${releases}/mp-short`)).body).not.toHaveProperty('filmVersion');
    const { items } = (await request(app).get(releases)).body;
    expect(items.map(item => [item.id, item.name, item.source.kind]).sort()).toEqual([['mp-original', 'Full cut', 'film'], ['mp-short', 'Example teaser', 'timeline']]);
    expect((await request(app).post(`${releases}/mp-short/select-film-release`).send({})).body.error).toBe('Choose a full Film release.');
  });
});
