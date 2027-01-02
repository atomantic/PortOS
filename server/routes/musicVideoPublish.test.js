/**
 * Publish routes (#18326) at the HTTP boundary: reviewer gating, schema refusals and
 * route-to-service wiring. Browser, model and encode sinks are mocked; post/cross-link
 * state round-trips through the real project store in a temp data root.
 */
import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { PUBLISH_X_POST_MAX } from '../lib/musicVideo/publishCopyLimits.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/paths.js', async original => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('mv-publish-routes-') }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const geometry = vi.hoisted(() => vi.fn());
vi.mock('../lib/ffmpeg.js', async original => ({ ...await original(), probeVideoGeometry: geometry, probeVideoAudioPresence: async () => true }));

const auth = vi.hoisted(() => ({ authenticated: true }));
vi.mock('../services/auth.js', () => ({
  isAuthEnabled: async () => true,
  verifyRequestSessionIdentity: async req => (auth.authenticated || req.headers.authorization === 'Bearer agent')
    ? { kind: 'session', sessionId: 'synthetic-session', label: null } : null,
}));

const sinks = vi.hoisted(() => ({
  previewPublishPost: vi.fn(async () => ({ rows: [], missing: [] })),
  prepareCrossLinkEdit: vi.fn(async () => ({ target: 'youtube', links: [] })),
  capturePublishKitFrame: vi.fn(async () => ({ project: { id: 'synthetic' } })),
  getPublishKitCropPreview: vi.fn(),
  startPublishKitBuild: vi.fn(async () => ({ jobId: 'mvpk-synthetic' })),
  draftPublishKitCopy: vi.fn(async () => ({ project: { drafted: true } })),
  updatePublishKitCopy: vi.fn(async () => ({ project: { patched: true } })),
  buildThumbnailPaintPrompt: vi.fn(() => ({ prompt: 'synthetic prompt' })),
  previewPublishKitCopy: vi.fn(async () => ({ prompt: 'synthetic copy prompt', promptAdditions: [] })),
  previewMusicVideoPromotion: vi.fn(async () => ({ prompt: 'synthetic plan prompt', promptAdditions: [] })),
  previewCoverDesignRequest: vi.fn(async () => ({ prompt: 'synthetic design prompt', promptAdditions: [] })),
  previewCoverArtRequest: vi.fn(async () => ({ prompt: 'synthetic cover prompt', promptAdditions: [], referenceImage: null, needsInitialDesign: false })),
  addYoutubeThumbnailTest: vi.fn(async () => ({ project: { added: true } })),
  removeYoutubeThumbnailTest: vi.fn(async () => ({ project: { removed: true } })),
}));
vi.mock('../services/musicVideo/publish/index.js', async original => ({ ...await original(),
  previewPublishPost: sinks.previewPublishPost, prepareCrossLinkEdit: sinks.prepareCrossLinkEdit }));
vi.mock('../services/musicVideo/publishKit.js', async original => ({ ...await original(),
  getPublishKitCropPreview: sinks.getPublishKitCropPreview, startPublishKitBuild: sinks.startPublishKitBuild,
  capturePublishKitFrame: sinks.capturePublishKitFrame, draftPublishKitCopy: sinks.draftPublishKitCopy, previewPublishKitCopy: sinks.previewPublishKitCopy, updatePublishKitCopy: sinks.updatePublishKitCopy }));
vi.mock('../services/musicVideo/youtubeThumbnail.js', async original => ({ ...await original(),
  buildThumbnailPaintPrompt: sinks.buildThumbnailPaintPrompt, addYoutubeThumbnailTest: sinks.addYoutubeThumbnailTest, removeYoutubeThumbnailTest: sinks.removeYoutubeThumbnailTest }));

vi.mock('../services/musicVideo/coverArt.js', async original => ({ ...await original(), previewCoverArtRequest: sinks.previewCoverArtRequest, previewCoverDesignRequest: sinks.previewCoverDesignRequest }));
vi.mock('../services/musicVideo/promotionPlan.js', async original => ({ ...await original(), previewMusicVideoPromotion: sinks.previewMusicVideoPromotion }));

