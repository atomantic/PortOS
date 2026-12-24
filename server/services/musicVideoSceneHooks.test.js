/**
 * Music Video scene completion hooks (#8965) against the real file-backed
 * project store: a completed image/video job becomes an immutable scene take,
 * fills the slot only while it is unselected, never replaces a selection, and a
 * late completion can't resurrect a deleted scene or project. The tag-decode /
 * serialize scaffolding itself is covered by mediaJobImageHook.test.js.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { captureClipReferenceDependency } from '../lib/musicVideo/musicVideoDependencies.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'mv-scene-hooks-test-'));

vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: () => TEST_DATA_ROOT }));
vi.mock('./settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));
const dispatchStoryboardStillClip = vi.fn(async () => ({ jobId: 'clip-job' }));
vi.mock('./musicVideo/production/productionDispatch.js', () => ({ dispatchStoryboardStillClip: (...a) => dispatchStoryboardStillClip(...a) }));

const { mediaJobEvents } = await import('./mediaJobQueue/index.js');
const { musicVideoEvents } = await import('./musicVideo/events.js');
const projects = await import('./musicVideo/projects/projects.js');
const boardEdits = await import('./musicVideo/projects/projectBoardEdits.js');
const imageHook = await import('./musicVideoSceneImageHook.js');
const videoHook = await import('./musicVideoSceneVideoHook.js');
const spendHook = await import('./musicVideoRenderSpendHook.js');
const { findFfmpeg, runFfmpegProcess } = await import('../lib/ffmpeg.js');
const clipTravel = await import('./videoGen/clipTravel.js');
const ffmpeg = await findFfmpeg();
const { readProjectRenderSpend } = await import('./musicVideo/render/renderSpend.js');

// A ceiling, not a delay: it returns the moment the predicate holds. Kept well under
// the 30s test timeout so a slow file-backed write on a loaded runner still lands.
async function waitFor(predicate, { timeoutMs = 20000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor: predicate never became true');
}

const imageJob = (projectId, sceneId, filename, queuedAt) => ({
  kind: 'image', id: filename.replace(/\.png$/, ''), queuedAt,
  params: { musicVideo: { projectId, sceneId }, prompt: `frame ${filename}` },
  result: { filename },
});
const videoJob = (projectId, sceneId, id) => ({
  kind: 'video', id,
  params: { musicVideo: { projectId, sceneId }, prompt: 'slow dolly', sourceImagePath: '/abs/server/path/images/frame-a.png' },
  result: { generationId: id },
});

async function sceneOf(projectId, sceneId) {
  const project = await projects.getProject(projectId);
  return project?.scenes.find((s) => s.sceneId === sceneId);
}

describe('music-video scene completion hooks → takes', () => {
  let emitted;
  // A hook still settling from the previous test can emit after this test's
  // listeners attach; only the current project's events count.
  const capture = (event) => (data) => { if (project && data.projectId === project.id) emitted.push({ event, ...data }); };
  const onImage = capture('scene-image');
  const onVideo = capture('scene-video');
  const onFailure = capture('scene-failure');
  let project;
  let scene;

  beforeEach(async () => {
    project = null;
    rmSync(join(TEST_DATA_ROOT, 'music-video-projects.json'), { force: true });
    // Real workers publish media/history before emitting completed. Keep the
    // hook tests on that boundary, including direct selection of source plates.
    mkdirSync(join(TEST_DATA_ROOT, 'images'), { recursive: true });
    for (const name of ['newer', 'older', 'first', 'second', 'third', 'one', 'two', 'three',
      'frame-a', 'frame-b', 'start', 'sketch', 'late', 'kept', 'frame', 'recast', 'clip-guided-first-frame', 'cropped']) {
      writeFileSync(join(TEST_DATA_ROOT, 'images', `${name}.png`), 'synthetic image');
    }
    writeFileSync(join(TEST_DATA_ROOT, 'images', 'cropped.metadata.json'), JSON.stringify({
      requested: { width: 1600, height: 900 }, deliveryShortfall: { aspectCrop: { from: '640x640', to: '640x360' } },
    }));
    mkdirSync(join(TEST_DATA_ROOT, 'videos'), { recursive: true });
    const clips = ['clip-upscaled', 'clip-1', 'clip-2', 'clip-old', 'late-clip', 'clip-ok', 'clip-guided', 'clip-draft', 'clip-final', 'clip-plain', 'clip-short'];
    for (const id of clips) writeFileSync(join(TEST_DATA_ROOT, 'videos', `${id}.mp4`), 'synthetic clip');
    writeFileSync(join(TEST_DATA_ROOT, 'video-history.json'), JSON.stringify(clips.map(id => ({
      id, filename: `${id}.mp4`,
      ...(id === 'clip-short' ? { deliveryShortfall: { seconds: { asked: 10, delivered: 6 } } } : {}),
    }))));
    imageHook.__testing.reset();
    videoHook.__testing.reset();
    clipTravel.__testing.reset();
    imageHook.initMusicVideoSceneImageHook();
    videoHook.initMusicVideoSceneVideoHook();
    emitted = [];
    musicVideoEvents.on('scene-image', onImage);
    musicVideoEvents.on('scene-video', onVideo);
    musicVideoEvents.on('scene-failure', onFailure);
    project = await projects.createProject({ name: 'Example Video' });
    ({ scenes: [scene] } = await projects.addProjectScenes(project.id, [{ prompt: 'a lighthouse at dusk' }]));
  });

  it.each(['before', 'after'])('keeps the selected source and files its %s extension at the generated interval', async (direction) => {
    await projects.updateScene(project.id, scene.sceneId, { referenceImageId: 'frame-a.png' });
    mediaJobEvents.emit('completed', videoJob(project.id, scene.sceneId, 'clip-1'));
    await waitFor(() => emitted.length === 1);
    const parent = emitted[0].takes.find(take => take.assetId === 'clip-1');
    const job = videoJob(project.id, scene.sceneId, 'clip-2');
    job.params.musicVideoExtend = { parentTakeId: parent.takeId, direction, sourceSec: 8, extensionSec: 5 };
    mediaJobEvents.emit('completed', job);
    await waitFor(() => emitted.length === 2);
    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.videoHistoryId).toBe('clip-1');
    expect(stored.takes.find(take => take.assetId === 'clip-2')).toMatchObject({
      status: 'candidate', parentTakeId: parent.takeId, extend: { direction, offsetFrames: 0, parentTakeId: parent.takeId },
    });
  });

  it('files a refinement as an alternate take without filling even an empty selection', async () => {
    const job = videoJob(project.id, scene.sceneId, 'clip-plain');
    job.params.mode = 'gemini';
    job.params.refinement = { sourceId: 'clip-old', sourceFilename: 'clip-old.mp4' };
    mediaJobEvents.emit('completed', job);
    await waitFor(async () => (await sceneOf(project.id, scene.sceneId)).takes?.some((t) => t.assetId === 'clip-plain'));
    const shot = await sceneOf(project.id, scene.sceneId);
    expect(shot.videoHistoryId).toBeFalsy();
    expect(shot.takes.find((t) => t.assetId === 'clip-plain')).toMatchObject({ kind: 'video', provider: 'gemini', prompt: 'slow dolly' });
  });

  afterEach(() => {
    imageHook.__testing.reset();
    videoHook.__testing.reset();
    spendHook.__testing.reset();
    musicVideoEvents.off('scene-image', onImage);
    musicVideoEvents.off('scene-video', onVideo);
    musicVideoEvents.off('scene-failure', onFailure);
  });

  // A hook still settling when the file ends can write the project store after the
  // root is gone, and that write recreates the directory (#12883). Detach first so
  // nothing new is accepted, drain what is in flight, then remove the root; a
  // second removal after a tick catches a straggler that recreated it anyway.
  afterAll(async () => {
    imageHook.__testing.reset();
    videoHook.__testing.reset();
    await Promise.all([imageHook.__testing.settled(), videoHook.__testing.settled(), spendHook.__testing.drain()]);
    rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 50));
    rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
  });

  it('keeps both of two out-of-order renders; the first to land fills the empty slot', async () => {
    // The newer-queued render completes first, then the older one lands late —
    // before #8965 the older render was dropped (or, reversed, overwrote the
    // newer frame). Now both are candidates and the selection stays put.
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'newer.png', '2026-09-01T00:00:02.000Z'));
    await waitFor(() => emitted.length === 1);
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'older.png', '2026-09-01T00:00:01.000Z'));
    await waitFor(() => emitted.length === 2);

    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.takes.map((t) => t.assetId)).toEqual(['newer.png', 'older.png']);
    expect(stored.takes.every((t) => t.source === 'generated' && t.provider === 'portos' && t.status === 'candidate')).toBe(true);
    expect(stored.takes[1]).toMatchObject({ jobId: 'older', prompt: 'frame older.png' });
    expect(stored.referenceImageId).toBe('newer.png');
    // The socket payload carries the current selection + the full list.
    expect(emitted[1]).toMatchObject({ event: 'scene-image', sceneId: scene.sceneId, referenceImageId: 'newer.png' });
    expect(emitted[1].takes).toHaveLength(2);
  });

  it('never replaces an explicitly selected take, and a replayed completion adds no duplicate', async () => {
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'first.png'));
    await waitFor(() => emitted.length === 1);
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'second.png'));
    await waitFor(() => emitted.length === 2);
    const second = (await sceneOf(project.id, scene.sceneId)).takes.find((t) => t.assetId === 'second.png');
    await projects.selectSceneTake(project.id, scene.sceneId, second.takeId);

    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'third.png'));
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'first.png')); // replay
    await waitFor(() => emitted.length === 4);

    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.referenceImageId).toBe('second.png');
    expect(stored.takes.map((t) => t.assetId)).toEqual(['first.png', 'second.png', 'third.png']);
  });

  // Uniquely catches a completion re-reading Casting, or a one-tap re-render leaving the old still selected.
  it('records the cast inputs stamped at submit and replaces the selected frame only when asked', async () => {
    const castInputs = { ingredientId: 'cat-example', guides: ['child.png'], sheets: [{ id: 'mvr-cs-character', imageId: 'sheet.png' }] };
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'first.png'));
    await waitFor(() => emitted.length === 1);
    const job = imageJob(project.id, scene.sceneId, 'recast.png');
    job.params.musicVideo.castInputs = castInputs;
    job.params.musicVideo.replaceSelection = true;
    job.params.musicVideo.expectedSelection = 'first.png';
    mediaJobEvents.emit('completed', job);
    await waitFor(() => emitted.length === 2);
    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.referenceImageId).toBe('recast.png');
    expect(stored.takes.find((take) => take.assetId === 'recast.png').castInputs).toEqual(castInputs);
    expect(stored.takes.find((take) => take.assetId === 'first.png')).not.toHaveProperty('castInputs');
  });

  // Uniquely catches Clip from storyboard stopping at the still, animating a still it did not make, or losing a refusal.
  it('animates a Clip from storyboard still once it is the selection, and records a refused clip on the video lane', async () => {
    dispatchStoryboardStillClip.mockClear();
    const job = imageJob(project.id, scene.sceneId, 'first.png');
    job.params.musicVideo.thenClip = { backend: 'grok', songAudio: false };
    mediaJobEvents.emit('completed', job);
    await waitFor(() => dispatchStoryboardStillClip.mock.calls.length === 1);
    const [{ scene: animated, backend, songAudio }] = dispatchStoryboardStillClip.mock.calls[0];
    expect({ still: animated.referenceImageId, backend, songAudio }).toEqual({ still: 'first.png', backend: 'grok', songAudio: false });

    // A still that lands beside a selection is only a take: nothing animates it.
    const second = imageJob(project.id, scene.sceneId, 'second.png');
    second.params.musicVideo.thenClip = {};
    mediaJobEvents.emit('completed', second);
    await waitFor(() => emitted.filter((e) => e.event === 'scene-image').length === 2);

    dispatchStoryboardStillClip.mockRejectedValueOnce(new Error('Add a shot prompt first'));
    const third = imageJob(project.id, scene.sceneId, 'third.png');
    third.params.musicVideo.thenClip = {};
    third.params.musicVideo.replaceSelection = true;
    third.params.musicVideo.expectedSelection = 'first.png';
    mediaJobEvents.emit('completed', third);
    await waitFor(() => emitted.some((e) => e.event === 'scene-failure'));
    expect(dispatchStoryboardStillClip).toHaveBeenCalledTimes(2);
    expect((await sceneOf(project.id, scene.sceneId)).lastFailure).toMatchObject({ lane: 'video', error: 'Add a shot prompt first' });
  });

  it('keeps a director\'s newer selection when a replacement render completes late', async () => {
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'first.png'));
    await waitFor(() => emitted.length === 1);
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'second.png'));
    await waitFor(() => emitted.length === 2);
    const second = (await sceneOf(project.id, scene.sceneId)).takes.find((take) => take.assetId === 'second.png');
    const replacement = imageJob(project.id, scene.sceneId, 'recast.png');
    replacement.params.musicVideo.replaceSelection = true;
    replacement.params.musicVideo.expectedSelection = 'first.png';
    await projects.selectSceneTake(project.id, scene.sceneId, second.takeId);
    mediaJobEvents.emit('completed', replacement);
    await waitFor(() => emitted.length === 3);
    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.referenceImageId).toBe('second.png');
    expect(stored.takes.map((take) => take.assetId)).toEqual(['first.png', 'second.png', 'recast.png']);
  });

  it('attaches an automated still repair while retaining the prior selection as a take', async () => {
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'first.png'));
    await waitFor(() => emitted.length === 1);
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, scenes: current.scenes.map(item => item.sceneId === scene.sceneId
      ? { ...item, stillFixes: { text: 'Correct the light', at: 'repair-1', pending: true, replaces: 'first.png' } } : item) } }));
    const job = imageJob(project.id, scene.sceneId, 'recast.png');
    Object.assign(job.params.musicVideo, { replaceSelection: true, expectedSelection: 'first.png', stillRepairAt: 'repair-1' });
    mediaJobEvents.emit('completed', job);
    await waitFor(() => emitted.length === 2);
    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.referenceImageId).toBe('recast.png');
    expect(stored.takes.map(take => take.assetId)).toEqual(['first.png', 'recast.png']);
    expect(stored.stillFixes).toEqual({ text: 'Correct the light', at: 'repair-1' });
  });

  it('a completion racing a director selection loses neither (one write tail on the file store)', async () => {
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'one.png'));
    await waitFor(() => emitted.length === 1);
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'two.png'));
    await waitFor(() => emitted.length === 2);
    const two = (await sceneOf(project.id, scene.sceneId)).takes.find((t) => t.assetId === 'two.png');
    // Same tick: a third render lands while the director picks take two.
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'three.png'));
    await Promise.all([
      projects.selectSceneTake(project.id, scene.sceneId, two.takeId),
      projects.updateScene(project.id, scene.sceneId, { prompt: 'edited while rendering' }),
    ]);
    await waitFor(() => emitted.length === 3);
    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.referenceImageId).toBe('two.png');
    expect(stored.prompt).toBe('edited while rendering');
    expect(stored.takes.map((t) => t.assetId)).toEqual(['one.png', 'two.png', 'three.png']);
  });

  it('records a clip take with its source frame as a basename, filling only an empty video slot', async () => {
    await projects.updateScene(project.id, scene.sceneId, { referenceImageId: 'frame-a.png' });
    mediaJobEvents.emit('completed', videoJob(project.id, scene.sceneId, 'clip-1'));
    await waitFor(() => emitted.length === 1);
    mediaJobEvents.emit('completed', videoJob(project.id, scene.sceneId, 'clip-2'));
    await waitFor(() => emitted.length === 2);
    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.videoHistoryId).toBe('clip-1');
    expect(stored.takes.filter((t) => t.kind === 'video').map((t) => [t.kind, t.assetId, t.sourceImageId])).toEqual([
      ['video', 'clip-1', 'frame-a.png'],
      ['video', 'clip-2', 'frame-a.png'],
    ]);
    expect(emitted[1]).toMatchObject({ event: 'scene-video', videoHistoryId: 'clip-1' });
  });

  it.each([false, true])('keeps the upscale as a final take and honors a newer selection (%s)', async (changeSelection) => {
    await projects.updateScene(project.id, scene.sceneId, { referenceImageId: 'frame-a.png' });
    spendHook.initMusicVideoRenderSpendHook();
    mediaJobEvents.emit('completed', videoJob(project.id, scene.sceneId, 'clip-1'));
    await waitFor(() => emitted.some((entry) => entry.videoHistoryId === 'clip-1'));
    if (changeSelection) {
      await projects.appendSceneTakes(project.id, scene.sceneId, [{ kind: 'video', assetId: 'clip-2', source: 'imported' }]);
      const alternate = (await sceneOf(project.id, scene.sceneId)).takes.find((take) => take.assetId === 'clip-2');
      await projects.selectSceneTake(project.id, scene.sceneId, alternate.takeId);
    }
    const job = {
      id: 'upscale-job', kind: 'video-upscale', result: { id: 'clip-upscaled' },
      params: {
        historyId: 'clip-1', musicVideo: { projectId: project.id, sceneId: scene.sceneId, tier: 'final', selectOnComplete: true },
        mode: 'fal', musicVideoCostUsd: 0.3712, musicVideoCostModelId: 'fal:seedvr2',
      },
    };
    mediaJobEvents.emit('completed', job);
    await Promise.all([videoHook.__testing.settled(), spendHook.__testing.drain()]);
    const updated = await projects.getProject(project.id);
    const stored = updated.scenes.find((entry) => entry.sceneId === scene.sceneId);
    expect(stored.videoHistoryId).toBe(changeSelection ? 'clip-2' : 'clip-upscaled');
    expect(stored.takes.find((take) => take.assetId === 'clip-upscaled')).toMatchObject({
      tier: 'final', jobId: 'upscale-job', costUsd: 0.3712, sourceImageId: 'frame-a.png',
    });
    const spend = await readProjectRenderSpend(updated);
    expect(spend.lanes).toContainEqual(expect.objectContaining({ lane: 'fal', count: 1, usd: 0.3712 }));
  });

  it('records the tier a draft or final clip was rendered at (#16136), and none on an untiered clip', async () => {
    await projects.updateScene(project.id, scene.sceneId, { referenceImageId: 'frame-a.png' });
    const tiered = (id, tier) => {
      const job = videoJob(project.id, scene.sceneId, id);
      job.params.musicVideo = { ...job.params.musicVideo, ...(tier ? { tier } : {}) };
      return job;
    };
    mediaJobEvents.emit('completed', tiered('clip-draft', 'draft'));
    mediaJobEvents.emit('completed', tiered('clip-final', 'final'));
    mediaJobEvents.emit('completed', tiered('clip-plain', null));
    await waitFor(async () => (await sceneOf(project.id, scene.sceneId))?.takes?.filter((t) => t.kind === 'video').length === 3);
    const takes = (await sceneOf(project.id, scene.sceneId)).takes.filter((t) => t.kind === 'video');
    expect(Object.fromEntries(takes.map((t) => [t.assetId, t.tier]))).toEqual({ 'clip-draft': 'draft', 'clip-final': 'final', 'clip-plain': undefined });
    expect(takes.find((t) => t.assetId === 'clip-plain')).not.toHaveProperty('tier');
  });

  // #24585: the delivery shortfall on the history entry or sidecar rides onto the take, and a clean delivery files none.
  it('copies a clip or still delivery shortfall onto its take and none for a clean delivery', async () => {
    mediaJobEvents.emit('completed', videoJob(project.id, scene.sceneId, 'clip-short'));
    mediaJobEvents.emit('completed', videoJob(project.id, scene.sceneId, 'clip-plain'));
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'cropped.png'));
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'first.png'));
    await waitFor(async () => (await sceneOf(project.id, scene.sceneId))?.takes?.length === 4);
    const takes = Object.fromEntries((await sceneOf(project.id, scene.sceneId)).takes.map((t) => [t.assetId, t]));
    expect(takes['clip-short'].deliveryShortfall).toEqual({ seconds: { asked: 10, delivered: 6 } });
    expect(takes['cropped.png'].deliveryShortfall).toEqual({ aspectCrop: { from: '640x640', to: '640x360' } });
    expect(takes['clip-plain']).not.toHaveProperty('deliveryShortfall');
    expect(takes['first.png']).not.toHaveProperty('deliveryShortfall');
  });

  // #25030: a filed clip carries which way it travels; one ffmpeg cannot read files none.
  it.skipIf(!ffmpeg)('measures a filed clip and stamps its screen travel on the take', async () => {
    const made = await runFfmpegProcess({
      bin: ffmpeg,
      args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=960x180:rate=24:duration=3',
        '-vf', "crop=320:180:'t*80':0", '-pix_fmt', 'yuv420p', join(TEST_DATA_ROOT, 'videos', 'clip-ok.mp4')],
    });
    expect(made.ok, made.reason).toBe(true);
    mediaJobEvents.emit('completed', videoJob(project.id, scene.sceneId, 'clip-ok'));
    mediaJobEvents.emit('completed', videoJob(project.id, scene.sceneId, 'clip-plain'));
    await waitFor(async () => (await sceneOf(project.id, scene.sceneId))?.takes?.length === 2);
    const takes = Object.fromEntries((await sceneOf(project.id, scene.sceneId)).takes.map((t) => [t.assetId, t]));
    expect(takes['clip-ok'].clipTravel).toMatchObject({ direction: 'right', flipAtSec: null });
    expect(takes['clip-plain']).not.toHaveProperty('clipTravel');
  });

  // Uniquely catches a completed clip dropping the character references its submit recorded (#16473).
  it('keeps the character references a clip was sent on its take', async () => {
    const job = videoJob(project.id, scene.sceneId, 'clip-refs');
    const castInputs = { ingredientId: null, guides: [], sheets: [], characters: [{ id: 'mvr-cs-character', imageId: 'ada.png' }] };
    job.params.musicVideoCastInputs = castInputs;
    mediaJobEvents.emit('completed', job);
    await waitFor(async () => (await sceneOf(project.id, scene.sceneId))?.takes?.some((t) => t.assetId === 'clip-refs'));
    expect((await sceneOf(project.id, scene.sceneId)).takes.find((t) => t.assetId === 'clip-refs').castInputs).toEqual(castInputs);
  });

  it('keeps a clip using an untracked cast guide unselected after completion', async () => {
    await projects.updateScene(project.id, scene.sceneId, { referenceImageId: 'frame-a.png' });
    const current = await projects.getProject(project.id);
    const currentScene = current.scenes.find((item) => item.sceneId === scene.sceneId);
    const reference = { ...captureClipReferenceDependency(current, currentScene), untrackedCastGuides: true };
    const job = videoJob(project.id, scene.sceneId, 'clip-1');
    job.params.musicVideoDependencies = { version: 1, references: [reference] };
    mediaJobEvents.emit('completed', job);
    await waitFor(() => emitted.some((event) => event.event === 'scene-video'));
    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.videoHistoryId).toBeNull();
    expect(stored.takes.find((item) => item.assetId === 'clip-1')).toMatchObject({
      status: 'candidate', dependencies: { references: [{ untrackedCastGuides: true }] },
    });
  });

  it('files a storyboard clip\'s first frame as the still it was animated from, filling the empty still slot', async () => {
    const job = videoJob(project.id, scene.sceneId, 'clip-guided');
    delete job.params.sourceImagePath;
    // As submitted: a guided clip depends on no plate (submissionGuards.captureDependencies).
    Object.assign(job.params, { guidanceImagePath: '/abs/server/path/images/panel.png', musicVideoDependencies: { version: 1, references: [] } });
    job.result.firstFrameFile = 'clip-guided-first-frame.png';
    mediaJobEvents.emit('completed', job);
    await waitFor(() => emitted.some((e) => e.event === 'scene-video'));
    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored).toMatchObject({ referenceImageId: 'clip-guided-first-frame.png', videoHistoryId: 'clip-guided' });
    expect(stored.takes.map((t) => [t.kind, t.assetId, t.sourceImageId])).toEqual([
      ['image', 'clip-guided-first-frame.png', null],
      ['video', 'clip-guided', 'clip-guided-first-frame.png'],
    ]);
    expect(emitted.find((e) => e.event === 'scene-image')).toMatchObject({ referenceImageId: 'clip-guided-first-frame.png' });
  });

  it('keeps a late clip as a historical candidate when its source plate was replaced', async () => {
    await projects.updateScene(project.id, scene.sceneId, { referenceImageId: 'frame-b.png' });
    mediaJobEvents.emit('completed', videoJob(project.id, scene.sceneId, 'clip-old'));
    await waitFor(() => emitted.length === 1);
    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.videoHistoryId).toBeNull();
    expect(stored.takes.find((take) => take.assetId === 'clip-old')).toMatchObject({ sourceImageId: 'frame-a.png', dependencyState: { status: 'stale' } });
  });

  // Uniquely catches a Remix / Continue of a shot's clip replacing the chosen take instead of returning as a candidate (#24722).
  it('files a remixed clip as a candidate take and leaves the chosen clip selected', async () => {
    await projects.updateScene(project.id, scene.sceneId, { referenceImageId: 'frame-a.png' });
    mediaJobEvents.emit('completed', videoJob(project.id, scene.sceneId, 'clip-1'));
    await waitFor(() => emitted.length === 1);
    const remix = videoJob(project.id, scene.sceneId, 'clip-remix');
    remix.params.musicVideoProjectId = project.id;
    mediaJobEvents.emit('completed', remix);
    await waitFor(() => emitted.length === 2);
    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.videoHistoryId).toBe('clip-1');
    expect(stored.takes.filter((t) => t.kind === 'video').map((t) => t.assetId)).toEqual(['clip-1', 'clip-remix']);
  });

  it('an end-frame render lands as an endImage take and fills only the end slot (#11173)', async () => {
    await projects.updateScene(project.id, scene.sceneId, { referenceImageId: 'start.png' });
    const job = imageJob(project.id, scene.sceneId, 'sketch.png');
    job.params.musicVideo.slot = 'end';
    mediaJobEvents.emit('completed', job);
    await waitFor(() => emitted.length === 1);
    const stored = await sceneOf(project.id, scene.sceneId);
    expect(stored.referenceImageId).toBe('start.png');
    expect(stored.endImageId).toBe('sketch.png');
    expect(stored.takes.filter((t) => t.kind === 'endImage').map((t) => t.assetId)).toEqual(['sketch.png']);
    expect(emitted[0]).toMatchObject({ event: 'scene-image', referenceImageId: 'start.png', endImageId: 'sketch.png' });
  });

  it('a late completion cannot resurrect a deleted scene or a deleted project', async () => {
    const { scenes: [other] } = await projects.addProjectScenes(project.id, [{ prompt: 'second scene' }]);
    await boardEdits.deleteScene(project.id, scene.sceneId);
    mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'late.png'));
    // A render for the surviving scene proves the hook ran past the failed one.
    mediaJobEvents.emit('completed', imageJob(project.id, other.sceneId, 'kept.png'));
    await waitFor(() => emitted.length === 1);
    const afterSceneDelete = await projects.getProject(project.id);
    expect(afterSceneDelete.scenes.map((s) => s.sceneId)).toEqual([other.sceneId]);
    expect(emitted[0].sceneId).toBe(other.sceneId);

    await projects.deleteProject(project.id);
    mediaJobEvents.emit('completed', videoJob(project.id, other.sceneId, 'late-clip'));
    await new Promise((r) => setTimeout(r, 40));
    expect(await projects.getProject(project.id)).toBeNull();
    const tombstone = await projects.getProject(project.id, { includeDeleted: true });
    expect(tombstone.deleted).toBe(true);
    expect(tombstone.scenes[0].takes.map((t) => t.assetId)).toEqual(['kept.png']);
    expect(emitted).toHaveLength(1);
  });

  // #10154 — a failed render is persisted on the scene so the board can say
  // which scene failed and why (including after a reload), and a landed take
  // for the same lane retires it.
  describe('scene lastFailure (#10154)', () => {
    it('keeps the provider and terminal error when a CLI warning fills the shot card', async () => {
      const error = `Grok video generation failed: Exit code 1\nwarning: ${'unsupported option '.repeat(25)}\nError: max turns reached`;
      mediaJobEvents.emit('failed', { ...videoJob(project.id, scene.sceneId, 'clip-long'), status: 'failed', error });
      await waitFor(() => emitted.some(e => e.event === 'scene-failure'));
      const stored = (await sceneOf(project.id, scene.sceneId)).lastFailure.error;
      expect(stored).toMatch(/^Grok video generation failed: Exit code 1 .*Error: max turns reached$/);
      expect(stored.length).toBeLessThanOrEqual(300);
    });

    it('records a failed frame and clip render on the scene and announces it', async () => {
      mediaJobEvents.emit('failed', { ...imageJob(project.id, scene.sceneId, 'x.png'), status: 'failed', error: 'CUDA out of memory\n  at step 3' });
      await waitFor(() => emitted.some((e) => e.event === 'scene-failure'));
      let stored = await sceneOf(project.id, scene.sceneId);
      expect(stored.lastFailure).toMatchObject({ lane: 'image', error: 'CUDA out of memory at step 3' });
      expect(typeof stored.lastFailure.at).toBe('string');
      expect(emitted.find((e) => e.event === 'scene-failure')).toMatchObject({ projectId: project.id, sceneId: scene.sceneId, lastFailure: stored.lastFailure });

      mediaJobEvents.emit('failed', { ...videoJob(project.id, scene.sceneId, 'clip-x'), status: 'failed', error: 'provider timed out' });
      // The event follows the durable write. Polling the file while Windows
      // is replacing it creates read handles that can contend with that write.
      await waitFor(() => emitted.some((e) => e.event === 'scene-failure' && e.lastFailure?.lane === 'video'));
      stored = await sceneOf(project.id, scene.sceneId);
      expect(stored.lastFailure).toMatchObject({ lane: 'video', error: 'provider timed out' });
    });

    // Uniquely catches Retry losing which tier failed (#16178).
    it('records the tier a failed clip rendered at, and none for an untiered clip', async () => {
      const tiered = videoJob(project.id, scene.sceneId, 'clip-t');
      tiered.params.musicVideo.tier = 'final';
      mediaJobEvents.emit('failed', { ...tiered, status: 'failed', error: 'final broke' });
      await waitFor(() => emitted.some((e) => e.event === 'scene-failure' && e.lastFailure?.tier === 'final'));
      expect((await sceneOf(project.id, scene.sceneId)).lastFailure).toMatchObject({ lane: 'video', tier: 'final' });
      mediaJobEvents.emit('failed', { ...videoJob(project.id, scene.sceneId, 'clip-u'), status: 'failed', error: 'plain broke' });
      await waitFor(() => emitted.some((e) => e.event === 'scene-failure' && e.lastFailure?.error === 'plain broke'));
      expect((await sceneOf(project.id, scene.sceneId)).lastFailure).not.toHaveProperty('tier');
    });

    it('does not record a cancel as a failure', async () => {
      mediaJobEvents.emit('canceled', { ...imageJob(project.id, scene.sceneId, 'x.png'), status: 'canceled', error: 'Canceled' });
      // A later failure for the surviving scene proves the cancel was processed first.
      const { scenes: [other] } = await projects.addProjectScenes(project.id, [{ prompt: 'second' }]);
      mediaJobEvents.emit('failed', { ...imageJob(project.id, other.sceneId, 'y.png'), status: 'failed', error: 'boom' });
      await waitFor(() => emitted.some((e) => e.event === 'scene-failure'));
      expect((await sceneOf(project.id, scene.sceneId)).lastFailure).toBeUndefined();
      expect((await sceneOf(project.id, other.sceneId)).lastFailure).toMatchObject({ error: 'boom' });
    });

    it('a landed take for the failed lane clears it; the other lane keeps it', async () => {
      mediaJobEvents.emit('failed', { ...videoJob(project.id, scene.sceneId, 'clip-x'), status: 'failed', error: 'clip broke' });
      // The event follows the durable write. Polling the file while Windows
      // is replacing it creates read handles that can contend with that write.
      await waitFor(() => emitted.some((e) => e.event === 'scene-failure' && e.lastFailure?.lane === 'video'));

      mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'frame.png'));
      await waitFor(() => emitted.some((e) => e.event === 'scene-image'));
      expect((await sceneOf(project.id, scene.sceneId)).lastFailure).toMatchObject({ lane: 'video' });
      expect(emitted.find((e) => e.event === 'scene-image').lastFailure).toMatchObject({ lane: 'video' });

      await projects.updateScene(project.id, scene.sceneId, { referenceImageId: 'frame.png' });
      mediaJobEvents.emit('completed', videoJob(project.id, scene.sceneId, 'clip-ok'));
      await waitFor(() => emitted.some((e) => e.event === 'scene-video'));
      expect((await sceneOf(project.id, scene.sceneId)).lastFailure).toBeUndefined();
      expect(emitted.find((e) => e.event === 'scene-video').lastFailure).toBeNull();
    });

    it('an end-frame failure is recorded with its slot; only an end-frame take retires it', async () => {
      await projects.updateScene(project.id, scene.sceneId, { referenceImageId: 'start.png' });
      const endJob = { ...imageJob(project.id, scene.sceneId, 'sketch.png'), status: 'failed', error: 'sketch broke' };
      endJob.params.musicVideo.slot = 'end';
      mediaJobEvents.emit('failed', endJob);
      await waitFor(() => emitted.some((e) => e.event === 'scene-failure'));
      expect(emitted.find((e) => e.event === 'scene-failure').lastFailure).toMatchObject({ lane: 'image', slot: 'end', error: 'sketch broke' });
      expect((await sceneOf(project.id, scene.sceneId)).lastFailure).toMatchObject({ lane: 'image', slot: 'end' });

      // A start-frame take does not retire an end-frame failure.
      mediaJobEvents.emit('completed', imageJob(project.id, scene.sceneId, 'frame-2.png'));
      await waitFor(() => emitted.some((e) => e.event === 'scene-image' && e.takeId));
      expect((await sceneOf(project.id, scene.sceneId)).lastFailure).toMatchObject({ slot: 'end', error: 'sketch broke' });

      const endDone = imageJob(project.id, scene.sceneId, 'sketch.png');
      endDone.params.musicVideo.slot = 'end';
      mediaJobEvents.emit('completed', endDone);
      await waitFor(() => emitted.filter((e) => e.event === 'scene-image').length === 2);
      expect((await sceneOf(project.id, scene.sceneId)).lastFailure).toBeUndefined();
    });

    it('a failure for a deleted scene is dropped without resurrecting it', async () => {
      const { scenes: [other] } = await projects.addProjectScenes(project.id, [{ prompt: 'second' }]);
      await boardEdits.deleteScene(project.id, scene.sceneId);
      mediaJobEvents.emit('failed', { ...imageJob(project.id, scene.sceneId, 'late.png'), status: 'failed', error: 'late' });
      mediaJobEvents.emit('failed', { ...imageJob(project.id, other.sceneId, 'kept.png'), status: 'failed', error: 'kept' });
      await waitFor(() => emitted.some((e) => e.event === 'scene-failure'));
      const stored = await projects.getProject(project.id);
      expect(stored.scenes.map((s) => s.sceneId)).toEqual([other.sceneId]);
      expect(emitted.filter((e) => e.event === 'scene-failure')).toHaveLength(1);
    });
  });
});
