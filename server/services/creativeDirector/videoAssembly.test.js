import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const state = vi.hoisted(() => ({ root: null, project: null, history: [], collection: [], tracks: [], author: null }));
vi.mock('../../lib/paths.js', async importOriginal => {
  const { lazyTempDataRoot, makePathsProxy } = await import('../../lib/mockPathsDataRoot.js');
  state.root = lazyTempDataRoot('portos-video-assembly-');
  return makePathsProxy(await importOriginal(), { dataRoot: state.root });
});
vi.mock('../../lib/fileUtils.js', async importOriginal => ({
  ...await importOriginal(), sleep: () => new Promise(resolve => setTimeout(resolve, 20)),
}));
vi.mock('./local.js', () => ({
  getProject: async () => structuredClone(state.project),
  mutateVideoProject: async (_id, mutate) => { const outcome = mutate(structuredClone(state.project)); if (!outcome.skipPersist) state.project = outcome.project; return outcome; },
}));
vi.mock('../videoGen/history.js', () => ({ loadHistory: async () => state.history, mutateVideoHistory: async mutate => { state.history = mutate(state.history); return state.history; } }));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'example-owner' }));
vi.mock('./videoSources.js', () => ({ assertVideoSourcesAvailable: async () => {} }));
vi.mock('../mediaCollections.js', async importOriginal => ({
  ...await importOriginal(),
  addItem: vi.fn(async (_id, item) => { state.collection.push(item); }),
}));
vi.mock('../tracks/index.js', () => ({ getTrack: async id => state.tracks.find(track => track.id === id) }));
// Keep library lookup inside this test's music directory while exercising the real mux.
vi.mock('../pipeline/musicLibrary.js', () => ({ statMusicTrack: async filename => ({ filename }) }));
vi.mock('../pipeline/audio.js', async load => ({ ...await load(), listAllVoices: async () => [{ id: 'piper:example' }] }));
vi.mock('../voice/tts.js', async load => ({ ...await load(), synthesize: async () => ({ wav: await readFile(join(state.root, 'speech.wav')) }) }));
vi.mock('../promptRunner.js', () => ({
  assertProvider: () => {},
  resolveProviderAndModel: async () => ({ provider: { id: 'fixture-provider', type: 'api' }, selectedModel: 'fixture-model' }),
  runPromptThroughProvider: async ({ provider, model, beforeExecute, prompt }) => {
    await beforeExecute({ provider, model });
    state.author.prompt = prompt;
    return { text: JSON.stringify({ sections: ['shot-0', 'shot-1'].map(id => ({
      id, source: "function render(ctx, env) { ctx.fillStyle = '#00ff00'; ctx.fillRect(0, 0, env.width / 4, env.height / 4); }",
    })) }) };
  },
}));
vi.mock('../../lib/audioAnalysis.js', () => ({
  analyzeAudioFile: async () => ({ durationSec: 5, beats: [0.25, 0.75, 1.25, 1.75, 2.25, 2.83, 3.33, 3.83, 4.33, 4.83], downbeats: [] }),
}));
vi.mock('../musicVideo/composition/documentRender.js', async original => ({
  ...await original(),
  encodeDocumentComposition: async ({ project, plan, audioPath, outputPath }) => {
    state.author.render = { project, plan, audioPath };
    await copyFile(state.author.fixture, outputPath);
    return { width: 64, height: 64, fps: 24 };
  },
}));
import { findFfmpeg, findFfprobe, hasAudioStream } from '../../lib/ffmpeg.js';
import { videoConfigurationRevision } from './videoExecution.js';
import { videoReviewStages, applyVideoReviewAction } from '../../lib/creative/creativeDirectorVideoReview.js';
import { runVideoAssembly, validateVideoCut } from './videoAssembly.js';
import { addItem } from '../mediaCollections.js';
const exec = promisify(execFile);
let ffmpeg;
let ffprobe;

// A timed-out assembly keeps the shared project id in flight and writes through
// the same mocks the next case resets. Invalidate the superseded project, wait
// until that run and its ffmpeg child have stopped, then install the next fixture.
function ownAssembly(promise) {
  const tracked = promise.finally(() => { if (state.owned === tracked) state.owned = null; });
  state.owned = tracked;
  return promise;
}

