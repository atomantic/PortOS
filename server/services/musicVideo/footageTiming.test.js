/**
 * Footage concat timing & master-audio coverage against real ffmpeg (#24254):
 * exercises the production `renderMusicVideo` (`footagePipeline`) and
 * `startExcerptRender` (`launchFootageExcerpt`) paths on synthetic media so
 * cumulative frame-grid cut placement, end frame count, AAC audio coverage,
 * late-cut excerpts, looping/non-looping, offset/speed edits, mixed shot
 * lengths, and intentionally shorter masters stay verified end to end.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync, mockTestIdentity } from '../../lib/mockPathsDataRoot.js';
import { waitForMusicVideoRenderDrain } from '../../test/musicVideoRenderDrain.js';

const ROOT = () => lazyTempDataRoot('mv-footage-timing-test-');
// Render cleanup retires files under a mood-board lock; no boards here.
vi.mock('../../lib/db.js', async (load) => (await import('../../lib/mockPathsDataRoot.js')).mockEmptyDatabase(await load()));
vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../instanceIdentity.js', () => mockTestIdentity());
vi.mock('./productionReview.js', async (load) => ({ ...(await load()), assertProductionApproval: vi.fn() }));
vi.mock('../mediaCollectionRules.js', () => ({ fileOwnedMediaBestEffort: vi.fn(async () => {}), videoItem: (id) => ({ kind: 'video', id }) }));
vi.mock('../htmlComposition/encode.js', () => ({ encodeFileContactSheetAtTimes: vi.fn(async () => {}) }));

const { PATHS } = await import('../../lib/fileUtils.js');
const { saveHistory, loadHistory } = await import('../videoGen/history.js');
const { createProject, getProject, mutateProjectRecord } = await import('./projects/projects.js');
const { renderMusicVideo } = await import('./render/render.js');
const { startExcerptRender } = await import('./render/excerptRender.js');
const { musicVideoEvents } = await import('./events.js');

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
})();

const FPS = 24;
const AAC_PACKET_SEC = 1024 / 48000;
const AUDIO_COVERAGE_TOLERANCE_SEC = 1 / FPS + AAC_PACKET_SEC + 0.005;

const runFfmpeg = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { maxBuffer: 64 * 1024 * 1024 });

function decodeLumaPerFrame(videoPath) {
  const raw = runFfmpeg(['-i', videoPath, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
  return Array.from(raw);
}

function cutFramesFromLuma(luma) {
  const bits = luma.map((v) => (v >= 128 ? 1 : 0));
  const cuts = [];
  for (let i = 1; i < bits.length; i++) {
    if (bits[i] !== bits[i - 1]) cuts.push(i);
  }
  return cuts;
}

function probeStreams(videoPath) {
  const out = execFileSync('ffprobe', [
    '-v', 'error', '-count_frames', '-show_streams', '-of', 'json', videoPath,
  ]).toString();
  const { streams } = JSON.parse(out);
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  return {
    videoFrames: Number(video.nb_read_frames),
    videoDurationSec: Number(video.duration),
    audioDurationSec: Number(audio.duration),
  };
}

function waitForRenderEvent(eventName, match) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      musicVideoEvents.off(eventName, onEvent);
      reject(new Error(`Timed out waiting for ${eventName}`));
    }, 30_000);
    const onEvent = (payload) => {
      if (!match(payload)) return;
      clearTimeout(timer);
      musicVideoEvents.off(eventName, onEvent);
      resolve(payload);
    };
    musicVideoEvents.on(eventName, onEvent);
  });
}

async function createFootageProject({ name, audioFilename, audioDurationSec, scenes }) {
  const created = await createProject({ name });
  const { project } = await mutateProjectRecord(created.id, (current) => ({
    project: {
      ...current,
      uploadedAudioFilename: audioFilename,
      audioAnalysis: { durationSec: audioDurationSec, beats: [] },
      composition: { mode: 'concat' },
      scenes,
    },
  }));
  return project;
}

beforeAll(async () => {
  if (!hasFfmpeg) return;
  mkdirSync(PATHS.videos, { recursive: true });
  mkdirSync(PATHS.videoThumbnails, { recursive: true });
  mkdirSync(PATHS.music, { recursive: true });
  // Two 2s, 96x54, 24fps H.264 clips (black and white) plus two 48kHz sine masters.
  runFfmpeg(['-f', 'lavfi', '-i', `color=c=black:s=96x54:r=${FPS}:d=2`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(PATHS.videos, 'black.mp4')]);
  runFfmpeg(['-f', 'lavfi', '-i', `color=c=white:s=96x54:r=${FPS}:d=2`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(PATHS.videos, 'white.mp4')]);
  runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=10.1', '-y', join(PATHS.music, 'master-10_1.wav')]);
  runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3.5', '-y', join(PATHS.music, 'master-3_5.wav')]);
  await saveHistory([
    { id: 'clip-black', filename: 'black.mp4', width: 96, height: 54, fps: FPS, numFrames: 48 },
    { id: 'clip-white', filename: 'white.mp4', width: 96, height: 54, fps: FPS, numFrames: 48 },
  ]);
});

afterEach(waitForMusicVideoRenderDrain);
afterAll(cleanupTempDataRoots);

describe.skipIf(!hasFfmpeg)('footage concat timing (#24254)', () => {
  const tenAlternatingScenes = () => Array.from({ length: 10 }, (_, i) => ({
    sceneId: `s${i}`,
    order: i,
    startSec: Number((i * 1.01).toFixed(4)),
    endSec: Number(((i + 1) * 1.01).toFixed(4)),
    beatAligned: true,
    videoHistoryId: i % 2 === 0 ? 'clip-black' : 'clip-white',
    loop: false,
    frameFit: 'fill',
  }));

  it('aligns cumulative cuts on the frame grid, preserves master audio, and keeps late-cut excerpts in sync', async () => {
    const project = await createFootageProject({
      name: 'Ten Alternating 1.01s',
      audioFilename: 'master-10_1.wav',
      audioDurationSec: 10.1,
      scenes: tenAlternatingScenes(),
    });

    // 1. Production footage final render through renderMusicVideo -> footagePipeline.
    const renderDone = waitForRenderEvent('render', (ev) => ev.projectId === project.id);
    await renderMusicVideo(project.id);
    const renderEvent = await renderDone;
    expect(renderEvent.status).toBe('completed');

    const settled = await getProject(project.id);
    const history = await loadHistory();
    const finalEntry = history.find((item) => item.id === settled.renderHistoryId);
    expect(finalEntry).toBeTruthy();

    const finalPath = join(PATHS.videos, finalEntry.filename);
    const luma = decodeLumaPerFrame(finalPath);
    const cuts = cutFramesFromLuma(luma);
    const expectedCuts = Array.from({ length: 9 }, (_, i) => Math.round(((i + 1) * 1.01) * FPS));
    expect(cuts).toEqual(expectedCuts); // [24, 48, 73, 97, 121, 145, 170, 194, 218]

    const expectedTotalFrames = Math.round(10.1 * FPS); // 242
    const probed = probeStreams(finalPath);
    expect(luma).toHaveLength(expectedTotalFrames);
    expect(probed.videoFrames).toBe(expectedTotalFrames);
    // Audio covers the quantized final picture within 1 frame + 1 AAC packet.
    const expectedVideoSec = expectedTotalFrames / FPS;
    expect(Math.abs(probed.audioDurationSec - expectedVideoSec)).toBeLessThanOrEqual(AUDIO_COVERAGE_TOLERANCE_SEC);
    // Reported timeline agrees with encoded frames.
    expect(finalEntry.numFrames).toBe(expectedTotalFrames);
    expect(finalEntry.songDurationSec).toBeCloseTo(expectedVideoSec, 4);

    // 2. Production footage excerpt crossing the 9th cut (frame 218 = 9.0833s) through startExcerptRender -> launchFootageExcerpt.
    const excerptStartSec = 8.5; // exact frame 204
    const excerptEndSec = 10.1; // clamps to frame-rounded end 242/24 = 10.0833s
    const excerptDone = waitForRenderEvent('excerpt-render', (ev) => ev.projectId === project.id);
    const { excerptId } = await startExcerptRender(project.id, { startSec: excerptStartSec, endSec: excerptEndSec });
    const excerptEvent = await excerptDone;
    expect(excerptEvent.status).toBe('complete');

    const withExcerpt = await getProject(project.id);
    const record = withExcerpt.excerpts.find((item) => item.id === excerptId);
    expect(record?.status).toBe('complete');

    const excerptPath = join(PATHS.videos, record.filename);
    const excerptLuma = decodeLumaPerFrame(excerptPath);
    const excerptCuts = cutFramesFromLuma(excerptLuma);
    const excerptStartFrame = Math.round(excerptStartSec * FPS); // 204
    expect(excerptCuts).toEqual([expectedCuts[8] - excerptStartFrame]); // [14]

    const expectedExcerptFrames = expectedTotalFrames - excerptStartFrame; // 38
    const excerptProbed = probeStreams(excerptPath);
    expect(excerptLuma).toHaveLength(expectedExcerptFrames);
    expect(excerptProbed.videoFrames).toBe(expectedExcerptFrames);
    expect(Math.abs(excerptProbed.audioDurationSec - expectedExcerptFrames / FPS)).toBeLessThanOrEqual(AUDIO_COVERAGE_TOLERANCE_SEC);
    // Excerpt record sections agree with the frame-gridded cut boundary (218/24 = 9.083s).
    expect(record.sections).toEqual([
      expect.objectContaining({ sceneId: 's8', layer: 'footage', startSec: 8.5, endSec: 9.083 }),
      expect.objectContaining({ sceneId: 's9', layer: 'footage', startSec: 9.083, endSec: 10.083 }),
    ]);
  });

  it('preserves looping, non-looping, offset/speed edits, and mixed shot lengths on the frame grid', async () => {
    // Mixed lengths summing to 6.70s:
    // s0: 3.03s looping (2s black clip looped across >2s)
    // s1: 0.62s non-looping with speedFps=24 (2x speed -> 1.0s) and offsetFrames=12 (inSec=0.25 -> 0.75s playable)
    // s2: 1.55s non-looping with offsetFrames=-6 (leadSec=0.25)
    // s3: 1.50s non-looping
    const durations = [3.03, 0.62, 1.55, 1.50];
    const cumulative = durations.reduce((acc, d) => [...acc, Number(((acc.at(-1) || 0) + d).toFixed(4))], []);
    const project = await createFootageProject({
      name: 'Mixed Edits',
      audioFilename: 'master-10_1.wav',
      audioDurationSec: 10.1,
      scenes: [
        { sceneId: 's0', order: 0, startSec: 0, endSec: cumulative[0], beatAligned: true, videoHistoryId: 'clip-black', loop: true, frameFit: 'fill' },
        { sceneId: 's1', order: 1, startSec: cumulative[0], endSec: cumulative[1], beatAligned: true, videoHistoryId: 'clip-white', loop: false, speedFps: 24, offsetFrames: 12, frameFit: 'fill' },
        { sceneId: 's2', order: 2, startSec: cumulative[1], endSec: cumulative[2], beatAligned: true, videoHistoryId: 'clip-black', loop: false, offsetFrames: -6, frameFit: 'fill' },
        { sceneId: 's3', order: 3, startSec: cumulative[2], endSec: cumulative[3], beatAligned: true, videoHistoryId: 'clip-white', loop: false, frameFit: 'fill' },
      ],
    });

    const renderDone = waitForRenderEvent('render', (ev) => ev.projectId === project.id);
    await renderMusicVideo(project.id);
    expect((await renderDone).status).toBe('completed');

    const settled = await getProject(project.id);
    const finalEntry = (await loadHistory()).find((item) => item.id === settled.renderHistoryId);
    const finalPath = join(PATHS.videos, finalEntry.filename);
    const luma = decodeLumaPerFrame(finalPath);
    const expectedCuts = cumulative.slice(0, -1).map((sec) => Math.round(sec * FPS));
    const expectedTotalFrames = Math.round(cumulative.at(-1) * FPS);

    expect(cutFramesFromLuma(luma)).toEqual(expectedCuts);
    expect(luma).toHaveLength(expectedTotalFrames);
    const probed = probeStreams(finalPath);
    expect(probed.videoFrames).toBe(expectedTotalFrames);
    expect(Math.abs(probed.audioDurationSec - expectedTotalFrames / FPS)).toBeLessThanOrEqual(AUDIO_COVERAGE_TOLERANCE_SEC);
    expect(finalEntry.numFrames).toBe(expectedTotalFrames);
    expect(finalEntry.songDurationSec).toBeCloseTo(expectedTotalFrames / FPS, 4);
  });

  it('honors an intentionally shorter master audio without drifting earlier cuts', async () => {
    const project = await createFootageProject({
      name: 'Shorter Master',
      audioFilename: 'master-3_5.wav',
      audioDurationSec: 3.5,
      scenes: tenAlternatingScenes(),
    });

    const renderDone = waitForRenderEvent('render', (ev) => ev.projectId === project.id);
    await renderMusicVideo(project.id);
    expect((await renderDone).status).toBe('completed');

    const settled = await getProject(project.id);
    const finalEntry = (await loadHistory()).find((item) => item.id === settled.renderHistoryId);
    const finalPath = join(PATHS.videos, finalEntry.filename);
    const luma = decodeLumaPerFrame(finalPath);
    const probed = probeStreams(finalPath);

    // Earlier cuts (1.01s -> 24, 2.02s -> 48, 3.03s -> 73) remain exact on the frame grid.
    expect(cutFramesFromLuma(luma)).toEqual([24, 48, 73]);
    // `-shortest` ends the render at the 3.5s master (84 frames), not the 10.08s picture.
    expect(Math.abs(probed.videoFrames - Math.round(3.5 * FPS))).toBeLessThanOrEqual(1);
    expect(Math.abs(probed.audioDurationSec - 3.5)).toBeLessThanOrEqual(AUDIO_COVERAGE_TOLERANCE_SEC);
    expect(finalEntry.numFrames).toBe(Math.round(3.5 * FPS));
    expect(finalEntry.songDurationSec).toBeCloseTo(3.5, 4);
  });
});
