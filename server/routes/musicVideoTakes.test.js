// Keep the filesystem half real without touching the host's Trash.
vi.mock('../lib/nativeTrash.js', () => ({ moveToNativeTrash: async paths => {
  const { unlink } = await import('node:fs/promises');
  for (const path of paths) await unlink(path);
} }));
/**
 * Music Video scene takes + external-asset handoff routes (#8965), exercised
 * through the real router and the real file-backed project store. Covers the
 * explicit-selection contract (select / reject / note survive a re-read), the
 * existence check that keeps a take from pointing at an arbitrary file, and a
 * synthetic Midjourney-style handoff round trip: export → files named with the
 * scene tags → import → exact scene association + provider provenance.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { applyMusicVideoEdit } from '../lib/musicVideo/musicVideoEditResult.js';
import { PNG } from '../services/sharing/integration.testFixtures.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';

const race = vi.hoisted(() => ({ beforeDelete: null, beforeSave: null, onRequest: null, ownerAnswer: null }));
// `ownerAnswer(kind, key)` stands in for a peer-owned asset: the real flow dials the owner and is covered in mediaRemoteDelete.test.js.
vi.mock('../services/mediaRemoteDelete.js', async (original) => {
  const actual = await original();
  return { ...actual, deleteMediaAnywhere: async (kind, key, opts) => (race.ownerAnswer?.(kind, key) ?? actual.deleteMediaAnywhere(kind, key, opts)) };
});
// The cross-app usage index reads Postgres; `inUse.byKey` stands in for what it would answer, through the real refusal contract.
const inUse = vi.hoisted(() => ({ byKey: {} }));
vi.mock('../services/mediaUsage.js', async (original) => {
  const actual = await original();
  const { ServerError } = await import('../lib/errorHandler.js');
  return { ...actual, assertMediaKeysDeletable: async (keys, { force = false, ignoreSources = [] } = {}) => {
    const usages = keys.flatMap((key) => inUse.byKey[key] || []).filter((u) => !ignoreSources.includes(u.source));
    if (force || !usages.length) return;
    throw new ServerError('In use', { status: 409, code: 'MEDIA_IN_USE', context: { usages } });
  } };
});
vi.mock('../services/galleryImageDeletion.js', async (original) => {
  const actual = await original();
  return { ...actual, deleteGalleryImage: async (...args) => {
    await race.beforeDelete?.(...args);
    return actual.deleteGalleryImage(...args);
  } };
});
vi.mock('../services/videoGen/historyOps.js', async (original) => {
  const actual = await original();
  return { ...actual, deleteHistoryItem: async (...args) => {
    await race.beforeDelete?.(...args);
    return actual.deleteHistoryItem(...args);
  } };
});
vi.mock('../services/videoGen/history.js', async (original) => {
  const actual = await original();
  return { ...actual, loadHistory: vi.fn(actual.loadHistory), readHistorySnapshot: vi.fn(actual.readHistorySnapshot),
    mutateVideoHistory: vi.fn(actual.mutateVideoHistory) };
});
vi.mock('../lib/fileUtils.js', async (original) => {
  const actual = await original();
  return { ...actual, atomicWrite: async (...args) => {
    if (args[0].endsWith('music-video-projects.json')) await race.beforeSave?.(args[1]);
    return actual.atomicWrite(...args);
  } };
});

// The vision reviewer itself is covered in plateReview.test.js; here it answers with real evidence for the scene it was handed.
const plateCheck = vi.hoisted(() => ({ duringReview: null, reviewerAsked: null, asked: null }));
vi.mock('../services/musicVideo/plateReview.js', async () => {
  const { plateReviewEvidence, plateRequirements } = await import('../lib/musicVideo/musicVideoPlateEvidence.js');
  return {
    resolvePlateReviewer: async (pinned) => { plateCheck.reviewerAsked = pinned; return { provider: { id: 'example-vision' }, model: 'example-model', costUsd: 0 }; },
    reviewPlate: async ({ scene, assetId, runId, prompt, frameRole = 'start', project }) => {
      plateCheck.asked = { prompt, frameRole };
      await plateCheck.duringReview?.();
      return plateReviewEvidence(scene, assetId, runId, JSON.stringify({ checks: plateRequirements(scene, [], frameRole, project).map(({ id }) => ({
        id, status: id === 'plate-prompt' ? 'fail' : 'pass', note: id === 'plate-prompt' ? 'The lighthouse is missing.' : 'Clean',
      })) }), {}, [], frameRole, project);
    },
  };
});

const ROOT = () => lazyTempDataRoot('mv-takes-route-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const boardEdits = await import('../services/musicVideo/projects/projectBoardEdits.js');
const { productionReviewBasis } = await import('../services/musicVideo/productionReview.js');

// The approvals a project saved before lock removal still carries (a covering board approval and a
// clip approval); nothing writes them now.
const withLegacyLocks = (current, sceneId, videoHistoryId) => ({ ...current, productionReview: { ...current.productionReview,
  approvals: { storyboard: { basis: productionReviewBasis(current).storyboard } }, clipApprovals: { [sceneId]: { videoHistoryId } } } });

const app = express();
app.use(express.json());
app.use((req, res, next) => { race.onRequest?.(req); next(); });
app.use('/api/music-video', musicVideoRoutes);
app.use(errorMiddleware);

function seedImage(name) {
  mkdirSync(join(ROOT(), 'images'), { recursive: true });
  writeFileSync(join(ROOT(), 'images', name), PNG);
}
function seedVideoHistory(rows) {
  writeFileSync(join(ROOT(), 'video-history.json'), JSON.stringify(rows));
}

let project;
let sceneA;
let sceneB;
beforeEach(async () => {
  race.beforeDelete = race.beforeSave = race.onRequest = race.ownerAnswer = null;
  plateCheck.duringReview = null;
  plateCheck.asked = null;
  rmSync(join(ROOT(), 'music-video-projects.json'), { force: true });
  rmSync(join(ROOT(), 'images'), { recursive: true, force: true });
  seedVideoHistory([]);
  project = await projects.createProject({ name: 'Example Video' });
  ({ scenes: [sceneA, sceneB] } = await projects.addProjectScenes(project.id, [
    { prompt: 'a lighthouse at dusk', framePrompt: 'lighthouse still' }, { prompt: 'waves crash' },
  ]));
});
afterAll(cleanupTempDataRoots);

const base = () => `/api/music-video/${project.id}`;
const addTake = (sceneId, body) => request(app).post(`${base()}/scenes/${sceneId}/takes`).send(body);
const reload = async () => projects.getProject(project.id);

describe('scene takes routes', () => {
  it('adds takes, keeps the first as the selection, and persists an explicit select + reject across reloads', async () => {
    seedImage('take-1.png');
    seedImage('take-2.png');
    const first = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'take-1.png', source: 'generated' });
    expect(first.status).toBe(201);
    expect(first.body.scene.referenceImageId).toBe('take-1.png');
    expect(first.body.take).toMatchObject({ source: 'generated', provider: 'portos', status: 'candidate' });

    const second = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'take-2.png' });
    expect(second.body.scene.referenceImageId).toBe('take-1.png');

    const sel = await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/${second.body.take.takeId}/select`);
    expect(sel.status).toBe(200);
    expect(sel.body.referenceImageId).toBe('take-2.png');

    const rej = await request(app).patch(`${base()}/scenes/${sceneA.sceneId}/takes/${first.body.take.takeId}`)
      .send({ status: 'rejected', note: 'wrong wardrobe' });
    expect(rej.status).toBe(200);

    const stored = (await reload()).scenes.find((s) => s.sceneId === sceneA.sceneId);
    expect(stored.referenceImageId).toBe('take-2.png');
    expect(stored.takes.map((t) => [t.assetId, t.status, t.note])).toEqual([
      ['take-1.png', 'rejected', 'wrong wardrobe'],
      ['take-2.png', 'candidate', null],
    ]);
  });

  it('keeps why a take was rejected or marked bad, on every take holding the file, until it is restored', async () => {
    seedImage('crowd.png');
    const first = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'crowd.png', source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'image', assetId: 'crowd.png', source: 'generated' });
    const review = (body) => request(app).patch(`${base()}/scenes/${sceneA.sceneId}/takes/${first.body.take.takeId}`).send(body);
    const mark = (body) => request(app).patch(`${base()}/media-pool/marks`).send({ items: [{ kind: 'image', assetId: 'crowd.png' }], ...body });
    const reasons = async () => (await reload()).scenes.map((scene) => scene.takes[0].reasons);

    expect((await review({ status: 'rejected' })).status).toBe(200);
    expect((await review({ reasons: ['talking-mouth', 'extra-people', 'extra-people'] })).status).toBe(200);
    expect(await reasons()).toEqual([['extra-people', 'talking-mouth'], undefined]);
    expect((await review({ reasons: ['too long'] })).status).toBe(400);
    expect((await review({ status: 'candidate' })).status).toBe(200);
    expect(await reasons()).toEqual([[], undefined]);

    expect((await mark({ mark: 'bad', reasons: ['wrong-era-or-look'], keepInUse: true })).body.scenes).toHaveLength(2);
    expect(await reasons()).toEqual([['wrong-era-or-look'], ['wrong-era-or-look']]);
    const pool = await request(app).get(`${base()}/media-pool`);
    expect(pool.body.items.find((item) => item.assetId === 'crowd.png').reasons).toEqual(['wrong-era-or-look']);
    expect((await mark({ mark: 'ingredient', reasons: ['extra-people'] })).status).toBe(400);
  });

  it('cuts long pool prompts at a word only when asked', async () => {
    const prompt = `${'wide shot '.repeat(40)}falcon`;
    // A clip stamped with this video is in its pool, carrying its history prompt.
    seedVideoHistory([{ id: 'long-clip', prompt, musicVideo: { projectId: project.id, sceneId: null } }]);
    const read = async (query = '') => (await request(app).get(`${base()}/media-pool${query}`)).body.items
      .find((item) => item.assetId === 'long-clip').prompt;

    expect(await read()).toBe(prompt);
    const short = await read('?prompts=short');
    expect(short.length).toBeLessThanOrEqual(300);
    expect(short).toMatch(/ (wide|shot)…$/);
    expect(prompt.startsWith(short.slice(0, -1))).toBe(true);
    expect((await request(app).get(`${base()}/media-pool?prompts=none`)).status).toBe(400);
  });

  it('changes one color match number at a time and keeps the others', async () => {
    seedImage('take-1.png');
    const { body: { take } } = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'take-1.png' });
    const patch = (body) => request(app).patch(`${base()}/scenes/${sceneA.sceneId}/takes/${take.takeId}/color-match`).send(body);
    const full = { black: 0, white: 1, gamma: 1, balanceR: 1, balanceB: 1, saturation: 1 };
    expect((await patch({ correction: full })).status).toBe(200);

    const answers = await Promise.all([patch({ correction: { black: 0.05 } }), patch({ correction: { white: 0.95 } }), patch({ enabled: false })]);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
    const stored = (await reload()).scenes.find((s) => s.sceneId === sceneA.sceneId).takes[0].colorMatch;
    expect(stored).toMatchObject({ enabled: false, edited: true, correction: { ...full, black: 0.05, white: 0.95 } });
    expect((await patch({ correction: {} })).status).toBe(400);
  });

  it('records server-derived acknowledgement only for the current image and visible rendering defect', async () => {
    seedImage('defect.png');
    const added = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'defect.png' });
    const { plateReviewEvidence, plateRequirements } = await import('../lib/musicVideo/musicVideoPlateEvidence.js');
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, scenes: current.scenes.map((scene) => scene.sceneId === sceneA.sceneId
      ? { ...scene, takes: scene.takes.map((take) => ({ ...take, plateEvidence: plateReviewEvidence(scene, take.assetId, 'synthetic-run', JSON.stringify({ checks: plateRequirements(scene).map(({ id }) => ({
        id, status: id === 'render-quality' ? 'fail' : 'pass', note: id === 'render-quality' ? 'The clock is fused into the wall.' : 'Matches',
      })) })) })) } : scene) } }));
    const scene = (await reload()).scenes[0];
    const body = { acknowledgeRenderQuality: { basis: scene.takes[0].plateEvidence.basis, note: 'The clock is fused into the wall.' } };
    const url = `${base()}/scenes/${sceneA.sceneId}/takes/${added.body.take.takeId}`;
    race.onRequest = (req) => { req.portosAuthContext = { enabled: false }; };
    expect((await request(app).patch(url).send({ ...body, reviewer: { kind: 'human' } })).status).toBe(400);
    const { assertMusicVideoSceneReview } = await import('../services/musicVideo/production/productionReviewService.js');
    // The director's own clip is never refused for a flagged defect; a production run's is until acknowledged.
    await expect(assertMusicVideoSceneReview({ projectId: project.id, sceneId: sceneA.sceneId }, 'video')).resolves.toBeUndefined();
    const runTag = { projectId: project.id, sceneId: sceneA.sceneId, productionRunId: 'run-example' };
    await expect(assertMusicVideoSceneReview(runTag, 'video')).rejects.toMatchObject({ code: 'MUSIC_VIDEO_RENDER_QUALITY_REQUIRED' });
    const response = await request(app).patch(url).send(body);
    expect(response.status).toBe(200);
    expect(response.body.takes[0].renderQualityAcknowledgement).toMatchObject({ ...body.acknowledgeRenderQuality, reviewer: { kind: 'local' } });
    // The defect refusal is gone; the run's independent storyboard approval gate remains.
    await expect(assertMusicVideoSceneReview(runTag, 'video')).rejects.toMatchObject({ code: 'MUSIC_VIDEO_APPROVAL_REQUIRED' });
    await projects.updateScene(project.id, sceneA.sceneId, { framePrompt: 'Another composition' });
    expect((await request(app).patch(url).send(body)).status).toBe(409);
  });

  // Uniquely catches a user-started check not saving its verdict on the take, or saving one for a shot edited mid-check.
  it('checks one frame take on request and refuses evidence for a shot edited during the check', async () => {
    seedImage('check.png');
    const added = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'check.png' });
    const url = `${base()}/scenes/${sceneA.sceneId}/takes/${added.body.take.takeId}/check`;
    const read = async () => (await request(app).get(base())).body;
    const before = await read();
    const checked = await request(app).post(url);
    expect(checked.status).toBe(200);
    expect(checked.body.takes[0].plateEvidence).toMatchObject({ assetId: 'check.png', verdict: 'fail' });
    // The reply's edit result is the saved verdict on the board the tab held, so the tab reads nothing more.
    expect(applyMusicVideoEdit(before, checked.body.edit)).toEqual(await read());
    expect(checked.body.takes[0].plateEvidence.runId).toMatch(/^manual-/);
    expect(plateCheck.reviewerAsked).toEqual({});

    // The project's chosen reviewer is the one asked for; null goes back to the default.
    expect((await request(app).patch(base()).send({ plateReviewer: { providerId: 'example-api', model: 'example-vision-model' } })).status).toBe(200);
    await request(app).post(url);
    expect(plateCheck.reviewerAsked).toEqual({ providerId: 'example-api', model: 'example-vision-model' });
    expect((await request(app).patch(base()).send({ plateReviewer: null })).status).toBe(200);
    await request(app).post(url);
    expect(plateCheck.reviewerAsked).toEqual({});

    plateCheck.duringReview = () => projects.updateScene(project.id, sceneA.sceneId, { framePrompt: 'Another composition' });
    expect((await request(app).post(url)).status).toBe(409);
    expect((await reload()).scenes[0].takes[0].plateEvidence.basis).toBe(checked.body.takes[0].plateEvidence.basis);
  });

  // Uniquely catches a camera-rule edit accepting evidence from the prior requirements.
  it('refuses plate evidence when the selected camera rule changes while inspection runs', async () => {
    seedImage('camera-check.png');
    const added = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'camera-check.png' });
    await projects.updateProject(project.id, { cameras: [{ id: 'snap', name: 'Snapshot', kind: 'observer', rule: 'Nobody looks at it.' }] });
    await projects.updateScene(project.id, sceneA.sceneId, { shotSheet: { cameraId: 'snap' } });
    const url = `${base()}/scenes/${sceneA.sceneId}/takes/${added.body.take.takeId}/check`;
    expect((await request(app).post(url)).status).toBe(200);
    plateCheck.duringReview = () => projects.updateProject(project.id, { cameras: [{ id: 'snap', name: 'Snapshot', kind: 'observer', rule: 'Look into the lens.' }] });
    const refused = await request(app).post(url);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('MUSIC_VIDEO_REVIEW_STALE');
  });

  // Uniquely catches an end-frame check judged against the start prompt, or its verdict landing on the start take.
  it('checks an end-frame take against the end-frame prompt and records the verdict on that take', async () => {
    seedImage('end.png');
    await projects.updateScene(project.id, sceneA.sceneId, { endFramePrompt: 'Door shut on the lighthouse' });
    const added = await addTake(sceneA.sceneId, { kind: 'endImage', assetId: 'end.png' });
    const url = `${base()}/scenes/${sceneA.sceneId}/takes/${added.body.take.takeId}/check`;
    const checked = await request(app).post(url);
    expect(checked.status).toBe(200);
    expect(plateCheck.asked).toEqual({ prompt: 'Door shut on the lighthouse', frameRole: 'end' });
    const endTake = checked.body.takes.find((take) => take.kind === 'endImage');
    expect(endTake.plateEvidence).toMatchObject({ assetId: 'end.png', verdict: 'fail' });
    expect(endTake.plateEvidence.checks.find((check) => check.id === 'plate-prompt').requirement).toBe('Matches the saved still prompt: Door shut on the lighthouse');

    plateCheck.duringReview = () => projects.updateScene(project.id, sceneA.sceneId, { framePrompt: 'Another composition' });
    expect((await request(app).post(url)).status).toBe(200);
    plateCheck.duringReview = () => projects.updateScene(project.id, sceneA.sceneId, { endFramePrompt: 'A different ending' });
    expect((await request(app).post(url)).status).toBe(409);
  });

  it('rejecting the selected take clears the slot so the next take fills it', async () => {
    seedImage('a.png');
    seedImage('b.png');
    const a = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'a.png' });
    await request(app).patch(`${base()}/scenes/${sceneA.sceneId}/takes/${a.body.take.takeId}`).send({ status: 'rejected' });
    expect((await reload()).scenes[0].referenceImageId).toBeNull();
    const b = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'b.png' });
    expect(b.body.scene.referenceImageId).toBe('b.png');
  });

  it('refuses a take whose asset is not in the media library, or that names a path', async () => {
    const missing = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'nope.png' });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('TAKE_ASSET_NOT_FOUND');
    const traversal = await addTake(sceneA.sceneId, { kind: 'image', assetId: '../settings.png' });
    expect(traversal.status).toBe(400);
    const clip = await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-9' });
    expect(clip.status).toBe(400);
    seedVideoHistory([{ id: 'clip-9', filename: 'clip-9.mp4' }]);
    const ok = await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-9' });
    expect(ok.status).toBe(201);
    expect(ok.body.scene.videoHistoryId).toBe('clip-9');
    expect((await reload()).scenes[0].takes.map((t) => t.kind)).toEqual(['video']);
  });

  it('materializes a pre-takes selection as a legacy take instead of losing it', async () => {
    // A pre-#8965 scene: a selected frame with no takes list at all.
    seedImage('legacy.png');
    await projects.updateScene(project.id, sceneB.sceneId, { referenceImageId: 'legacy.png' });
    rmSync(join(ROOT(), 'images', 'legacy.png')); // legacy records may outlive their bytes
    const raw = await reload();
    // updateScene records the slot as a take; strip it to model an old record.
    const { mergeProjectsFromSync } = projects;
    await mergeProjectsFromSync([{
      ...raw,
      updatedAt: new Date(Date.now() + 1000).toISOString(),
      scenes: raw.scenes.map((s) => (s.sceneId === sceneB.sceneId ? { ...s, takes: undefined } : s)),
    }]);
    seedImage('fresh.png');
    const added = await addTake(sceneB.sceneId, { kind: 'image', assetId: 'fresh.png' });
    expect(added.body.scene.referenceImageId).toBe('legacy.png');
    expect(added.body.scene.takes.map((t) => [t.assetId, t.source])).toEqual([
      ['legacy.png', 'legacy'],
      ['fresh.png', 'imported'],
    ]);
  });
});

describe('moving takes between shots', () => {
  const move = (sceneId, takeId, toSceneId) => request(app).post(`${base()}/scenes/${sceneId}/takes/${takeId}/move`).send({ toSceneId });

  it("moves a rejected clip take with its status and note, leaving the target's selection alone", async () => {
    seedVideoHistory([{ id: 'clip-kept' }, { id: 'clip-moved' }, { id: 'clip-b' }]);
    await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-kept' });
    const spare = await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-moved' });
    await request(app).patch(`${base()}/scenes/${sceneA.sceneId}/takes/${spare.body.take.takeId}`).send({ status: 'rejected', note: 'fits the waves shot' });
    await addTake(sceneB.sceneId, { kind: 'video', assetId: 'clip-b' });

    const moved = await move(sceneA.sceneId, spare.body.take.takeId, sceneB.sceneId);
    expect(moved.status).toBe(200);
    expect(moved.body.scene.takes.map((t) => t.assetId)).toEqual(['clip-kept']);
    expect(moved.body.target.videoHistoryId).toBe('clip-b');
    expect(moved.body.take).toMatchObject({ takeId: spare.body.take.takeId, status: 'rejected', note: 'fits the waves shot', movedFrom: { sceneId: sceneA.sceneId } });
    expect(moved.body.edit).toBeTruthy();

    const stored = await reload();
    const [a, b] = [sceneA, sceneB].map(({ sceneId }) => stored.scenes.find((s) => s.sceneId === sceneId));
    expect(a.videoHistoryId).toBe('clip-kept');
    expect(a.takes.map((t) => t.assetId)).toEqual(['clip-kept']);
    expect(b.videoHistoryId).toBe('clip-b');
    expect(b.takes.map((t) => [t.assetId, t.status])).toEqual([['clip-b', 'candidate'], ['clip-moved', 'rejected']]);

    // Using it on its new shot works as for any take, and restores it.
    const used = await request(app).post(`${base()}/scenes/${sceneB.sceneId}/takes/${spare.body.take.takeId}/select`).send({});
    expect(used.status).toBe(200);
    expect(used.body.videoHistoryId).toBe('clip-moved');
  });

  it('moves a frame take back and forth, and keeps one take when the target already holds that file', async () => {
    seedImage('a.png');
    seedImage('spare.png');
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'a.png' });
    const spare = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'spare.png' });
    expect((await move(sceneA.sceneId, spare.body.take.takeId, sceneB.sceneId)).body.target.referenceImageId ?? null).toBeNull();
    expect((await move(sceneB.sceneId, spare.body.take.takeId, sceneA.sceneId)).status).toBe(200);
    expect((await reload()).scenes.find((s) => s.sceneId === sceneA.sceneId).takes.map((t) => t.assetId)).toEqual(['a.png', 'spare.png']);

    const copy = await addTake(sceneB.sceneId, { kind: 'image', assetId: 'spare.png' });
    const merged = await move(sceneA.sceneId, spare.body.take.takeId, sceneB.sceneId);
    expect(merged.status).toBe(200);
    expect(merged.body.take.takeId).toBe(copy.body.take.takeId);
    const stored = await reload();
    expect(stored.scenes.find((s) => s.sceneId === sceneA.sceneId).takes.map((t) => t.assetId)).toEqual(['a.png']);
    expect(stored.scenes.find((s) => s.sceneId === sceneB.sceneId).takes.map((t) => t.assetId)).toEqual(['spare.png']);
  });

  it('refuses to move the take a shot is using, to the same shot, to a missing shot, or a missing take', async () => {
    seedImage('a.png');
    const inUse = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'a.png' });
    const busy = await move(sceneA.sceneId, inUse.body.take.takeId, sceneB.sceneId);
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('MUSIC_VIDEO_TAKE_IN_USE');
    expect((await move(sceneA.sceneId, inUse.body.take.takeId, sceneA.sceneId)).status).toBe(400);
    expect((await move(sceneA.sceneId, inUse.body.take.takeId, 'no-such-shot')).status).toBe(404);
    expect((await move(sceneA.sceneId, 'mvt-missing', sceneB.sceneId)).status).toBe(404);
    expect((await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/${inUse.body.take.takeId}/move`).send({})).status).toBe(400);
    expect((await reload()).scenes.find((s) => s.sceneId === sceneA.sceneId).referenceImageId).toBe('a.png');
  });
});

describe('external-asset handoff', () => {
  it('exports per-scene prompts + tags without machine-local settings, and imports tagged files back onto their exact scenes', async () => {
    seedImage('ref-mood.png');
    const patched = await request(app).patch(base()).send({
      concept: { style: 'grainy 16mm' },
      visualSpec: {
        palette: ['#112233', '#AABBCC'],
        cameraRules: 'locked-off wide shots',
        references: [{ imageId: 'ref-mood.png', role: 'mood', label: 'Harbor mood', condition: true }],
      },
      imageMode: 'local',
      imageModelId: 'example-model',
    });
    expect(patched.status).toBe(200);

    const exported = await request(app).get(`${base()}/handoff`);
    expect(exported.status).toBe(200);
    const manifest = exported.body;
    expect(manifest).toMatchObject({ format: 'portos.music-video.handoff', version: 1 });
    expect(JSON.stringify(manifest)).not.toMatch(/imageModelId|example-model|videoSettings|\/Users\//);
    expect(manifest.visualSpec.references[0]).toMatchObject({ filename: 'ref-mood.png', condition: true });
    const [tagA, tagB] = manifest.scenes.map((s) => s.fileTag);
    expect(manifest.scenes[0].framePrompt).toBe('lighthouse still, grainy 16mm, color palette #112233 #aabbcc; camera: locked-off wide shots');
    expect(manifest.scenes[0].referenceFiles).toEqual(['ref-mood.png']);

    // Reorder between export and import: the tag's order prefix is cosmetic.
    const reordered = await request(app).post(`${base()}/scenes/reorder`).send({ sceneIds: [sceneB.sceneId, sceneA.sceneId] });
    expect(reordered.status).toBe(200);

    // The files come back through the gallery upload route (seeded here) under
    // new basenames; only the ORIGINAL names carry the tags.
    seedImage('upload-0001.png');
    seedImage('upload-0002.png');
    seedImage('upload-0003.png');
    const imported = await request(app).post(`${base()}/handoff/import`).send({
      provider: 'midjourney',
      items: [
        { kind: 'image', assetId: 'upload-0001.png', originalName: `user_${tagA}_harbor_v1.png` },
        { kind: 'image', assetId: 'upload-0002.png', originalName: `${tagB.toLowerCase()}-waves.png` },
        { kind: 'image', assetId: 'upload-0003.png', originalName: 'untagged.png' },
        { kind: 'image', assetId: 'upload-9999.png', originalName: `${tagA}-missing.png` },
      ],
    });
    expect(imported.status).toBe(200);
    expect(imported.body.imported.map((i) => [i.sceneId, i.assetId])).toEqual([
      [sceneA.sceneId, 'upload-0001.png'],
      [sceneB.sceneId, 'upload-0002.png'],
    ]);
    expect(imported.body.skipped.map((s) => [s.assetId, s.reason])).toEqual([
      ['upload-0003.png', 'no-matching-scene'],
      ['upload-9999.png', 'asset-not-found'],
    ]);

    const stored = await reload();
    const a = stored.scenes.find((s) => s.sceneId === sceneA.sceneId);
    expect(a.takes[0]).toMatchObject({
      assetId: 'upload-0001.png', source: 'imported', provider: 'midjourney', originalName: `user_${tagA}_harbor_v1.png`,
    });
    expect(a.referenceImageId).toBe('upload-0001.png');
  });

  it('serves a downloadable ZIP bundle carrying the manifest plus its reference images', async () => {
    seedImage('ref-mood.png');
    const patched = await request(app).patch(base()).send({
      visualSpec: { references: [{ imageId: 'ref-mood.png', role: 'mood', condition: false }] },
    });
    expect(patched.status).toBe(200);

    const res = await request(app).get(`${base()}/handoff/bundle`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/zip');
    expect(res.headers['content-disposition']).toMatch(/attachment; filename=".*\.zip"/);
    // The fetch-based test harness reads the body as text — real ZIP-content
    // assertions (missing-file reporting, per-entry bytes) live in the real
    // file-store service test (handoff.test.js `buildHandoffBundle`); this
    // route test only proves the wiring returns a non-empty ZIP-signed body.
    expect(res.text.slice(0, 2)).toBe('PK');
    expect(res.text.length).toBeGreaterThan(0);
  });

  it('round-trips a short hand-authored scene id through its file tag', async () => {
    const raw = await reload();
    await projects.mergeProjectsFromSync([{
      ...raw,
      updatedAt: new Date(Date.now() + 1000).toISOString(),
      scenes: [{ ...raw.scenes[0], sceneId: 'intro' }],
    }]);
    const { body: manifest } = await request(app).get(`${base()}/handoff`);
    expect(manifest.scenes[0].fileTag).toBe('S01-intro');
    seedImage('upload-short.png');
    const imported = await request(app).post(`${base()}/handoff/import`).send({
      provider: 'external',
      items: [{ kind: 'image', assetId: 'upload-short.png', originalName: 'S01-intro final.png' }],
    });
    expect(imported.body.imported.map((i) => i.sceneId)).toEqual(['intro']);
  });
});

describe('swapping a shot from unused takes', () => {
  // Uniquely catches a cut shot's takes vanishing from the picker, a clip losing its still, and a frame placed on a shot dropping out of every other shot's picker.
  it('lists every still and clip with the shots using it, keeps a cut shot\'s takes on the floor, and puts a still with its clip on a shot', async () => {
    for (const name of ['a-1.png', 'a-2.png', 'b-1.png', 'b-2.png']) seedImage(name);
    seedVideoHistory([{ id: 'clip-b2', prompt: 'waves in slow motion' }, { id: 'clip-a1' }, { id: 'clip-a1-trim' }]);
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'a-1.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'a-2.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-a1', source: 'generated', sourceImageId: 'a-1.png' });
    await addTake(sceneB.sceneId, { kind: 'image', assetId: 'b-1.png', source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'image', assetId: 'b-2.png', source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'video', assetId: 'clip-b2', source: 'generated', sourceImageId: 'b-2.png' });
    const pool = async () => (await request(app).get(`${base()}/media-pool`)).body.items;
    const inUse = async () => (await pool()).filter((item) => item.inUseBy.length).map((item) => item.assetId).sort();

    // Everything is offered, each naming the shot that holds it; selected stills and clips name the shots using them.
    expect((await pool()).map((item) => [item.kind, item.assetId, item.sceneId, item.inUseBy]).sort()).toEqual([
      ['image', 'a-1.png', sceneA.sceneId, [sceneA.sceneId]], ['image', 'a-2.png', sceneA.sceneId, []],
      ['image', 'b-1.png', sceneB.sceneId, [sceneB.sceneId]], ['image', 'b-2.png', sceneB.sceneId, []],
      ['video', 'clip-a1', sceneA.sceneId, [sceneA.sceneId]], ['video', 'clip-b2', sceneB.sceneId, []],
    ]);

    // Cutting shot B leaves its takes on the floor, the clip still paired with the still it was rendered from.
    await request(app).delete(`${base()}/scenes/${sceneB.sceneId}`);
    const floor = await pool();
    expect(floor.filter((item) => !item.sceneId).map((item) => item.assetId).sort()).toEqual(['b-1.png', 'b-2.png', 'clip-b2']);
    expect(floor.find((item) => item.assetId === 'b-2.png').clipIds).toEqual(['clip-b2']);
    const { getCollection, musicVideoCollectionId } = await import('../services/mediaCollections.js');
    expect((await getCollection(musicVideoCollectionId(project.id))).items).toHaveLength(6);

    const used = await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/use`).send({ kind: 'image', assetId: 'b-2.png', withAssetId: 'clip-b2' });
    expect(used.status).toBe(200);
    expect(used.body.scene).toMatchObject({ referenceImageId: 'b-2.png', videoHistoryId: 'clip-b2' });
    expect(used.body.scene.takes.find((take) => take.assetId === 'clip-b2')).toMatchObject({ source: 'reused', sourceImageId: 'b-2.png' });
    expect(await inUse()).toEqual(['b-2.png', 'clip-b2']);

    // A clip cut from a later start frame ("Start clip here") lands as a trimmed take.
    const trimmed = await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-a1-trim', source: 'trimmed' });
    expect(trimmed.status).toBe(201);
    expect(trimmed.body.take).toMatchObject({ kind: 'video', assetId: 'clip-a1-trim', source: 'trimmed' });

    // Any still can become the shot's end frame, and stays listed as in use.
    const end = await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/use`).send({ kind: 'endImage', assetId: 'b-1.png' });
    expect(end.status).toBe(200);
    expect(end.body.scene).toMatchObject({ referenceImageId: 'b-2.png', endImageId: 'b-1.png' });
    expect(await inUse()).toEqual(['b-1.png', 'b-2.png', 'clip-b2']);

    expect((await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/use`).send({ kind: 'image', assetId: 'missing.png' })).status).toBe(400);
    expect((await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/use`).send({ kind: 'endImage', assetId: 'a-1.png', withAssetId: 'clip-a1' })).status).toBe(400);

    // Legacy video locks do not prevent changing the reference or discard its clip.
    await projects.mutateProjectRecord(project.id, (current) => ({ project: withLegacyLocks(current, sceneA.sceneId, 'clip-b2') }));
    const changed = await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/use`).send({ kind: 'image', assetId: 'a-1.png' });
    expect(changed.status).toBe(200);
    expect((await reload()).scenes.find((scene) => scene.sceneId === sceneA.sceneId)).toMatchObject({ referenceImageId: 'a-1.png', videoHistoryId: 'clip-b2' });
  });
});

describe('a swapped still brings its frame prompt', () => {
  // Uniquely catches a still placed from another shot or the floor leaving the start or end prompt describing the old picture, or carrying the look twice.
  it('sets the start or end frame prompt to the one the placed still was made from, without the project look', async () => {
    const prompts = {
      'diner.png': 'A neon diner at night, grainy 16mm\nShe enters from the left.',
      'smile.png': 'She smiles. Keep the reference image\'s composition, subject and framing; change only what this prompt describes.',
      'edit.png': 'Edit the reference image: remove the hand. Keep everything else exactly as it is.',
      'edit-refs.png': 'Edit the first reference image: remove the hand. Use the other reference images only as visual references for this change. Keep everything else exactly as it is.',
      'booth.png': 'An empty red booth, grainy 16mm',
    };
    for (const [name, prompt] of Object.entries(prompts)) {
      seedImage(name);
      writeFileSync(join(ROOT(), 'images', name.replace('.png', '.metadata.json')), JSON.stringify({ prompt }));
    }
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, concept: { ...current.concept, style: 'grainy 16mm' } } }));
    await addTake(sceneB.sceneId, { kind: 'image', assetId: 'booth.png', source: 'generated' });
    for (const name of ['diner.png', 'edit.png', 'edit-refs.png']) await addTake(sceneB.sceneId, { kind: 'image', assetId: name, source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'endImage', assetId: 'smile.png', source: 'generated' });
    // Cut shot B: its stills land on the floor, where only their image records still name a prompt.
    await request(app).delete(`${base()}/scenes/${sceneB.sceneId}`);
    const use = (body) => request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/use`).send(body);

    expect((await use({ kind: 'image', assetId: 'diner.png' })).body.scene.framePrompt).toBe('A neon diner at night');
    expect((await use({ kind: 'endImage', assetId: 'smile.png' })).body.scene).toMatchObject({ framePrompt: 'A neon diner at night', endFramePrompt: 'She smiles' });
    // A refined still's prompt is an edit instruction, not a frame: the shot keeps its prompt.
    expect((await use({ kind: 'image', assetId: 'edit.png' })).body.scene.framePrompt).toBe('A neon diner at night');
    // So is one made with more references, which leads with the first-reference form (#15982).
    expect((await use({ kind: 'image', assetId: 'edit-refs.png' })).body.scene.framePrompt).toBe('A neon diner at night');
    const booth = await use({ kind: 'image', assetId: 'booth.png' });
    expect(booth.body.scene.framePrompt).toBe('An empty red booth');
    expect(booth.body.scene.takes.find((take) => take.assetId === 'booth.png').prompt).toBe(prompts['booth.png']);
  });
});

describe("a shot's own still and the frame evidence its clips render from (#15982)", () => {
  const sceneOf = async () => (await reload()).scenes.find((scene) => scene.sceneId === sceneA.sceneId);
  const stateOf = (scene, assetId) => scene.takes.find((take) => take.assetId === assetId).dependencyState?.status;
  const review = (takeId, body) => request(app).patch(`${base()}/scenes/${sceneA.sceneId}/takes/${takeId}`).send(body);
  // The still's take carries the prompt it was rendered from, as a generated frame does.
  const shotWithClip = async () => {
    seedImage('own.png');
    seedVideoHistory([{ id: 'clip-own' }]);
    const still = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'own.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-own', source: 'generated', sourceImageId: 'own.png' });
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, scenes: current.scenes.map((scene) => (scene.sceneId === sceneA.sceneId
      ? { ...scene, takes: scene.takes.map((take) => (take.assetId === 'own.png' ? { ...take, prompt: 'A different lighthouse at dusk' } : take)) } : scene)) } }));
    return still.body.take;
  };

  // Uniquely catches pairing a clip with the shot's own still rewriting the shot's prompt, which stales that still and its clip.
  it("keeps the prompt when the shot's own selected still is placed with a clip", async () => {
    await shotWithClip();
    const placed = await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/use`).send({ kind: 'video', assetId: 'clip-own', withAssetId: 'own.png' });
    expect(placed.status).toBe(200);
    const scene = await sceneOf();
    expect(scene.framePrompt).toBe('lighthouse still');
    expect([stateOf(scene, 'own.png'), stateOf(scene, 'clip-own')]).toEqual(['current', 'current']);
  });

  // Uniquely catches a confirmation that leaves the still or its clip stale, or that accepts a clip or an unselected frame.
  it('confirms the selected still against the edited shot, which makes its clip current again', async () => {
    const still = await shotWithClip();
    await projects.updateScene(project.id, sceneA.sceneId, { framePrompt: 'The lighthouse still, described as it was drawn' });
    let scene = await sceneOf();
    expect([stateOf(scene, 'own.png'), stateOf(scene, 'clip-own')]).toEqual(['stale', 'stale']);
    const clip = scene.takes.find((take) => take.assetId === 'clip-own');
    race.onRequest = (req) => { req.portosAuthContext = { enabled: false }; };
    expect((await review(clip.takeId, { confirmFrame: true })).status).toBe(400);
    const confirmed = await review(still.takeId, { confirmFrame: true });
    expect(confirmed.status).toBe(200);
    // The board applies this reply: the first press must already show the frame cleared (#16274).
    expect([stateOf(confirmed.body, 'own.png'), stateOf(confirmed.body, 'clip-own')]).toEqual(['current', 'current']);
    scene = await sceneOf();
    expect([stateOf(scene, 'own.png'), stateOf(scene, 'clip-own')]).toEqual(['current', 'current']);
    expect(scene.takes.find((take) => take.assetId === 'own.png').frameConfirmation).toMatchObject({ reviewer: { kind: 'local' } });
    seedImage('other.png');
    const other = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'other.png', source: 'generated' });
    expect((await review(other.body.take.takeId, { confirmFrame: true })).status).toBe(409);
  });
});

describe('shots rendered from an older character reference (#16473)', () => {
  const ADA = { id: 'cs-protagonist', kind: 'character', role: 'protagonist', name: 'Ada' };
  const sheet = (imageId) => ({ id: 'mvr-cs-character', imageId, role: 'character', label: 'Ada — character sheet', condition: true, use: 'reference' });
  // What a frame submit records when it sent Ada's sheet (or, with null, no character reference at all).
  const sentWith = (imageId) => ({ ingredientId: null, guides: [], sheets: imageId ? [{ id: 'mvr-cs-character', imageId }] : [],
    characters: imageId ? [{ id: 'mvr-cs-character', imageId }] : [] });
  const setCast = (references, images = {}) => projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
    concept: { ...current.concept, subjects: [ADA] },
    castAndSets: { status: 'approved', direction: { protagonist: { name: 'Ada' } }, images },
    visualSpec: { ...current.visualSpec, references } } }));
  const editScene = (sceneId, change) => projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
    scenes: current.scenes.map((scene) => (scene.sceneId === sceneId ? change(scene) : scene)) } }));
  const read = async () => (await request(app).get(base())).body;
  const takeIn = (body, sceneId, assetId) => body.scenes.find((scene) => scene.sceneId === sceneId).takes.find((take) => take.assetId === assetId);
  const warningOf = (body, sceneId, assetId) => takeIn(body, sceneId, assetId).characterReferenceState || null;
  const review = (sceneId, takeId, body) => request(app).patch(`${base()}/scenes/${sceneId}/takes/${takeId}`).send(body);

  // Shot A shows Ada; shot B's sheet lists nobody.
  beforeEach(async () => {
    await editScene(sceneA.sceneId, (scene) => ({ ...scene, framePrompt: 'Ada stands by the window' }));
  });
  const twoShots = async () => {
    for (const name of ['a-frame.png', 'b-frame.png']) seedImage(name);
    seedVideoHistory([{ id: 'clip-a' }]);
    await editScene(sceneB.sceneId, (scene) => ({ ...scene, shotSheet: { characters: [] } }));
    await setCast([sheet('ada-v1.png')]);
    const frame = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'a-frame.png', source: 'generated', castInputs: sentWith('ada-v1.png') });
    await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-a', source: 'generated', sourceImageId: 'a-frame.png' });
    await addTake(sceneB.sceneId, { kind: 'image', assetId: 'b-frame.png', source: 'generated', castInputs: sentWith('ada-v1.png') });
    return frame.body.take;
  };

  // Uniquely catches a replaced sheet leaving shots unflagged, flagging a shot without characters or one rendered
  // from the current sheet, a clip not inheriting its frame's warning, or the warning blocking anything.
  it('flags the frame and its clip after the sheet is replaced, never a shot without characters, and never as a gate', async () => {
    await twoShots();
    let body = await read();
    expect([warningOf(body, sceneA.sceneId, 'a-frame.png'), warningOf(body, sceneA.sceneId, 'clip-a'), warningOf(body, sceneB.sceneId, 'b-frame.png')])
      .toEqual([null, null, null]);
    expect(body.productionReadiness.storyboard.adviceItems).toEqual([]);

    await setCast([sheet('ada-v2.png')]);
    body = await read();
    expect(warningOf(body, sceneA.sceneId, 'a-frame.png')).toMatchObject({ code: 'character-reference-changed',
      characters: [{ subjectId: 'cs-protagonist', name: 'Ada' }], reasons: ['Character reference changed after this render: Ada'] });
    expect(warningOf(body, sceneA.sceneId, 'clip-a')).toMatchObject({ code: 'character-reference-changed', inherited: true });
    expect(warningOf(body, sceneB.sceneId, 'b-frame.png')).toBeNull();
    // The same list an agent reads: one advice item per shot, by code, and never a readiness problem.
    const { storyboard } = body.productionReadiness;
    expect(storyboard.adviceItems).toEqual([expect.objectContaining({ code: 'character-reference-changed', sceneId: sceneA.sceneId })]);
    expect(storyboard.problemItems.some((item) => item.code === 'character-reference-changed')).toBe(false);
    // A warning, not a gate: the frame and its clip stay current, so selection and renders are unaffected.
    expect([takeIn(body, sceneA.sceneId, 'a-frame.png').dependencyState?.status, takeIn(body, sceneA.sceneId, 'clip-a').dependencyState?.status])
      .not.toContain('stale');
  });

  // Uniquely catches a reference added for a character the frame had no reference for leaving it unflagged.
  it('flags a frame rendered with no reference once its character gets one', async () => {
    seedImage('a-frame.png');
    await setCast([]);
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'a-frame.png', source: 'generated', castInputs: sentWith(null) });
    expect(warningOf(await read(), sceneA.sceneId, 'a-frame.png')).toBeNull();
    await setCast([sheet('ada-v1.png')]);
    expect(warningOf(await read(), sceneA.sceneId, 'a-frame.png')).toMatchObject({ code: 'character-reference-changed' });
  });

  // Uniquely catches a take with no recorded inputs being flagged without a recorded change time, or a newer take being flagged.
  it('falls back to the sheet image time for a frame that recorded no inputs, and only when that time is known', async () => {
    for (const name of ['old.png', 'new.png']) seedImage(name);
    const sheetAt = '2026-06-01T00:00:00.000Z';
    await setCast([sheet('ada-v1.png')]);
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'old.png', source: 'generated' });
    const newer = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'new.png', source: 'generated' });
    await editScene(sceneA.sceneId, (scene) => ({ ...scene, takes: scene.takes.map((take) => ({ ...take,
      createdAt: take.assetId === 'old.png' ? '2026-05-01T00:00:00.000Z' : '2026-07-01T00:00:00.000Z' })) }));
    // The sheet's image time is not recorded: neither take can be judged, so neither is flagged.
    expect(warningOf(await read(), sceneA.sceneId, 'old.png')).toBeNull();
    await setCast([sheet('ada-v1.png')], { character: { status: 'done', imageId: 'ada-v1.png', updatedAt: sheetAt } });
    expect(warningOf(await read(), sceneA.sceneId, 'old.png')).toMatchObject({ code: 'character-reference-changed' });
    expect((await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/${newer.body.take.takeId}/select`)).status).toBe(200);
    expect(warningOf(await read(), sceneA.sceneId, 'new.png')).toBeNull();
  });

  // Uniquely catches "Still matches" not surviving a reload, accepting a stale revision, or silencing a later change.
  it('keeps a "Still matches" for the reference it accepted, and warns again when that reference changes', async () => {
    const frame = await twoShots();
    await setCast([sheet('ada-v2.png')]);
    const { revision } = warningOf(await read(), sceneA.sceneId, 'a-frame.png');
    race.onRequest = (req) => { req.portosAuthContext = { enabled: false }; };
    expect((await review(sceneA.sceneId, frame.takeId, { acceptCharacterReferences: { revision: 'an-older-revision' } })).status).toBe(409);
    const accepted = await review(sceneA.sceneId, frame.takeId, { acceptCharacterReferences: { revision } });
    expect(accepted.status).toBe(200);
    // The reply is what the board shows: the first press already clears the frame and the clip made from it.
    const replied = (assetId) => accepted.body.takes.find((take) => take.assetId === assetId).characterReferenceState || null;
    expect([replied('a-frame.png'), replied('clip-a')]).toEqual([null, null]);
    const body = await read();
    expect([warningOf(body, sceneA.sceneId, 'a-frame.png'), warningOf(body, sceneA.sceneId, 'clip-a')]).toEqual([null, null]);
    expect(takeIn(body, sceneA.sceneId, 'a-frame.png').characterReferenceAcceptance).toMatchObject({ revision, reviewer: { kind: 'local' } });
    expect(body.productionReadiness.storyboard.adviceItems).toEqual([]);

    await setCast([sheet('ada-v3.png')]);
    expect(warningOf(await read(), sceneA.sceneId, 'a-frame.png')).toMatchObject({ code: 'character-reference-changed' });
  });
});

describe('a director can change legacy locked shots', () => {
  it('selects a new still and edits its prompt without losing the selected clip or prior takes', async () => {
    for (const name of ['a-1.png', 'a-2.png', 'floor.png']) seedImage(name);
    seedVideoHistory([{ id: 'clip-a1' }]);
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'a-1.png', source: 'generated' });
    const second = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'a-2.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-a1', source: 'generated', sourceImageId: 'a-1.png' });
    await addTake(sceneB.sceneId, { kind: 'image', assetId: 'floor.png', source: 'generated' });
    await request(app).delete(`${base()}/scenes/${sceneB.sceneId}`);
    await projects.mutateProjectRecord(project.id, (current) => ({ project: withLegacyLocks(current, sceneA.sceneId, 'clip-a1') }));
    expect((await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/use`).send({ kind: 'image', assetId: 'floor.png' })).status).toBe(200);
    expect((await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/${second.body.take.takeId}/select`)).status).toBe(200);
    expect((await request(app).patch(`${base()}/scenes/${sceneA.sceneId}`).send({ prompt: 'Slow push toward the reel' })).status).toBe(200);
    const updated = (await reload()).scenes.find(scene => scene.sceneId === sceneA.sceneId);
    expect(updated).toMatchObject({ referenceImageId: 'a-2.png', videoHistoryId: 'clip-a1', prompt: 'Slow push toward the reel' });
    expect(updated.takes.map(take => take.assetId)).toEqual(expect.arrayContaining(['a-1.png', 'a-2.png', 'floor.png', 'clip-a1']));
  });
});

describe('renders made for a video with no shot', () => {
  it('backfills a legacy clip once and skips the history write queue on subsequent pool reads', async () => {
    const { loadHistory, mutateVideoHistory } = await import('../services/videoGen/history.js');
    seedVideoHistory([{ id: 'legacy-clip', prompt: 'Slow push to the lighthouse' }]);
    expect((await addTake(sceneA.sceneId, { kind: 'video', assetId: 'legacy-clip' })).status).toBe(201);
    // Simulate a pre-stamp project whose take already exists on the board.
    seedVideoHistory([{ id: 'legacy-clip', prompt: 'Slow push to the lighthouse' }]);
    mutateVideoHistory.mockClear();
    const readPool = () => request(app).get(`${base()}/media-pool`);
    expect((await readPool()).body.items).toEqual([expect.objectContaining({ assetId: 'legacy-clip' })]);
    expect(mutateVideoHistory).toHaveBeenCalledTimes(1);
    expect(await loadHistory()).toEqual([expect.objectContaining({ musicVideo: expect.objectContaining({ projectId: project.id }) })]);

    mutateVideoHistory.mockClear();
    expect((await readPool()).body.items).toEqual([expect.objectContaining({ assetId: 'legacy-clip' })]);
    expect(mutateVideoHistory).not.toHaveBeenCalled();
  });

  // Uniquely catches a sheet, test or Video Gen render for the video (no shot keeps it) missing from its collection and the picker.
  it('files completed renders naming the video, and clips stamped with it, into its collection', async () => {
    const { mediaJobEvents } = await import('../services/mediaJobQueue/index.js');
    const hook = await import('../services/musicVideoCollectionHook.js');
    const { setIo } = await import('../services/socketIo.js');
    const { getCollection, musicVideoCollectionId } = await import('../services/mediaCollections.js');
    const filed = async () => (await getCollection(musicVideoCollectionId(project.id))).items.map((item) => `${item.kind}:${item.ref}`).sort();
    const announced = [];
    const emit = vi.fn((event) => {
      if (event === 'music-video:media-pool:changed') announced.push(filed());
    });
    const to = vi.fn(() => ({ emit }));
    setIo({ to });
    hook.__testing.reset();
    hook.initMusicVideoCollectionHook();
    try {
      seedImage('sheet.png');
      seedImage('frame.png');
      seedVideoHistory([{ id: 'test-clip' }, { id: 'trimmed-copy', musicVideo: { projectId: project.id, sceneId: null } }, { id: 'other-clip' }]);
      mediaJobEvents.emit('completed', { kind: 'image', id: 'job-sheet', params: { musicVideo: { projectId: project.id, castAndSets: { key: 'cast:lead' } } }, result: { filename: 'sheet.png' } });
      await hook.__testing.drain();
      expect(await Promise.all(announced)).toEqual([['image:sheet.png']]);
      mediaJobEvents.emit('completed', { kind: 'video', id: 'test-clip', params: { musicVideoProjectId: project.id, sourceImagePath: '/abs/images/frame.png' }, result: { generationId: 'test-clip' } });
      mediaJobEvents.emit('completed', { kind: 'video', id: 'other-clip', params: {}, result: { generationId: 'other-clip' } });
      mediaJobEvents.emit('completed', { kind: 'image', id: 'job-gone', params: { musicVideoProjectId: 'mv-missing' }, result: { filename: 'frame.png' } });
      await hook.__testing.drain();
    } finally {
      hook.__testing.reset();
      setIo(null);
    }

    expect(to).toHaveBeenCalledWith('operator-sockets');
    const changes = emit.mock.calls.filter(([event]) => event === 'music-video:media-pool:changed');
    const change = ['music-video:media-pool:changed', { projectId: project.id }];
    expect(changes).toEqual([change, change]);
    expect(await Promise.all(announced)).toEqual([['image:sheet.png'], ['image:sheet.png', 'video:test-clip']]);
    expect(await filed()).toEqual(['image:sheet.png', 'video:test-clip']);

    const pool = (await request(app).get(`${base()}/media-pool`)).body.items;
    expect(await filed()).toEqual(['image:sheet.png', 'video:test-clip', 'video:trimmed-copy']);
    expect(pool.find((item) => item.assetId === 'test-clip')).toMatchObject({ kind: 'video', sceneId: null, sourceImageId: 'frame.png' });
  });
});

describe('Swap\'s prompt search', () => {
  // Uniquely catches a still on the floor (no take left to carry its prompt) or a clip missing from a search for words in its prompt.
  it('matches every word against each file\'s own prompt, ignoring case', async () => {
    for (const name of ['falcon.png', 'street.png']) seedImage(name);
    writeFileSync(join(ROOT(), 'images', 'falcon.metadata.json'), JSON.stringify({ prompt: 'A Falcon tattoo on her forearm, grainy 16mm' }));
    writeFileSync(join(ROOT(), 'images', 'street.metadata.json'), JSON.stringify({ prompt: 'A wet street at night' }));
    seedVideoHistory([{ id: 'falcon-clip', filename: 'falcon-clip.mp4', prompt: 'The falcon tattoo flexes as she grips the wheel' }]);
    await addTake(sceneB.sceneId, { kind: 'image', assetId: 'falcon.png', source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'image', assetId: 'street.png', source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'video', assetId: 'falcon-clip', source: 'generated' });
    // Cut shot B: its files land on the floor, where only the files themselves still name a prompt.
    await request(app).delete(`${base()}/scenes/${sceneB.sceneId}`);
    const { loadHistory, readHistorySnapshot } = await import('../services/videoGen/history.js');
    loadHistory.mockClear();
    readHistorySnapshot.mockClear();
    const search = (q) => request(app).get(`${base()}/media-pool/search?q=${encodeURIComponent(q)}`);
    expect((await search('FALCON tattoo')).body.items).toEqual(expect.arrayContaining([{ kind: 'image', assetId: 'falcon.png' }, { kind: 'video', assetId: 'falcon-clip' }]));
    expect(readHistorySnapshot).toHaveBeenCalledTimes(1);
    expect(loadHistory).not.toHaveBeenCalled();
    expect((await search('falcon street')).body.items).toEqual([]);
    expect((await search('')).status).toBe(400);
  });
});

describe('the shot asset manager', () => {
  it('keeps later mark and take decisions when Undo no longer matches its own result', async () => {
    for (const name of ['first.png', 'fallback.png', 'newer.png']) seedImage(name);
    const first = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'first.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'fallback.png', source: 'generated' });
    const mark = (body) => request(app).patch(`${base()}/media-pool/marks`).send({ items: [{ kind: 'image', assetId: 'first.png' }], ...body });
    const bad = await mark({ mark: 'bad' });
    expect(bad.body.scenes[0].referenceImageId).toBe('fallback.png');
    const newer = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'newer.png', source: 'generated' });
    const select = (takeId, body = {}) => request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/${takeId}/select`).send(body);
    await select(newer.body.take.takeId);
    await mark({ mark: 'ingredient' });
    const markConflict = await mark({ mark: null, expectedMark: 'bad' });
    expect(markConflict.status).toBe(409);
    expect(markConflict.body.code).toBe('MUSIC_VIDEO_UNDO_CONFLICT');
    const selectionConflict = await select(first.body.take.takeId, { expectedSelectedAssetId: 'fallback.png' });
    expect(selectionConflict.status).toBe(409);
    expect(selectionConflict.body.code).toBe('MUSIC_VIDEO_UNDO_CONFLICT');
    const kept = await reload();
    expect(kept.assetMarks['image:first.png']).toBe('ingredient');
    expect(kept.scenes.find((scene) => scene.sceneId === sceneA.sceneId).referenceImageId).toBe('newer.png');
    expect((await select(first.body.take.takeId, { expectedSelectedAssetId: 'newer.png' })).status).toBe(200);
    expect((await mark({ mark: null, expectedMark: 'ingredient' })).status).toBe(200);
    expect((await select(first.body.take.takeId, { expectedSelectedAssetId: 42 })).status).toBe(400);
  });

  it('reconciles a clip after a bad start frame falls back, and flags an unmatched clip until a compatible choice returns', async () => {
    for (const name of ['start-a.png', 'start-b.png', 'start-c.png']) seedImage(name);
    seedVideoHistory([{ id: 'clip-a' }, { id: 'clip-b' }]);
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'start-a.png', source: 'generated' });
    const b = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'start-b.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-a', source: 'generated', sourceImageId: 'start-a.png' });
    await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-b', source: 'generated', sourceImageId: 'start-b.png' });
    const mark = (assetId, value) => request(app).patch(`${base()}/media-pool/marks`).send({ items: [{ kind: 'image', assetId }], mark: value });
    const fallback = await mark('start-a.png', 'bad');
    expect(fallback.status).toBe(200);
    expect(fallback.body.scenes[0]).toMatchObject({ referenceImageId: 'start-b.png', videoHistoryId: 'clip-b' });
    expect(fallback.body.scenes[0].takes.find((take) => take.assetId === 'clip-a').status).toBe('candidate');
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'start-c.png', source: 'generated' });
    const unmatched = await mark('start-b.png', 'bad');
    expect(unmatched.body.scenes[0]).toMatchObject({ referenceImageId: 'start-c.png', videoHistoryId: 'clip-b', selectedTakeMarkedBad: true });
    expect(unmatched.body.changes).toContainEqual(expect.objectContaining({ slot: 'video', action: 'flagged', reason: 'clip-frame-mismatch' }));
    await mark('start-b.png', null);
    expect((await reload()).scenes.find((scene) => scene.sceneId === sceneA.sceneId).selectedTakeMarkedBad).toBe(true);
    const restored = await request(app).post(`${base()}/scenes/${sceneA.sceneId}/takes/${b.body.take.takeId}/select`).send({ expectedSelectedAssetId: 'start-c.png' });
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ referenceImageId: 'start-b.png', videoHistoryId: 'clip-b' });
    expect(restored.body.selectedTakeMarkedBad).toBeFalsy();
  });
  // Uniquely catches a take rejected from one shot reading as bad in Swap, where another shot may want it.
  it('lists a take rejected from its shot as not bad until the director marks it', async () => {
    for (const name of ['first.png', 'second.png']) seedImage(name);
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'first.png', source: 'generated' });
    const second = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'second.png', source: 'generated' });
    await request(app).patch(`${base()}/scenes/${sceneA.sceneId}/takes/${second.body.take.takeId}`).send({ status: 'rejected' });
    const listed = async () => (await request(app).get(`${base()}/media-pool`)).body.items.find((item) => item.assetId === 'second.png');
    expect(await listed()).toMatchObject({ takeStatus: 'rejected', mark: null });
    await request(app).patch(`${base()}/media-pool/marks`).send({ items: [{ kind: 'image', assetId: 'second.png' }], mark: 'bad' });
    expect((await listed()).mark).toBe('bad');
  });

  // Uniquely catches a Bad mark leaving the file offered as a candidate on shots, or clearing a shot's selection.
  it('rejects a bad file on every shot not using it, and keeps it where it is in use', async () => {
    for (const name of ['a-pick.png', 'spare.png']) seedImage(name);
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'a-pick.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'spare.png', source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'image', assetId: 'spare.png', source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'endImage', assetId: 'a-pick.png', source: 'generated' });
    const marked = await request(app).patch(`${base()}/media-pool/marks`).send({ items: [{ kind: 'image', assetId: 'spare.png' }, { kind: 'image', assetId: 'a-pick.png' }], mark: 'bad' });
    expect(marked.status).toBe(200);
    // A's unused spare is rejected; both shots return their newly flagged selected assets.
    expect(marked.body.scenes.map((scene) => scene.sceneId)).toEqual([sceneA.sceneId, sceneB.sceneId]);
    expect(marked.body.scenes.every((scene) => scene.selectedTakeMarkedBad)).toBe(true);
    const statuses = (scene) => Object.fromEntries(scene.takes.map((take) => [`${take.kind}:${take.assetId}`, take.status]));
    expect(statuses(marked.body.scenes[0])).toEqual({ 'image:a-pick.png': 'candidate', 'image:spare.png': 'rejected' });
    const saved = (await reload()).scenes;
    expect(statuses(saved.find((scene) => scene.sceneId === sceneB.sceneId))).toEqual({ 'image:spare.png': 'candidate', 'endImage:a-pick.png': 'candidate' });
    expect(saved.find((scene) => scene.sceneId === sceneA.sceneId).referenceImageId).toBe('a-pick.png');
  });

  // Uniquely catches marking a selected frame bad failing to fall back to the next good candidate take, or failing to reject the bad take.
  it('falls back to the next good take when a selected frame or clip is marked bad', async () => {
    for (const name of ['start-1.png', 'start-2.png', 'start-3.png']) seedImage(name);
    seedVideoHistory([
      { id: 'clip-1', filename: 'clip-1.mp4', musicVideo: { projectId: project.id, sceneId: sceneA.sceneId } },
      { id: 'clip-2', filename: 'clip-2.mp4', musicVideo: { projectId: project.id, sceneId: sceneA.sceneId } },
      { id: 'clip-other-frame', filename: 'clip-o.mp4', musicVideo: { projectId: project.id, sceneId: sceneA.sceneId } },
    ]);

    const firstFrame = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'start-1.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'start-2.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'start-3.png', source: 'generated' });

    const markRes = await request(app).patch(`${base()}/media-pool/marks`).send({
      items: [{ kind: 'image', assetId: 'start-1.png' }],
      mark: 'bad',
    });
    expect(markRes.status).toBe(200);
    expect(markRes.body.changes).toEqual([
      expect.objectContaining({
        sceneId: sceneA.sceneId,
        previousTakeId: firstFrame.body.take.takeId,
        slot: 'image',
        action: 'moved',
        fromAssetId: 'start-1.png',
        toAssetId: 'start-3.png',
      }),
    ]);

    const afterFrameFallback = (await reload()).scenes.find((s) => s.sceneId === sceneA.sceneId);
    expect(afterFrameFallback.referenceImageId).toBe('start-3.png');
    const badTake = afterFrameFallback.takes.find((t) => t.assetId === 'start-1.png');
    expect(badTake.status).toBe('rejected');

    const firstClip = await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-1', source: 'generated', sourceImageId: 'start-3.png' });
    await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-2', source: 'generated', sourceImageId: 'start-3.png' });
    await addTake(sceneA.sceneId, { kind: 'video', assetId: 'clip-other-frame', source: 'generated', sourceImageId: 'start-2.png' });

    const clipMarkRes = await request(app).patch(`${base()}/media-pool/marks`).send({
      items: [{ kind: 'video', assetId: 'clip-1' }],
      mark: 'bad',
    });
    expect(clipMarkRes.status).toBe(200);
    expect(clipMarkRes.body.changes).toEqual([
      expect.objectContaining({
        sceneId: sceneA.sceneId,
        previousTakeId: firstClip.body.take.takeId,
        slot: 'video',
        action: 'moved',
        fromAssetId: 'clip-1',
        toAssetId: 'clip-2',
      }),
    ]);
    const afterClipFallback = (await reload()).scenes.find((s) => s.sceneId === sceneA.sceneId);
    expect(afterClipFallback.videoHistoryId).toBe('clip-2');
    expect(afterClipFallback.takes.find((t) => t.assetId === 'clip-1').status).toBe('rejected');
  });

  // Uniquely catches a shot with no remaining good candidate takes clearing its selection instead of flagging selectedTakeMarkedBad and blocking readiness.
  it('flags a shot when no good candidate take remains, blocking production readiness', async () => {
    seedImage('only.png');
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'only.png', source: 'generated' });

    const markRes = await request(app).patch(`${base()}/media-pool/marks`).send({
      items: [{ kind: 'image', assetId: 'only.png' }],
      mark: 'bad',
    });
    expect(markRes.status).toBe(200);
    expect(markRes.body.changes).toEqual([
      expect.objectContaining({
        sceneId: sceneA.sceneId,
        previousTakeId: null,
        slot: 'image',
        action: 'flagged',
        fromAssetId: 'only.png',
        toAssetId: 'only.png',
      }),
    ]);

    const stored = await reload();
    const scene = stored.scenes.find((s) => s.sceneId === sceneA.sceneId);
    expect(scene.referenceImageId).toBe('only.png');
    expect(scene.selectedTakeMarkedBad).toBe(true);
    expect(markRes.body.scenes.find((entry) => entry.sceneId === sceneA.sceneId).selectedTakeMarkedBad).toBe(true);

    const { sceneRenderReady } = await import('../lib/musicVideo/musicVideoLayers.js');
    expect(sceneRenderReady(scene, { assetMarks: stored.assetMarks })).toBe(false);

    const { productionReadiness } = await import('../services/musicVideo/productionReview.js');
    const readiness = productionReadiness(stored);
    expect(readiness.selectedTakeMarkedBad).toBe(true);
    expect(readiness.storyboard.selectedTakeMarkedBad).toBe(true);
    // Advice only: a bad mark on a kept take never blocks approving the storyboard.
    expect(readiness.storyboard.problems.some((p) => p.includes('marked bad'))).toBe(false);

    const { summarizeMusicVideoProject } = await import('../lib/musicVideo/musicVideoSummary.js');
    expect(summarizeMusicVideoProject(stored).selectedTakeMarkedBad).toBe(true);
  });

  // Uniquely catches keepInUse: true not keeping the bad take selected or applying fallback when requested.
  it('respects keepInUse: true when marking bad, keeping the selection without fallback or flagging', async () => {
    for (const name of ['primary.png', 'backup.png']) seedImage(name);
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'primary.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'backup.png', source: 'generated' });

    const markRes = await request(app).patch(`${base()}/media-pool/marks`).send({
      items: [{ kind: 'image', assetId: 'primary.png' }],
      mark: 'bad',
      keepInUse: true,
    });
    expect(markRes.status).toBe(200);
    expect(markRes.body.changes).toEqual([]);
    const scene = (await reload()).scenes.find((s) => s.sceneId === sceneA.sceneId);
    expect(scene.referenceImageId).toBe('primary.png');
    expect(scene.selectedTakeMarkedBad).toBeFalsy();
    expect(scene.takes.find((t) => t.assetId === 'primary.png').status).toBe('candidate');
  });

  // Uniquely catches clearing a mark reverting a moved selection, or failing to clear selectedTakeMarkedBad.
  it('clears selectedTakeMarkedBad when unmarking if selections are clean, without reverting takes', async () => {
    seedImage('lone.png');
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'lone.png', source: 'generated' });
    await request(app).patch(`${base()}/media-pool/marks`).send({ items: [{ kind: 'image', assetId: 'lone.png' }], mark: 'bad' });
    expect((await reload()).scenes.find((s) => s.sceneId === sceneA.sceneId).selectedTakeMarkedBad).toBe(true);

    const unmark = await request(app).patch(`${base()}/media-pool/marks`).send({ items: [{ kind: 'image', assetId: 'lone.png' }], mark: null });
    expect(unmark.status).toBe(200);
    const scene = (await reload()).scenes.find((s) => s.sceneId === sceneA.sceneId);
    expect(scene.selectedTakeMarkedBad).toBeFalsy();
    expect(scene.referenceImageId).toBe('lone.png');
    expect(unmark.body.scenes.find((entry) => entry.sceneId === sceneA.sceneId).selectedTakeMarkedBad).toBeFalsy();
  });

  // Uniquely catches a deleted still or clip leaving a take, mark or collection row pointing at a file that is gone, and a shot's own still being deletable.
  it('marks unused assets, refuses a shot\'s own, and forgets deleted ones everywhere', async () => {
    for (const name of ['keep.png', 'bad.png', 'used.png', 'b-used.png']) seedImage(name);
    seedVideoHistory([{ id: 'b-clip', filename: 'b-clip.mp4' }, { id: 'bad-clip', filename: 'bad-clip.mp4' }]);
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'used.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'keep.png', source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'image', assetId: 'b-used.png', source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'image', assetId: 'bad.png', source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'video', assetId: 'b-clip', source: 'generated' });
    await addTake(sceneB.sceneId, { kind: 'video', assetId: 'bad-clip', source: 'generated' });
    const marks = (items, mark) => request(app).patch(`${base()}/media-pool/marks`).send({ items, mark });

    expect((await marks([{ kind: 'image', assetId: 'keep.png' }], 'ingredient')).body.assetMarks).toEqual({ 'image:keep.png': 'ingredient' });
    await marks([{ kind: 'image', assetId: 'bad.png' }], 'bad');
    const pool = (await request(app).get(`${base()}/media-pool`)).body.items;
    expect(pool.find((item) => item.assetId === 'keep.png').mark).toBe('ingredient');

    const refused = await request(app).post(`${base()}/media-pool/delete`).send({ items: [{ kind: 'image', assetId: 'used.png' }] });
    expect(refused.status).toBe(409);
    // Nor a still another video's shot uses, though it sits in this video's collection.
    seedImage('shared.png');
    const other = await projects.createProject({ name: 'Second Video' });
    const { scenes: [otherScene] } = await projects.addProjectScenes(other.id, [{ prompt: 'an empty stage' }]);
    await request(app).post(`/api/music-video/${other.id}/scenes/${otherScene.sceneId}/takes`).send({ kind: 'image', assetId: 'shared.png', source: 'generated' });
    const { fileMusicVideoMedia } = await import('../services/musicVideo/mediaPool.js');
    await fileMusicVideoMedia(await reload(), [{ kind: 'image', ref: 'shared.png' }]);
    expect((await request(app).post(`${base()}/media-pool/delete`).send({ items: [{ kind: 'image', assetId: 'shared.png' }] })).status).toBe(409);
    // A mark can be cleared again.
    await marks([{ kind: 'image', assetId: 'shared.png' }], 'bad');
    expect((await marks([{ kind: 'image', assetId: 'shared.png' }], null)).body.assetMarks).toEqual({ 'image:keep.png': 'ingredient', 'image:bad.png': 'bad' });

    const deleted = await request(app).post(`${base()}/media-pool/delete`).send({ items: [{ kind: 'image', assetId: 'bad.png' }] });
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({ deleted: 1, items: [{ kind: 'image', assetId: 'bad.png', status: 'deleted' }] });
    // A clip deleted from Media history is forgotten the same way.
    const { deleteHistoryItem } = await import('../services/videoGen/historyOps.js');
    await deleteHistoryItem('bad-clip');

    const stored = await reload();
    const takeIds = stored.scenes.flatMap((scene) => (scene.takes || []).map((take) => take.assetId));
    expect(takeIds).not.toContain('bad.png');
    expect(takeIds).not.toContain('bad-clip');
    expect(stored.assetMarks).toEqual({ 'image:keep.png': 'ingredient' });
    const { getCollection, musicVideoCollectionId } = await import('../services/mediaCollections.js');
    expect((await getCollection(musicVideoCollectionId(project.id))).items.map((item) => item.ref).sort()).toEqual(['b-clip', 'b-used.png', 'keep.png', 'shared.png', 'used.png']);
  });
});

describe('deleting a pool asset another app uses', () => {
  // Uniquely catches the asset manager deleting a still a Mood Board pins or a clip a Video Timeline cuts, leaving a broken tile there.
  it('refuses with the usages, deletes anyway when forced, and ignores music-video uses', async () => {
    for (const name of ['first.png', 'pinned.png', 'plain.png']) seedImage(name);
    inUse.byKey = {
      'image:pinned.png': [{ source: 'mood-board', label: 'Mood board', id: 'mb-1', title: 'Moods' }],
      'image:plain.png': [{ source: 'music-video', label: 'Music video', id: 'other', title: 'Other' }],
    };
    try {
      // The shot's first take is the one it uses; the rest are unused takes in its pool.
      await addTake(sceneB.sceneId, { kind: 'image', assetId: 'first.png', source: 'generated' });
      await addTake(sceneB.sceneId, { kind: 'image', assetId: 'pinned.png', source: 'generated' });
      await addTake(sceneB.sceneId, { kind: 'image', assetId: 'plain.png', source: 'generated' });
      const items = [{ kind: 'image', assetId: 'pinned.png' }];
      const refused = await request(app).post(`${base()}/media-pool/delete`).send({ items });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('MEDIA_IN_USE');
      expect(refused.body.context.usages).toEqual([expect.objectContaining({ source: 'mood-board', id: 'mb-1' })]);
      expect(existsSync(join(ROOT(), 'images', 'pinned.png'))).toBe(true);
      // One used file refuses the whole batch.
      expect((await request(app).post(`${base()}/media-pool/delete`).send({ items: [...items, { kind: 'image', assetId: 'plain.png' }] })).status).toBe(409);
      expect(existsSync(join(ROOT(), 'images', 'plain.png'))).toBe(true);
      const forced = await request(app).post(`${base()}/media-pool/delete?force=1`).send({ items });
      expect(forced.status).toBe(200);
      expect(forced.body).toMatchObject({ deleted: 1, items: [{ assetId: 'pinned.png', status: 'deleted' }] });
      expect(existsSync(join(ROOT(), 'images', 'pinned.png'))).toBe(false);
      // Another music video's use is the pool's own check, not the cross-app one.
      expect((await request(app).post(`${base()}/media-pool/delete`).send({ items: [{ kind: 'image', assetId: 'plain.png' }] })).status).toBe(200);
    } finally {
      inUse.byKey = {};
    }
  });
});

describe('deleting one take from its shot', () => {
  const remove = (takeId, query = '') => request(app).delete(`${base()}/scenes/${sceneA.sceneId}/takes/${takeId}${query}`);
  const shot = async () => (await reload()).scenes.find((scene) => scene.sceneId === sceneA.sceneId);

  // Uniquely catches a delete from the shot card being blocked by the shot itself, or leaving its slot on a missing file.
  it('refuses a used file until forced, then trashes it and empties the slot that used it', async () => {
    for (const name of ['used.png', 'other.png']) seedImage(name);
    const { body: { take } } = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'used.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'other.png', source: 'generated' });
    await addTake(sceneA.sceneId, { kind: 'endImage', assetId: 'used.png', source: 'generated' });
    inUse.byKey = { 'image:used.png': [{ source: 'music-video', label: 'Music video', id: project.id }] };
    try {
      expect(await remove(take.takeId)).toMatchObject({ status: 409, body: { code: 'MEDIA_IN_USE' } });
      expect(existsSync(join(ROOT(), 'images', 'used.png'))).toBe(true);
      const forced = await remove(take.takeId, '?force=1');
      expect(forced.status).toBe(200);
      expect(forced.body).toMatchObject({ status: 'deleted', scene: { referenceImageId: null, endImageId: null }, edit: expect.any(Object) });
    } finally {
      inUse.byKey = {};
    }
    expect(existsSync(join(ROOT(), 'images', 'used.png'))).toBe(false);
    expect((await shot()).takes.map((entry) => entry.assetId)).toEqual(['other.png']);
    const { getCollection, musicVideoCollectionId } = await import('../services/mediaCollections.js');
    expect((await getCollection(musicVideoCollectionId(project.id))).items.map((item) => item.ref)).not.toContain('used.png');
    expect((await remove(take.takeId)).status).toBe(404);
  });

  // Uniquely catches a take leaving the shot while its file still waits for the machine that owns it, and a gone file keeping its take.
  it('keeps a take whose delete is pending on its owner, and drops one whose file is already gone', async () => {
    seedVideoHistory([{ id: 'their-clip', filename: 'their-clip.mp4' }]);
    const { body: { take } } = await addTake(sceneA.sceneId, { kind: 'video', assetId: 'their-clip', source: 'generated' });
    race.ownerAnswer = async () => ({ status: 'pending', pendingDelete: { peerId: 'peer-1' }, peerName: 'Example Peer' });
    const pending = await remove(take.takeId);
    expect(pending.body).toMatchObject({ status: 'pending', peerName: 'Example Peer' });
    expect(pending.body.scene).toBeUndefined();
    expect((await shot()).videoHistoryId).toBe('their-clip');

    race.ownerAnswer = null;
    seedVideoHistory([]);
    expect((await remove(take.takeId)).body).toMatchObject({ status: 'deleted', scene: { videoHistoryId: null, takes: [] } });
  });

  // Uniquely catches another shot picking the file while it is deleted, the shot that uses it blocking edits meanwhile,
  // and a deleted file staying listed because its shot went away.
  it('lets no other shot pick the file while it is deleted, and cleans up when the shot is gone', async () => {
    seedImage('used.png');
    const { body: { take } } = await addTake(sceneA.sceneId, { kind: 'image', assetId: 'used.png', source: 'generated' });
    const gate = {};
    const reached = new Promise((resolve) => { gate.reached = resolve; });
    const open = new Promise((resolve) => { gate.open = resolve; });
    race.beforeDelete = () => { gate.reached(); return open; };
    const deletion = remove(take.takeId, '?force=1').then((res) => res);
    try {
      await reached;
      expect(await addTake(sceneB.sceneId, { kind: 'image', assetId: 'used.png' })).toMatchObject({ status: 409, body: { code: 'POOL_ASSET_IN_USE' } });
      await projects.updateProject(project.id, { name: 'Renamed meanwhile' });
      expect((await request(app).delete(`${base()}/scenes/${sceneA.sceneId}`)).status).toBeLessThan(300);
    } finally {
      gate.open();
    }
    const done = await deletion;
    expect(done).toMatchObject({ status: 200, body: { status: 'deleted' } });
    expect(done.body.scene).toBeUndefined();
    const saved = await reload();
    expect(saved.name).toBe('Renamed meanwhile');
    expect(JSON.stringify(saved.scenes)).not.toContain('used.png');
    const { getCollection, musicVideoCollectionId } = await import('../services/mediaCollections.js');
    expect((await getCollection(musicVideoCollectionId(project.id))).items.map((item) => item.ref)).not.toContain('used.png');
  });
});

describe('deleting a peer-owned pool asset', () => {
  // Uniquely catches a pool delete removing or forgetting an asset here before its owner has deleted it.
  it('keeps a pending asset and its takes, and forgets one the owner deleted', async () => {
    for (const name of ['theirs.png', 'gone.png', 'first.png']) seedImage(name);
    // The shot's first take is its own; the later ones sit unused in the pool.
    for (const name of ['first.png', 'theirs.png', 'gone.png']) await addTake(sceneA.sceneId, { kind: 'image', assetId: name, source: 'generated' });
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, assetMarks: { 'image:theirs.png': 'bad', 'image:gone.png': 'bad' } } }));
    const remove = (items) => request(app).post(`/api/music-video/${project.id}/media-pool/delete`).send({ items });
    race.ownerAnswer = async (kind, key) => (key === 'theirs.png'
      ? { status: 'pending', pendingDelete: { peerId: 'peer-1', queuedAt: '2026-05-01T00:00:00.000Z' }, peerName: 'Example Peer' }
      : { status: 'deleted-remote', hiddenHere: true, peerName: 'Example Peer' });
    const res = await remove([{ kind: 'image', assetId: 'theirs.png' }, { kind: 'image', assetId: 'gone.png' }]);
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(1);
    expect(res.body.items.map((item) => [item.assetId, item.status])).toEqual([['theirs.png', 'pending'], ['gone.png', 'deleted-remote']]);
    // Nothing was deleted or tombstoned here: the bytes stay, and only the hidden asset is forgotten.
    expect(existsSync(join(ROOT(), 'images', 'theirs.png'))).toBe(true);
    expect((await projects.getProject(project.id)).assetMarks).toEqual({ 'image:theirs.png': 'bad' });
  });
});

describe('a shot\'s frame references', () => {
  // Uniquely catches the shot card's References pick failing to save, or a frame render ignoring it.
  it('saves the director\'s pick on the shot, and frame renders send it instead of the automatic set', async () => {
    const { musicVideoConditioningReferences } = await import('../lib/musicVideo/musicVideoConditioning.js');
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, visualSpec: { ...(current.visualSpec || {}), references: [
      { id: 'lead', imageId: 'lead.png', role: 'character', label: 'Lead', condition: true },
      { id: 'tattooist', imageId: 'tattooist.png', role: 'character', label: 'Tattoo artist', condition: false },
      { id: 'mvr-board-1', imageId: 'board.png', role: 'style', label: 'Board pin', condition: false },
    ] } } }));
    const sceneOf = async () => (await reload()).scenes.find((scene) => scene.sceneId === sceneA.sceneId);
    expect(musicVideoConditioningReferences(await reload(), await sceneOf()).map((ref) => ref.id)).toEqual(['lead']);

    const saved = await request(app).patch(`${base()}/scenes/${sceneA.sceneId}`).send({ frameReferenceIds: ['tattooist', 'mvr-board-1'] });
    expect(saved.status).toBe(200);
    // Outside inspiration is never sent as an image, even when named.
    expect(musicVideoConditioningReferences(await reload(), await sceneOf()).map((ref) => ref.id)).toEqual(['tattooist']);
    expect((await request(app).patch(`${base()}/scenes/${sceneA.sceneId}`).send({ frameReferenceIds: Array.from({ length: 17 }, (_, i) => `ref-${i}`) })).status).toBe(400);
    // Back to auto.
    await request(app).patch(`${base()}/scenes/${sceneA.sceneId}`).send({ frameReferenceIds: null });
    expect(musicVideoConditioningReferences(await reload(), await sceneOf()).map((ref) => ref.id)).toEqual(['lead']);
  });

  // Uniquely catches a shot's Casting variant failing to save, or the server-side load not feeding conditioning.
  it('saves a shot\'s cast variant and conditions its frames only on age-compatible Casting guides', async () => {
    const { musicVideoConditioningReferences } = await import('../lib/musicVideo/musicVideoConditioning.js');
    const { loadSceneCastMedia } = await import('../services/musicVideo/cast/castGuideMedia.js');
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, visualSpec: { ...(current.visualSpec || {}), references: [
      { id: 'lead', imageId: 'lead.png', role: 'character', label: 'Lead', condition: true },
    ] } } }));
    const sceneOf = async () => (await reload()).scenes.find((scene) => scene.sceneId === sceneA.sceneId);
    expect((await request(app).patch(`${base()}/scenes/${sceneA.sceneId}`).send({ characterVariant: { ingredientId: 'cat-chr-x', era: 'nope' } })).status).toBe(400);
    const saved = await request(app).patch(`${base()}/scenes/${sceneA.sceneId}`).send({ characterVariant: { ingredientId: 'cat-chr-x', age: 7 } });
    expect(saved.status).toBe(200);
    const scene = await sceneOf();
    expect(scene.characterVariant).toEqual({ ingredientId: 'cat-chr-x', age: 7 });
    const listMedia = async (id) => (id === 'cat-chr-x' ? [
      { mediaKey: 'adult.png', kind: 'reference', library: { variant: { age: 30 }, guide: true } },
      { mediaKey: 'child.png', kind: 'reference', library: { variant: { age: 7 }, guide: true } },
    ] : []);
    const castMedia = await loadSceneCastMedia(scene, { listMedia });
    expect(musicVideoConditioningReferences(await reload(), scene, castMedia).map((ref) => ref.imageId)).toEqual(['child.png', 'lead.png']);
    // A failed catalog read conditions on the project's references, as before.
    expect(await loadSceneCastMedia(scene, { listMedia: async () => { throw new Error('db down'); } })).toBeNull();
    await request(app).patch(`${base()}/scenes/${sceneA.sceneId}`).send({ characterVariant: null });
    expect(await loadSceneCastMedia(await sceneOf(), { listMedia })).toBeNull();
  });
});


function barrier() {
  let entered;
  let release;
  const reached = new Promise(resolve => { entered = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  return { reached, release, wait: async () => { entered(); await resumed; } };
}

// Each combination catches a different deletion lane or all-project scan.
describe('pool deletion and selection admission', () => {
  async function seedRace(kind, anotherProject) {
    const assetId = kind === 'image' ? 'race.png' : 'race-clip';
    const keep = kind === 'image' ? 'keep.png' : 'keep-clip';
    const field = kind === 'image' ? 'referenceImageId' : 'videoHistoryId';
    if (kind === 'image') {
      seedImage(assetId);
      seedImage(keep);
    } else {
      mkdirSync(join(ROOT(), 'videos'), { recursive: true });
      for (const id of [assetId, keep]) writeFileSync(join(ROOT(), 'videos', `${id}.mp4`), 'synthetic clip');
      seedVideoHistory([assetId, keep].map(id => ({ id, filename: `${id}.mp4` })));
    }
    await addTake(sceneA.sceneId, { kind, assetId: keep });
    const candidate = await addTake(sceneA.sceneId, { kind, assetId });
    let owner = project;
    let shot = sceneA;
    let take = candidate.body.take;
    if (anotherProject) {
      owner = await projects.createProject({ name: 'Other synthetic project' });
      ({ scenes: [shot] } = await projects.addProjectScenes(owner.id, [{ prompt: 'Another shot' }]));
      await projects.appendSceneTakes(owner.id, shot.sceneId, [{ kind, assetId: keep }]);
      take = (await projects.appendSceneTakes(owner.id, shot.sceneId, [{ kind, assetId }])).appended[0];
    }
    const path = `/api/music-video/${owner.id}/scenes/${shot.sceneId}`;
    const select = () => request(app).post(`${path}/takes/${take.takeId}/select`).then(value => value);
    const remove = () => request(app).post(`${base()}/media-pool/delete`).send({ items: [{ kind, assetId }] }).then(value => value);
    const bytes = () => existsSync(join(ROOT(), kind === 'image' ? 'images' : 'videos', kind === 'image' ? assetId : `${assetId}.mp4`));
    const selected = async () => (await projects.getProject(owner.id)).scenes.find(scene => scene.sceneId === shot.sceneId)[field];
    return { assetId, keep, field, owner, shot, path, select, remove, bytes, selected };
  }

  it.each([['image', false], ['video', false], ['image', true], ['video', true]])(
    'keeps a %s selected before deletion (other project: %s)', async (kind, anotherProject) => {
      const fixture = await seedRace(kind, anotherProject);
      const gate = barrier();
      race.beforeSave = async rows => {
        if (rows.some(row => row.id === fixture.owner.id && row.scenes.some(scene => scene[fixture.field] === fixture.assetId))) {
          race.beforeSave = null;
          await gate.wait();
        }
      };
      const selection = fixture.select();
      await gate.reached;
      const arrived = barrier();
      race.onRequest = req => { if (req.path.endsWith('/media-pool/delete')) arrived.release(); };
      const deletion = fixture.remove();
      // Wait until HTTP deletion has arrived while selection owns the store tail.
      await arrived.wait();
      gate.release();
      expect((await selection).status).toBe(200);
      const refused = await deletion;
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('POOL_ASSET_IN_USE');
      expect(await fixture.selected()).toBe(fixture.assetId);
      expect(fixture.bytes()).toBe(true);
    },
  );

  it.each([['image', false], ['video', false], ['image', true], ['video', true]])(
    'refuses selection after admitted %s deletion (other project: %s)', async (kind, anotherProject) => {
      const fixture = await seedRace(kind, anotherProject);
      const gate = barrier();
      race.beforeDelete = gate.wait;
      const deletion = fixture.remove();
      await gate.reached;
      const selection = fixture.select();
      // An unrelated project edit must survive the file-wide cleanup too.
      const edit = projects.updateProject(fixture.owner.id, { name: 'Concurrent title' });
      try {
        let refused;
        const selected = selection.then(response => { refused = response; });
        await vi.waitFor(() => expect(refused?.status).toBe(409));
        await selected;
        expect(refused.body.code).toBe('POOL_ASSET_IN_USE');
      } finally {
        gate.release();
        await Promise.all([selection, edit, deletion]);
      }
      expect((await deletion).status).toBe(200);
      expect(await fixture.selected()).toBe(fixture.keep);
      expect(fixture.bytes()).toBe(false);
      expect((await projects.getProject(fixture.owner.id)).name).toBe('Concurrent title');
      // Direct slot writes and reused/generated/imported completions also see
      // the missing local asset inside admission, even after route preflight.
      const direct = await request(app).patch(fixture.path).send({ [fixture.field]: fixture.assetId });
      expect(direct.status).toBe(400);
      expect(direct.body.code).toBe('TAKE_ASSET_NOT_FOUND');
      await expect(boardEdits.placeMediaPoolItem(fixture.owner.id, fixture.shot.sceneId, { kind, assetId: fixture.assetId }))
        .rejects.toMatchObject({ code: 'TAKE_ASSET_NOT_FOUND' });
      await projects.updateScene(fixture.owner.id, fixture.shot.sceneId, { [fixture.field]: null });
      for (const source of ['generated', 'imported']) {
        await expect(projects.appendSceneTakes(fixture.owner.id, fixture.shot.sceneId, [{ kind, assetId: fixture.assetId, source }]))
          .rejects.toMatchObject({ code: 'TAKE_ASSET_NOT_FOUND' });
      }
      await expect(projects.appendTakesAcrossScenes(fixture.owner.id, [{ sceneId: fixture.shot.sceneId, kind, assetId: fixture.assetId }]))
        .rejects.toMatchObject({ code: 'TAKE_ASSET_NOT_FOUND' });
      expect(await fixture.selected()).toBeNull();
    },
  );

  it('reserves all batch items in one admission scan and allows unrelated writes during deletion', async () => {
    const fixture = await seedRace('image', true);
    seedImage('first.png');
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'first.png' });
    const gate = barrier();
    race.beforeDelete = vi.fn(id => id === 'first.png' ? gate.wait() : undefined);
    const items = ['first.png', fixture.assetId].map(assetId => ({ kind: 'image', assetId }));
    const listProjects = vi.spyOn(projects, 'listProjects');
    const deletion = request(app).post(`${base()}/media-pool/delete`).send({ items }).then(response => response);
    let saved;
    let selected;
    try {
      await gate.reached;
      expect(listProjects.mock.calls).toEqual([[{ stored: true }]]);
      const revision = projects.updateProject(fixture.owner.id, { name: 'Saved during deletion' }).then(value => { saved = value; });
      await vi.waitFor(() => expect(saved?.name).toBe('Saved during deletion'));
      await revision;
      const selection = fixture.select().then(value => { selected = value; });
      await vi.waitFor(() => expect(selected?.status).toBe(409));
      await selection;
    } finally {
      gate.release();
      await deletion;
      const scans = [...listProjects.mock.calls];
      listProjects.mockRestore();
      // One admission scan and one fresh cleanup scan, regardless of batch size.
      expect(scans).toEqual([[{ stored: true }], [{ stored: true }]]);
    }
    expect(await deletion).toMatchObject({ status: 200, body: { deleted: 2 } });
    expect(race.beforeDelete).toHaveBeenCalledTimes(2);
    expect(await fixture.selected()).toBe(fixture.keep);
    expect(fixture.bytes()).toBe(false);
    expect(existsSync(join(ROOT(), 'images', 'first.png'))).toBe(false);
  });

  it('cleans a completed batch prefix after failure and keeps the failed asset and evidence', async () => {
    seedImage('keep.png');
    seedImage('deleted.png');
    seedImage('failed.png');
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'keep.png' });
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'deleted.png' });
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'failed.png' });
    const items = ['deleted.png', 'failed.png'].map(assetId => ({ kind: 'image', assetId }));
    await request(app).patch(`${base()}/media-pool/marks`).send({ items, mark: 'bad' });
    seedImage('outside.png');
    for (const assetId of ['keep.png', 'outside.png']) {
      const refused = await request(app).post(`${base()}/media-pool/delete`).send({ items: [items[0], { kind: 'image', assetId }] });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('POOL_ASSET_IN_USE');
      expect(existsSync(join(ROOT(), 'images', 'deleted.png'))).toBe(true);
    }
    race.beforeDelete = async id => { if (id === 'failed.png') throw new Error('Synthetic deletion failure'); };
    const result = await request(app).post(`${base()}/media-pool/delete`).send({ items });
    expect(result.status).toBe(500);
    expect(existsSync(join(ROOT(), 'images', 'deleted.png'))).toBe(false);
    expect(existsSync(join(ROOT(), 'images', 'failed.png'))).toBe(true);
    const stored = await reload();
    expect(stored.scenes[0].takes.map(take => take.assetId)).toEqual(['keep.png', 'failed.png']);
    expect(stored.assetMarks).toEqual({ 'image:failed.png': 'bad' });
    race.beforeDelete = null;
    expect(await request(app).post(`${base()}/media-pool/delete`).send({ items: [items[1]] }))
      .toMatchObject({ status: 200, body: { deleted: 1 } });
    await projects.updateProject(project.id, { name: 'Queue recovered' });
    expect((await reload()).name).toBe('Queue recovered');
  });
});

describe('media from an earlier draft', () => {
  // Uniquely catches an import that copies nothing the draft's shots hold, skips the stats tally, or restamps the draft's clips.
  it('files the draft\'s stills and clips into this video\'s assets and stats, leaving the draft as it was', async () => {
    for (const name of ['draft-still.png', 'draft-floor.png', 'mine.png']) seedImage(name);
    seedVideoHistory([{ id: 'draft-clip', filename: 'draft-clip.mp4', prompt: 'draft motion' }]);
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'mine.png', source: 'generated' });
    const draft = await projects.createProject({ name: 'Example Draft' });
    const { scenes: [draftShot] } = await projects.addProjectScenes(draft.id, [{ prompt: 'an early idea' }]);
    const draftTake = (body) => request(app).post(`/api/music-video/${draft.id}/scenes/${draftShot.sceneId}/takes`).send(body);
    await draftTake({ kind: 'image', assetId: 'draft-still.png', source: 'generated' });
    await draftTake({ kind: 'image', assetId: 'draft-floor.png', source: 'generated' });
    await draftTake({ kind: 'video', assetId: 'draft-clip', source: 'generated' });
    await draftTake({ kind: 'image', assetId: 'mine.png', source: 'generated' });

    const imported = await request(app).post(`${base()}/media-pool/import`).send({ fromProjectId: draft.id });
    expect(imported.status).toBe(200);
    expect(imported.body).toMatchObject({ added: 3, total: 4 });
    const fromDraft = imported.body.items.filter((item) => item.assetId.startsWith('draft-'));
    expect(fromDraft.map((item) => `${item.kind}:${item.assetId}`).sort()).toEqual(['image:draft-floor.png', 'image:draft-still.png', 'video:draft-clip']);
    expect(fromDraft.every((item) => item.sceneId === null && item.inUseBy.length === 0)).toBe(true);
    // Again is a no-op.
    expect((await request(app).post(`${base()}/media-pool/import`).send({ fromProjectId: draft.id })).body).toMatchObject({ added: 0 });

    const stats = (await request(app).get(`${base()}/stats-outro`)).body.stats;
    expect(stats.stills.made).toBe(3);
    expect(stats.clips.made).toBe(1);
    const { loadHistory } = await import('../services/videoGen/history.js');
    expect((await loadHistory()).find((entry) => entry.id === 'draft-clip').musicVideo.projectId).toBe(draft.id);
    expect((await request(app).post(`${base()}/media-pool/import`).send({ fromProjectId: project.id })).status).toBe(400);
    expect((await request(app).post(`${base()}/media-pool/import`).send({ fromProjectId: 'mv-missing' })).status).toBe(404);
  });
});

describe('media from the library', () => {
  // Uniquely catches a library search offering files already in the video, missing a clip, or an add that files nothing.
  it('finds unfiled stills and clips by prompt and adds the picks to this video\'s assets', async () => {
    for (const name of ['sheet.png', 'filed.png', 'other.png']) seedImage(name);
    writeFileSync(join(ROOT(), 'images', 'sheet.metadata.json'), JSON.stringify({ prompt: 'Character reference sheet for The Director', createdAt: '2026-01-02T00:00:00Z' }));
    writeFileSync(join(ROOT(), 'images', 'filed.metadata.json'), JSON.stringify({ prompt: 'The Director at her desk' }));
    writeFileSync(join(ROOT(), 'images', 'other.metadata.json'), JSON.stringify({ prompt: 'A mountain lake' }));
    seedVideoHistory([{ id: 'director-clip', filename: 'director-clip.mp4', prompt: 'The director turns', createdAt: '2026-01-03T00:00:00Z' }]);
    await addTake(sceneA.sceneId, { kind: 'image', assetId: 'filed.png', source: 'generated' });

    const found = await request(app).get(`${base()}/media-pool/library?q=${encodeURIComponent('director')}`);
    expect(found.body.items.map((item) => `${item.kind}:${item.assetId}`)).toEqual(['video:director-clip', 'image:sheet.png']);
    expect((await request(app).get(`${base()}/media-pool/library?q=`)).status).toBe(400);

    const added = await request(app).post(`${base()}/media-pool/add`).send({ items: found.body.items.map(({ kind, assetId }) => ({ kind, assetId })) });
    expect(added.body.added).toBe(2);
    expect(added.body.items.map((item) => item.assetId).sort()).toEqual(['director-clip', 'filed.png', 'sheet.png']);
    expect((await request(app).get(`${base()}/media-pool/library?q=director`)).body.items).toEqual([]);
    expect((await request(app).post(`${base()}/media-pool/add`).send({ items: [{ kind: 'image', assetId: 'missing.png' }] })).status).toBe(400);
  });
});