const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const { mutateVideoHistory } = await import('../services/videoGen/history.js');
const { buildPublishPayload } = await import('../services/musicVideo/publish/payloads.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use(errorMiddleware);

let base, projectId;
beforeAll(async () => {
  ({ id: projectId } = await projects.createProject({ name: 'Example Song' }));
  base = `/api/music-video/${projectId}`;
});
beforeEach(() => { auth.authenticated = true; vi.clearAllMocks(); });
afterAll(cleanupTempDataRoots);

it('accepts Web mastering on an explicit build and defaults a bodyless request to As mixed', async () => {
  const path = `${base}/publish-kit/build`;
  expect((await request(app).post(path).send({ loudnessPreset: '-14' })).status).toBe(400);
  expect(sinks.startPublishKitBuild).not.toHaveBeenCalled();
  expect((await request(app).post(path)).body).toEqual({ jobId: 'mvpk-synthetic' });
  expect(sinks.startPublishKitBuild).toHaveBeenLastCalledWith(projectId, { loudnessPreset: 'as-mixed' });
  expect((await request(app).post(path).send({ loudnessPreset: 'web' })).body).toEqual({ jobId: 'mvpk-synthetic' });
  expect(sinks.startPublishKitBuild).toHaveBeenLastCalledWith(projectId, { loudnessPreset: 'web' });
});

describe('POST /:id/publish/:target/cross-links', () => {
  it('refuses an unauthenticated caller before touching the browser', async () => {
    auth.authenticated = false;
    const res = await request(app).post(`${base}/publish/youtube/cross-links`).send({});
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('AUTH_REQUIRED');
    expect(sinks.prepareCrossLinkEdit).not.toHaveBeenCalled();
  });

  it('strips the password before strict validation for an authorized caller', async () => {
    auth.authenticated = false; // only the bearer credential authorizes this call
    const res = await request(app).post(`${base}/publish/youtube/cross-links`).set('authorization', 'Bearer agent').send({ password: 'synthetic-password' });
    expect(res.status).toBe(200);
    expect(sinks.prepareCrossLinkEdit).toHaveBeenCalledWith(projectId, 'youtube');
  });

  it('rejects a target without an edit form and unknown body keys', async () => {
    expect((await request(app).post(`${base}/publish/tiktok/cross-links`).send({})).status).toBe(400);
    expect((await request(app).post(`${base}/publish/youtube/cross-links`).send({ extra: true })).status).toBe(400);
    expect(sinks.prepareCrossLinkEdit).not.toHaveBeenCalled();
  });
});

describe('post records and cross-link toggle', () => {
  it('records, rates and removes a post, round-tripping the stored project', async () => {
    const put = await request(app).put(`${base}/publish/posts/youtube`).send({ url: 'https://example.com/watch/1', reception: 'good' });
    expect(put.status).toBe(200);
    expect(put.body.post).toMatchObject({ url: 'https://example.com/watch/1', reception: 'good' });
    expect((await request(app).get(base)).body.publishKit.posts.youtube.url).toBe('https://example.com/watch/1');
    const del = await request(app).delete(`${base}/publish/posts/youtube`);
    expect(del.status).toBe(200);
    expect(del.body.project.publishKit.posts.youtube).toBeUndefined();
  });

  it('refuses a bad target, an empty record and unknown keys', async () => {
    expect((await request(app).put(`${base}/publish/posts/myspace`).send({ url: 'https://example.com/x' })).status).toBe(400);
    expect((await request(app).delete(`${base}/publish/posts/myspace`)).status).toBe(400);
    expect((await request(app).put(`${base}/publish/posts/youtube`).send({})).status).toBe(400);
    expect((await request(app).put(`${base}/publish/posts/youtube`).send({ url: 'not a url' })).status).toBe(400);
    expect((await request(app).put(`${base}/publish/posts/youtube`).send({ url: 'https://example.com/x', bogus: 1 })).status).toBe(400);
  });

  it('persists the cross-link toggle and refuses a non-boolean', async () => {
    const on = await request(app).put(`${base}/publish/cross-links`).send({ enabled: true });
    expect(on.status).toBe(200);
    expect(on.body.project.publishKit.crossLinks).toBe(true);
    expect((await request(app).put(`${base}/publish/cross-links`).send({ enabled: false })).body.project.publishKit.crossLinks).toBe(false);
    expect((await request(app).put(`${base}/publish/cross-links`).send({ enabled: 'yes' })).status).toBe(400);
  });

  it('validates the X format and follow-up caption before preview', async () => {
    const preview = body => request(app).post(`${base}/publish/x/preview`).send(body);
    const answers = { xAspect: '9:16', cutId: 'portrait', xFollowup: true, xFollowupText: 'One more version', xScheduleAt: '2099-01-01T08:00:00-08:00' };
    expect((await preview(answers)).status).toBe(200);
    expect(sinks.previewPublishPost).toHaveBeenCalledWith(projectId, 'x', answers);
    expect((await preview({ xAspect: 'square' })).status).toBe(400);
    const longFollowup = 'x'.repeat(PUBLISH_X_POST_MAX);
    expect((await preview({ xFollowupText: longFollowup })).status).toBe(200);
    expect(sinks.previewPublishPost).toHaveBeenLastCalledWith(projectId, 'x', { xFollowupText: longFollowup });
    expect((await preview({ xFollowupText: 'x'.repeat(PUBLISH_X_POST_MAX + 1) })).status).toBe(400);
  });

  it('previews a post read-only and refuses a bad target or option', async () => {
    const res = await request(app).post(`${base}/publish/reddit/preview`).send({ subreddit: 'example' });
    expect(res.status).toBe(200);
    expect(sinks.previewPublishPost).toHaveBeenCalledWith(projectId, 'reddit', { subreddit: 'example' });
    expect((await request(app).post(`${base}/publish/youtube/preview`).send({ includeChapters: true })).status).toBe(200);
    expect(sinks.previewPublishPost).toHaveBeenCalledWith(projectId, 'youtube', { includeChapters: true });
    expect((await request(app).post(`${base}/publish/myspace/preview`).send({})).status).toBe(400);
    expect((await request(app).post(`${base}/publish/reddit/preview`).send({ bogus: 1 })).status).toBe(400);
  });
});

describe('publish kit routes', () => {
  it('binds cropped builds to preview metadata and validates the normalized position', async () => {
    const preview = { renderHistoryId: 'render-1', filename: 'master.mp4', width: 1920, height: 1080, startSec: 3, endSec: 30 };
    sinks.getPublishKitCropPreview.mockResolvedValue(preview);
    const shown = await request(app).get(`${base}/publish-kit/crop-preview`);
    expect(shown.status).toBe(200);
    expect(shown.body).toEqual(preview);
    expect(sinks.getPublishKitCropPreview).toHaveBeenCalledWith(projectId);
    const { post } = request(app);
    expect((await post(`${base}/publish-kit/build`)).status).toBe(200);
    expect(sinks.startPublishKitBuild).toHaveBeenLastCalledWith(projectId, { loudnessPreset: 'as-mixed' });
    const crop = { ...shown.body, position: 0 };
    expect((await post(`${base}/publish-kit/build`).send({ crop, loudnessPreset: 'web' })).status).toBe(200);
    expect(sinks.startPublishKitBuild).toHaveBeenLastCalledWith(projectId, { crop, loudnessPreset: 'web' });
    for (const invalid of [{ position: -0.01 }, { position: 1.01 }, { position: '0.5' }, { renderHistoryId: '' }, { endSec: 3 }]) {
      expect((await post(`${base}/publish-kit/build`).send({ crop: { ...crop, ...invalid } })).status).toBe(400);
    }
    expect(sinks.startPublishKitBuild).toHaveBeenCalledTimes(2);
  });
  it('answers 404 NOT_FOUND for the events of an unknown job', async () => {
    const res = await request(app).get('/api/music-video/publish-kit/mvpk-missing/events');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('cancels nothing for an unknown job', async () => {
    const res = await request(app).post('/api/music-video/publish-kit/mvpk-missing/cancel');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('captures a frame and refuses a negative or unknown-key body', async () => {
    const ok = await request(app).post(`${base}/publish-kit/frame`).send({ atSec: 3.5 });
    expect(ok.status).toBe(200);
    expect(sinks.capturePublishKitFrame).toHaveBeenCalledWith(projectId, 3.5, { sceneId: undefined });
    expect((await request(app).post(`${base}/publish-kit/frame`).send({ atSec: -1 })).status).toBe(400);
    expect((await request(app).post(`${base}/publish-kit/frame`).send({ atSec: 1, extra: 1 })).status).toBe(400);
    expect(sinks.capturePublishKitFrame).toHaveBeenCalledTimes(1);
  });

  it('captures a frame from a named shot and refuses an empty shot id', async () => {
    expect((await request(app).post(`${base}/publish-kit/frame`).send({ atSec: 1.5, sceneId: 'shot-1' })).status).toBe(200);
    expect(sinks.capturePublishKitFrame).toHaveBeenLastCalledWith(projectId, 1.5, { sceneId: 'shot-1' });
    expect((await request(app).post(`${base}/publish-kit/frame`).send({ atSec: 1, sceneId: '' })).status).toBe(400);
    expect((await request(app).get(`${base}/publish-kit/frame-source?bogus=1`)).status).toBe(400);
  });

  it('drafts and patches publish copy through the services, validating input', async () => {
    const draft = await request(app).post(`${base}/publish-kit/copy`).send({ notes: 'Synthetic notes', length: 'short' });
    expect(draft.status).toBe(200);
    expect(draft.body.project).toEqual({ drafted: true });
    expect(sinks.draftPublishKitCopy).toHaveBeenCalledWith(projectId, expect.objectContaining({ notes: 'Synthetic notes', length: 'short' }));
    expect((await request(app).post(`${base}/publish-kit/copy`).send({ length: 'huge' })).status).toBe(400);
    const patch = await request(app).patch(`${base}/publish-kit/copy`).send({ youtube: { title: 'Example title' } });
    expect(patch.status).toBe(200);
    expect(sinks.updatePublishKitCopy).toHaveBeenCalledWith(projectId, { youtube: { title: 'Example title' } });
    expect((await request(app).patch(`${base}/publish-kit/copy`).send({ youtube: { bogus: 'x' } })).status).toBe(400);
  });

  it('previews the copy, promotion plan and cover design prompts with the run routes bodies, calling no provider', async () => {
    const copy = await request(app).post(`${base}/publish-kit/copy/preview`).send({ notes: 'n'.repeat(8000), length: 'short' });
    expect(copy.body.prompt).toBe('synthetic copy prompt');
    expect(sinks.previewPublishKitCopy).toHaveBeenCalledWith(projectId, expect.objectContaining({ length: 'short' }));
    expect((await request(app).post(`${base}/publish-kit/copy/preview`).send({ notes: 'n'.repeat(8001) })).status).toBe(400);
    const plan = await request(app).post(`${base}/publish/promotion-plan/preview`).send({ goal: 'More listeners', days: 3 });
    expect(plan.body.prompt).toBe('synthetic plan prompt');
    expect(sinks.previewMusicVideoPromotion).toHaveBeenCalledWith(projectId, { goal: 'More listeners', days: 3 });
    expect((await request(app).post(`${base}/publish/promotion-plan/preview`).send({ bogus: 1 })).status).toBe(400);
    const design = await request(app).post(`${base}/publish-kit/cover-art/design/preview`).send({ direction: 'Warmer' });
    expect(design.body.prompt).toBe('synthetic design prompt');
    expect(sinks.previewCoverDesignRequest).toHaveBeenCalledWith(projectId, { direction: 'Warmer' });
    expect((await request(app).post(`${base}/publish-kit/cover-art/design/preview`).send({ direction: 'x'.repeat(1501) })).status).toBe(400);
    expect(sinks.draftPublishKitCopy).not.toHaveBeenCalled();
  });

  it('previews the thumbnail paint prompt and refuses an empty title', async () => {
    const ok = await request(app).post(`${base}/publish-kit/youtube-thumbnail/paint/preview`).send({ title: 'Example' });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ prompt: 'synthetic prompt' });
    expect(sinks.buildThumbnailPaintPrompt).toHaveBeenCalledWith({ title: 'Example' });
    expect((await request(app).post(`${base}/publish-kit/youtube-thumbnail/paint/preview`).send({ title: '  ' })).status).toBe(400);
  });

  it('previews the cover image request through the service and refuses unknown fields', async () => {
    const ok = await request(app).post(`${base}/publish-kit/cover-art/preview`).send({ notes: 'Warmer light', reference: { kind: 'image', filename: 'example.png' } });
    expect(ok.status).toBe(200);
    expect(ok.body.prompt).toBe('synthetic cover prompt');
    expect(sinks.previewCoverArtRequest).toHaveBeenCalledWith(projectId, { notes: 'Warmer light', reference: { kind: 'image', filename: 'example.png' } });
    expect((await request(app).post(`${base}/publish-kit/cover-art/preview`).send({ bogus: 1 })).status).toBe(400);
  });

  it('adds and removes Test & Compare thumbnail variants', async () => {
    const add = await request(app).post(`${base}/publish-kit/youtube-thumbnail/tests`);
    expect(add.status).toBe(200);
    expect(add.body.project).toEqual({ added: true });
    expect(sinks.addYoutubeThumbnailTest).toHaveBeenCalledWith(projectId);
    const del = await request(app).delete(`${base}/publish-kit/youtube-thumbnail/tests/variant-1.jpg`);
    expect(del.status).toBe(200);
    expect(del.body.project).toEqual({ removed: true });
    expect(sinks.removeYoutubeThumbnailTest).toHaveBeenCalledWith(projectId, 'variant-1.jpg');
  });
});

const portrait = { width: 1080, height: 1920, durationSec: 180, fps: 24 };
const uploadVerticalEdit = (id) => request(app).post(`/api/music-video/${id}/publish-kit/vertical`)
  .set('content-type', 'multipart/form-data; boundary=example')
  .send(Buffer.from('--example\r\nContent-Disposition: form-data; name="video"; filename="edit.mp4"\r\nContent-Type: video/mp4\r\n\r\nexample video\r\n--example--\r\n'));

it.each([
  ['a cold open', 12, 192],
  ['an ending', 0, 200],
  ['a cold open and an ending', 12, 212],
])('imports the whole finished video with %s, and the song alone, and refuses other lengths', async (_name, leadSec, videoSec) => {
  const renderHistoryId = `final-${videoSec}`;
  await mutateVideoHistory(history => { history.push({ id: renderHistoryId, filename: 'final.mp4', songStartSec: leadSec, songDurationSec: 180 }); });
  const { id } = await projects.createProject({ name: 'Portrait' });
  await projects.updateProject(id, { renderHistoryId, audioAnalysis: { durationSec: 180 },
    publishKit: { master: { renderHistoryId, durationSec: videoSec } } });
  geometry.mockResolvedValueOnce({ ...portrait, durationSec: 150 })
    .mockResolvedValueOnce({ ...portrait, durationSec: videoSec }).mockResolvedValueOnce(portrait);

  const refused = await uploadVerticalEdit(id);
  expect(refused.status).toBe(422);
  expect(refused.body.error).toContain('the song alone (3:00.00)');
  expect(refused.body.error).toMatch(/the whole video \(3:\d\d\.00\)/);
  const whole = await uploadVerticalEdit(id);
  expect(whole.status).toBe(201);
  const song = await uploadVerticalEdit(id);
  expect(song.status).toBe(201);
  const [wholeCut, songCut] = song.body.project.excerpts;
  expect(wholeCut).toMatchObject({ startSec: 0, endSec: videoSec, leadSec });
  expect(songCut).toMatchObject({ startSec: 0, endSec: 180 });
  expect(songCut).not.toHaveProperty('leadSec');

  // The imported whole video is on the final's clock: a Hook never plays song time 0 under a cold open.
  const hook = () => buildPublishPayload('sunoHook', song.body.project, { cutId: wholeCut.id, songUrl: 'https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc' });
  if (leadSec) expect(hook).toThrow('This cut opens before the song');
  else expect(hook().startSec).toBe(0);
});

it('imports a song-length portrait upload for publishing and refuses a hook or landscape cut', async () => {
  const { id } = await projects.createProject({ name: 'Portrait' });
  await projects.updateProject(id, { renderHistoryId: 'final', audioAnalysis: { durationSec: 180 },
    publishKit: { master: { renderHistoryId: 'final' } } });
  const upload = () => uploadVerticalEdit(id);
  geometry.mockResolvedValueOnce({ ...portrait, durationSec: 30 }).mockResolvedValueOnce({ ...portrait, width: 1920, height: 1080 }).mockResolvedValueOnce(portrait);
  expect((await upload()).status).toBe(422);
  expect((await upload()).status).toBe(422);
  const saved = await upload();
  expect(saved.status).toBe(201);
  expect(saved.body.project.excerpts).toEqual([expect.objectContaining({ id: saved.body.cutId, status: 'complete', aspect: '9:16',
    dependencyState: expect.objectContaining({ status: 'current' }), startSec: 0, endSec: 180, filename: expect.stringMatching(/\.mp4$/) })]);
  expect((await projects.getProject(id)).excerpts[0].id).toBe(saved.body.cutId);
});