async function drainOwnedAssembly() {
  const jobId = state.project?.videoExecution?.assembly?.jobId ?? null;
  if (state.project?.videoExecution) {
    state.project = {
      ...state.project,
      status: 'paused',
      videoExecution: { ...state.project.videoExecution, authorized: false },
    };
  }
  const owned = state.owned;
  state.owned = null;
  if (owned) await owned.catch(() => {});
  if (!jobId) return;
  const { cancelRender, getRenderJobStatus } = await import('../videoTimeline/local.js');
  let signalled = false;
  while (['running', 'pending'].includes(getRenderJobStatus(jobId)?.status)) {
    if (!signalled) signalled = cancelRender(jobId) === true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

beforeAll(async () => {
  ffmpeg = await findFfmpeg();
  ffprobe = await findFfprobe();
  if (!ffmpeg || !ffprobe) return;
  await Promise.all(['videos', 'music', 'video-thumbnails'].map(dir => mkdir(join(state.root, dir), { recursive: true })));
  for (const [index, color] of ['red', 'blue'].entries()) await exec(ffmpeg, ['-y', '-f', 'lavfi', '-i', `color=c=${color}:s=64x64:r=24:d=3`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', join(state.root, 'videos', `reactor-${index}.mp4`)]);
  await exec(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', join(state.root, 'music', 'example-bed.wav')]);
}, 30000);
afterAll(async () => {
  await drainOwnedAssembly();
  await rm(state.root, { recursive: true, force: true });
});
beforeEach(async () => {
  await drainOwnedAssembly();
  state.collection = [];
  state.author = null;
  state.tracks = [{ id: 'example-track', audioFilename: 'example-bed.wav' }];
  state.history = [0, 1].map(i => ({ id: `00000000-0000-4000-8000-00000000000${i}`, filename: `reactor-${i}.mp4`, width: 64, height: 64, fps: 24, numFrames: 72, modelId: 'reactor' }));
  state.project = { id: 'example-video', name: 'Example short', workspace: 'video', videoOwnerInstanceId: 'example-owner', status: 'rendering', targetDurationSeconds: 5,
    collectionId: 'example-collection', videoDraft: { durationRange: { min: 5, max: 6 }, audio: { mode: 'silent' }, transition: 'fade', sources: [], reviewPolicy: 'autonomous' },
    treatment: { script: 'A color study.', artifact: { revision: 1 }, scenes: [0, 1].map(i => ({ sceneId: `shot-${i}`, order: i, status: 'accepted', renderedJobId: `00000000-0000-4000-8000-00000000000${i}`, durationSeconds: 3 })) },
    videoExecution: { authorized: true, choices: { audio: { mode: 'silent' } }, attempts: [] } };
  state.project.videoExecution.inputRevision = videoConfigurationRevision(state.project);
});
const requireFfmpeg = context => { if (!ffmpeg || !ffprobe) context.skip(); };

it('assembles a one-minute standalone cut from fake Reactor clips through real Timeline and links reusable outputs', async context => {
  requireFfmpeg(context);
  const targetDurationSeconds = 60;
  const editFps = 24;
  state.project.targetDurationSeconds = targetDurationSeconds;
  state.project.videoDraft.durationRange = { min: targetDurationSeconds, max: 180 };
  state.project.treatment.scenes = Array.from({ length: 20 }, (_, order) => ({ ...state.project.treatment.scenes[order % 2], sceneId: `shot-${order}`, order }));
  state.project.videoExecution.inputRevision = videoConfigurationRevision(state.project);
  await ownAssembly(runVideoAssembly('example-video'));
  expect(state.project.failureReason).toBeNull();
  expect(state.project.status).toBe('complete');
  expect(state.project.finalVideoId).not.toBe('00000000-0000-4000-8000-000000000001');
  const { audioMode, durationSeconds, filename } = state.project.videoFinalCut;
  expect(audioMode).toBe('silent');
  // MP4 container duration can round across FFmpeg versions. Count decoded frames separately.
  expect(Math.abs(durationSeconds - targetDurationSeconds)).toBeLessThanOrEqual(0.001);
  const output = join(state.root, 'videos', filename);
  const { stdout } = await exec(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', output,
  ]);
  expect(Number(stdout.trim())).toBe(targetDurationSeconds * editFps);
  const { getProject } = await import('../videoTimeline/local.js');
  const timeline = await getProject(state.project.timelineProjectId);
  expect(timeline.segments).toHaveLength(20);
  expect(timeline.segments.reduce((sum, segment) => sum + segment.outSec - segment.inSec, 0)).toBe(targetDurationSeconds);
  expect(timeline.segments[0].fadeOutSec).toBe(0.25);
  expect(await hasAudioStream(output)).toBe(false);
  expect(state.collection).toEqual([{ kind: 'video', ref: state.project.finalVideoId }]);
}, 30000);

it.for([
  { code: 'success', error: null },
  { code: 'ERR_DUPLICATE', error: 'Video is already in the collection' },
  { code: 'ERR_NOT_FOUND', error: 'Collection no longer exists' },
])('delivers the approved rough/final artifacts without rerendering when collection filing returns $code', async ({ code, error }, context) => {
  requireFfmpeg(context);
  state.project.videoDraft.reviewPolicy = 'review';
  state.project.videoExecution.inputRevision = videoConfigurationRevision(state.project);
  const approve = stage => {
    const row = videoReviewStages(state.project).find(item => item.stage === stage);
    state.project = applyVideoReviewAction(state.project, { action: 'approve', stage, revision: row.revision }, 'example-owner').project;
  };
  approve('script-shot-plan');
  await ownAssembly(runVideoAssembly('example-video'));
  expect(state.project.status).toBe('stitching');
  expect(state.project.videoRoughCut.videoId).toBeTruthy();
  expect(state.project.videoFinalCut).toBeUndefined();
  const rendered = state.history.length;
  approve('rough-cut');
  await ownAssembly(runVideoAssembly('example-video'));
  expect(state.project.videoFinalCut.videoId).toBe(state.project.videoRoughCut.videoId);
  expect(state.project.finalVideoId).toBeUndefined();
  approve('final-cut');
  const { videoRoughCut, videoFinalCut } = state.project;
  if (error) addItem.mockRejectedValueOnce(Object.assign(new Error(error), { code }));
  const log = vi.spyOn(console, 'log');
  try {
    await ownAssembly(runVideoAssembly('example-video'));
    const collectionWarnings = log.mock.calls.filter(([message]) => message?.startsWith?.('⚠️ CD video assembly addItem failed:'));
    expect(collectionWarnings).toEqual(code === 'ERR_NOT_FOUND' ? [[`⚠️ CD video assembly addItem failed: ${error}`]] : []);
  } finally {
    log.mockRestore();
  }
  expect(addItem).toHaveBeenLastCalledWith(state.project.collectionId, { kind: 'video', ref: videoFinalCut.videoId });
  expect(state.project.status).toBe('complete');
  expect(state.project.failureReason).toBeNull();
  expect(state.project.finalVideoId).toBe(videoFinalCut.videoId);
  expect(state.project.videoRoughCut).toEqual(videoRoughCut);
  expect(state.project.videoFinalCut).toEqual(videoFinalCut);
  expect(state.history.length).toBe(rendered);
}, 30000);

it('assembles directive clips and repeats an imported standalone soundtrack in the reusable Timeline', async context => {
  requireFfmpeg(context);
  state.project.directive = { goal: 'Example cut' };
  state.project.plan = { steps: [0, 1].map(i => ({ stepId: `clip-${i}`, toolName: 'media_enqueueVideoJob', status: 'done', args: { params: { durationSeconds: 3 } }, result: { jobId: `00000000-0000-4000-8000-00000000000${i}` } })) };
  await exec(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'sine=frequency=1200:duration=1.5', join(state.root, 'speech.wav')]);
  state.project.voiceOverLines = [{ id: 'narration', text: 'Example.', voice: 'piper:example', startSec: 1.5, gainDb: 0, duck: true }];
  state.project.videoDraft.audio = { mode: 'imported', trackId: 'example-track' };
  state.project.videoExecution.choices.audio = { ...state.project.videoDraft.audio, filename: 'example-bed.wav' };
  state.project.videoExecution.inputRevision = videoConfigurationRevision(state.project);
  await ownAssembly(runVideoAssembly('example-video'));
  expect(state.project.failureReason).toBeNull();
  expect(state.project.status).toBe('complete');
  const { getProject } = await import('../videoTimeline/local.js');
  const timeline = await getProject(state.project.timelineProjectId);
  expect(timeline.segments.map(segment => segment.outSec)).toEqual([3, 2]);
  expect(timeline.audio.tracks.map(track => track.durationSec)).toEqual([2, 2, 1]);
  expect(timeline.audio.clipVolume).toBe(0);
  const { previewDirectorVoices } = await import('./voiceOverPreview.js');
  const preview = await previewDirectorVoices(state.project, { startSec: 1 });
  expect(preview.subarray(4, 8).toString()).toBe('ftyp');
  const cut = join(state.root, 'videos', state.project.videoFinalCut.filename);
  const { stdout } = await exec(ffmpeg, ['-v', 'error', '-i', cut, '-map', '0:a', '-ar', '24000', '-ac', '1', '-f', 'f32le', 'pipe:1'], { encoding: 'buffer' });
  // Measure each synthetic tone independently, including while the voice overlaps the music.
  const level = (seconds, hz) => {
    let re = 0;
    let im = 0;
    for (let i = 0; i < 2400; i++) {
      const sample = stdout.readFloatLE((Math.round(seconds * 24000) + i) * 4);
      const angle = 2 * Math.PI * hz * i / 24000;
      re += sample * Math.cos(angle);
      im += sample * Math.sin(angle);
    }
    return Math.hypot(re, im) / 1200;
  };
  expect(level(2.4, 1200)).toBeGreaterThan(0.08);
  expect(level(0.7, 1200)).toBeLessThan(0.005);
  expect(20 * Math.log10(level(2.4, 440) / level(0.7, 440))).toBeCloseTo(-8, 0);
  expect(20 * Math.log10(level(4.5, 440) / level(0.7, 440))).toBeCloseTo(0, 0);
}, 30000);

it('pauses before any cut renders when a voice-over line has no voice, and names it', async context => {
  requireFfmpeg(context);
  state.project.voiceOverLines = [{ id: 'narration', text: 'Example.', voice: 'piper:removed', startSec: 1.5 }];
  state.project.videoDraft.audio = { mode: 'imported', trackId: 'example-track' };
  state.project.videoExecution.choices.audio = { ...state.project.videoDraft.audio, filename: 'example-bed.wav' };
  state.project.videoExecution.inputRevision = videoConfigurationRevision(state.project);
  await ownAssembly(runVideoAssembly('example-video'));
  expect(state.project).toMatchObject({ status: 'paused', failureReason: expect.stringMatching(/“Example\.” at 0:01\.50: Voice unavailable/) });
  expect(state.project.timelineProjectId).toBeUndefined();
  // The composition path refuses before its author is asked.
  state.author = {};
  state.project.videoDraft.composition = { snapToBeats: true };
  state.project.status = 'rendering';
  state.project.videoExecution.inputRevision = videoConfigurationRevision(state.project);
  await ownAssembly(runVideoAssembly('example-video'));
  const { startVideoComposition } = await import('./videoComposition.js');
  await startVideoComposition('example-video', { providerId: 'fixture-provider', model: 'fixture-model' });
  await vi.waitFor(() => expect(state.project.videoComposition.running).toBeNull(), { timeout: 10000 });
  expect(state.project.videoComposition.error).toMatch(/“Example\.” at 0:01\.50/);
  expect(state.author.prompt).toBeUndefined();
}, 30000);

it('rejects missing, corrupt, out-of-range and missing-audio finals even when history claims completion', async context => {
  requireFfmpeg(context);
  const entry = state.history[0];
  await expect(validateVideoCut(state.project, { ...entry, filename: 'missing.mp4' })).rejects.toThrow(/not playable/);
  await writeFile(join(state.root, 'videos', 'corrupt.mp4'), 'not video');
  await expect(validateVideoCut(state.project, { ...entry, filename: 'corrupt.mp4' })).rejects.toThrow(/not playable/);
  await expect(validateVideoCut(state.project, entry)).rejects.toThrow(/outside the requested/);
  state.project.targetDurationSeconds = 3;
  state.project.videoDraft.durationRange = { min: 3, max: 3 };
  state.project.videoExecution.choices.audio.mode = 'native';
  await expect(validateVideoCut(state.project, entry)).rejects.toThrow(/missing its requested audio/);
});


it('mutes a selected shot in the real cut while retaining the next shot audio', async context => {
  requireFfmpeg(context);
  await exec(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=green:s=64x64:r=24:d=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(state.root, 'videos', 'native.mp4')]);
  state.history.forEach(row => { row.filename = 'native.mp4'; });
  state.project.videoDraft.audio = { mode: 'native' };
  state.project.videoDraft.transition = 'cut';
  state.project.videoExecution.choices.audio = { mode: 'native' };
  state.project.treatment.scenes[0].muteAudio = true;
  state.project.videoExecution.inputRevision = videoConfigurationRevision(state.project);
  await ownAssembly(runVideoAssembly('example-video'));
  expect(state.project.failureReason).toBeNull();
  expect(state.project.status).toBe('complete');
  const output = join(state.root, 'videos', state.project.videoFinalCut.filename);
  const rms = async start => {
    const { stdout } = await exec(ffmpeg, ['-v', 'error', '-ss', String(start), '-i', output, '-t', '0.5', '-vn', '-ac', '1', '-ar', '8000', '-f', 'f32le', 'pipe:1'], { encoding: 'buffer' });
    let square = 0;
    for (let i = 0; i < stdout.length; i += 4) square += stdout.readFloatLE(i) ** 2;
    return Math.sqrt(square / (stdout.length / 4));
  };
  expect(await rms(1)).toBeLessThan(0.0001);
  expect(await rms(4)).toBeGreaterThan(0.01);
}, 30000);

// Regression: the second accepted shot wins even though the old 2.5s seek is in shot one.
it('uses the highest-scoring accepted scene midpoint on a three-scene timeline', async context => {
  requireFfmpeg(context);
  state.project.targetDurationSeconds = 9;
  state.project.videoDraft.durationRange = { min: 9, max: 10 };
  state.project.treatment.scenes = [0, 1, 0].map((clip, order) => ({
    ...state.project.treatment.scenes[clip], sceneId: `shot-${order}`, order,
    evaluation: { score: [0.2, 0.9, 0.3][order] },
  }));
  state.project.videoExecution.inputRevision = videoConfigurationRevision(state.project);
  await ownAssembly(runVideoAssembly('example-video'));
  expect(state.project.failureReason).toBeNull();
  const final = state.history.find(item => item.id === state.project.finalVideoId);
  const { stdout } = await exec(ffmpeg, ['-v', 'error', '-i', join(state.root, 'video-thumbnails', final.thumbnail), '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer' });
  expect(stdout[2]).toBeGreaterThan(200);
  expect(stdout[0]).toBeLessThan(30);
}, 30000);

it('drains a superseded assembly before the next case reuses the project and files', async context => {
  requireFfmpeg(context);
  state.project.targetDurationSeconds = 60;
  state.project.videoDraft.durationRange = { min: 60, max: 180 };
  state.project.treatment.scenes = Array.from({ length: 20 }, (_, order) => ({ ...state.project.treatment.scenes[order % 2], sceneId: `shot-${order}`, order }));
  state.project.videoExecution.inputRevision = videoConfigurationRevision(state.project);
  const owned = ownAssembly(runVideoAssembly('example-video'));
  const { getRenderJobStatus } = await import('../videoTimeline/local.js');
  await vi.waitFor(() => {
    const jobId = state.project.videoExecution?.assembly?.jobId;
    expect(['running', 'pending'].includes(getRenderJobStatus(jobId)?.status)).toBe(true);
  }, { timeout: 20000, interval: 20 });
  await drainOwnedAssembly();
  const sentinel = { id: 'next-case', marker: 'stable-next-case' };
  state.project = sentinel;
  state.history = [{ id: 'next-history' }];
  const sentinelFile = join(state.root, 'videos', 'next-case-owned.txt');
  await writeFile(sentinelFile, 'owned by the next case');
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(state.project).toBe(sentinel);
  expect(state.history).toEqual([{ id: 'next-history' }]);
  const { readFile } = await import('node:fs/promises');
  expect(await readFile(sentinelFile, 'utf8')).toBe('owned by the next case');
  await expect(owned).resolves.toBeUndefined();
}, 30000);


it('authors, regenerates, and delivers the accepted composition on beat-snapped cuts without a Music Video project', async context => {
  requireFfmpeg(context);
  const { startVideoComposition, acceptVideoComposition, videoCompositionProof } = await import('./videoComposition.js');
  const fixture = join(state.root, 'composition.mp4');
  await exec(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=green:s=64x64:r=24:d=5', '-f', 'lavfi', '-i',
    'sine=frequency=440:duration=5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', fixture]);
  state.author = { fixture };
  state.project.userStory = 'Animate the studio title.';
  state.project.styleSpec = 'Kinetic type over the selected shots.';
  state.project.videoDraft.composition = { snapToBeats: true };
  // The linked source issue no longer exists: the rough cut still has to run.
  state.project.sourceIssueId = 'iss-deleted-source';
  state.project.videoDraft.audio = { mode: 'imported', trackId: 'example-track' };
  state.project.videoExecution.choices.audio = { ...state.project.videoDraft.audio, filename: 'example-bed.wav' };
  state.project.videoExecution.limits = { maxAgentCalls: 2 };
  state.project.videoExecution.inputRevision = videoConfigurationRevision(state.project);
  try {
    const id = state.project.id;
    await ownAssembly(runVideoAssembly(id));
    expect(state.project.status).toBe('stitching');
    expect(state.project.videoRoughCut).toBeUndefined();
    expect(state.author.prompt).toBeUndefined();
    const input = { providerId: 'fixture-provider', model: 'fixture-model', filmLook: { grain: 0.25 }, shotLooks: { 'shot-1': { grain: 0 } } };
    const generate = async () => {
      const started = await startVideoComposition(id, input);
      expect(started.videoComposition.running).toBeTruthy();
      await vi.waitFor(() => expect(state.project.videoComposition.running).toBeNull(), { timeout: 10000 });
      expect(state.project.videoComposition.error).toBeNull();
      return state.project.videoComposition.candidate;
    };
    await expect(startVideoComposition(id, { ...input, model: 'unavailable-model' })).rejects.toMatchObject({ status: 409 });
    const initial = await generate();
    const fresh = await generate();
    expect(fresh.version).not.toBe(initial.version);
    expect(state.author.prompt).toContain(state.project.userStory);
    expect(state.author.prompt).toContain(state.project.styleSpec);
    const [first, second] = state.author.render.project.scenes;
    expect(first.videoHistoryId).toBe(state.history[0].id);
    expect(second.videoHistoryId).toBe(state.history[1].id);
    expect(state.author.render.project.filmLook).toEqual(input.filmLook);
    expect(second.filmLook).toEqual(input.shotLooks['shot-1']);
    expect(second.startSec).toBe(68 / 24);
    expect(first.endSec).toBe(second.startSec);
    const preview = await readFile(await videoCompositionProof(id, fresh.version));
    await expect(acceptVideoComposition(id, initial.version)).rejects.toMatchObject({ status: 404 });
    await acceptVideoComposition(id, fresh.version);
    await vi.waitFor(() => expect(state.project.finalVideoId).toBe(fresh.version), { timeout: 10000 });
    const final = state.history.find(entry => entry.id === fresh.version);
    expect(await readFile(join(state.root, 'videos', final.filename))).toEqual(preview);
  } finally {
    if (state.project.videoComposition?.running) {
      await vi.waitFor(() => expect(state.project.videoComposition.running).toBeNull(), { timeout: 10000 });
    }
  }
}, 30000);
