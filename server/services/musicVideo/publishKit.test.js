/**
 * Publishing kit build + copy (#9281), through the real project store and a
 * real ffmpeg: the build refuses without a final render, turns a finished
 * render into the platform encodes, thumbnails, captions and chapters on the
 * record, and a rebuild frees the files the previous kit made. The copy is
 * one provider call (injected here) whose JSON lands editable on the kit.
 *
 * Cost (#25667): nearly all of this file is real ffmpeg work the cases assert
 * on (loudness measures of full-length audio, thumbnail frame cuts, 1080x1920
 * encodes), and the 25s teaser floor keeps the master at 36s. Source fixtures
 * are encoded once and copied; kit builds are awaited on their terminal frame.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-mv-publish-kit-'),
}));

const { PATHS } = await import('../../lib/paths.js');
const { maintenance } = await import('../../lib/maintenanceAdmission.js');
const ffmpegService = await import('../../lib/ffmpeg.js');
const { findFfmpeg, runFfmpegProcess } = ffmpegService;
const projects = await import('./projects/projects.js');
const { loadHistory, saveHistory } = await import('../videoGen/history.js');
const kit = await import('./publishKit.js');
const frames = await import('./thumbnailFrames.js');
const excerptRender = await import('./render/excerptRender.js');
const { captureMusicVideoEvidence } = await import('../../lib/musicVideo/musicVideoDependencies.js');
const { publishCropRect } = await import('../../lib/musicVideo/musicVideoPublishCrop.js');
const validation = await import('../../lib/musicVideo/routeValidation/publish.js');
const ffmpeg = await findFfmpeg();
const watchedBuilds = new Set();
const startPublishKitBuild = kit.startPublishKitBuild.bind(kit);
vi.spyOn(kit, 'startPublishKitBuild').mockImplementation(async (id, ...rest) => {
  watchedBuilds.add(id);
  return startPublishKitBuild(id, ...rest);
});

// A timed-out encode keeps writing this file's shared video directory. Cancel
// the job and wait until it has left the active set before the next case runs.
async function drainPublishKitBuilds() {
  for (const id of watchedBuilds) {
    const active = kit.getActivePublishKitBuild(id);
    if (active) kit.cancelPublishKitBuild(active.jobId);
  }
  const pending = [...watchedBuilds].some(id => kit.getActivePublishKitBuild(id));
  if (!pending) return;
  await vi.waitFor(() => {
    expect([...watchedBuilds].every(id => kit.getActivePublishKitBuild(id) === null)).toBe(true);
  }, { timeout: 15000, interval: 20 });
}

// Resolves with the build's terminal SSE frame (complete/error/canceled), so a
// case waits on the build itself rather than polling the record against a
// ceiling that background file I/O can outrun on a loaded runner.
function buildEnded(jobId) {
  return new Promise((resolve, reject) => {
    const res = {
      writeHead() {},
      on() {},
      end() {},
      write(frame) {
        const payload = JSON.parse(frame.slice('data: '.length));
        if (payload.type !== 'progress') resolve(payload);
      },
    };
    if (!kit.attachPublishKitSseClient(jobId, res)) reject(new Error(`publishing kit job ${jobId} is not registered`));
  });
}

afterEach(drainPublishKitBuilds);
afterAll(() => cleanupTempDataRoots());

// Each distinct source is encoded once; a case gets its own copy, which a build or cleanup may remove.
const encodedFixtures = new Map();
async function copyFixture(target, inputArgs) {
  const key = inputArgs.join(' ');
  if (!encodedFixtures.has(key)) {
    await mkdir(join(PATHS.data, 'fixtures'), { recursive: true });
    const source = join(PATHS.data, 'fixtures', `${encodedFixtures.size}.mp4`);
    const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-hide_banner', '-loglevel', 'error', ...inputArgs, '-y', source] });
    expect(made.ok).toBe(true);
    encodedFixtures.set(key, source);
  }
  await copyFile(encodedFixtures.get(key), target);
}

// A test-pattern master with a tone: 320x180 at 1 fps. It carries a phone clip's tags (fake values), so
// every kit encode made from it has to drop them (#25714).
const copyMaster = (target, audio, durationSec) => copyFixture(target, [
  '-f', 'lavfi', '-i', `testsrc2=s=320x180:r=1:d=${durationSec}`, '-f', 'lavfi', '-i', audio,
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
  '-metadata', 'location=+37.7749-122.4194/', '-metadata', 'title=Example Title', '-metadata', 'comment=Example Comment',
]);

// Private tag keys in the container and every stream; a failed probe is null and fails the assertion, not an empty list.
async function privateTagKeys(path) {
  const tags = await ffmpegService.probeMediaTags(path);
  expect(tags).not.toBeNull();
  return Object.keys(tags).filter(key => /^(location|title|comment)/i.test(key)).sort();
}

const cue = (text, startSec, endSec) => ({ id: `lc-${startSec}`, text, startSec, endSec });
const scene = (startSec, endSec, sectionLabel, shotMode = 'performance') => ({ sceneId: `mvs-${startSec}`, order: startSec, startSec, endSec, sectionLabel, shotMode, takes: [] });

async function buildKit(id, options) {
  const { jobId } = await kit.startPublishKitBuild(id, options);
  expect((await buildEnded(jobId)).type).toBe('complete');
}

// The 25s teaser floor pins a 36s song, so the fixture shrinks per-second cost instead (#10479, #10643): 1 fps keeps
// the 1080x1920 vertical encode to ~25 frames, and 8 kHz audio cuts the AAC re-encode every kit encode repeats.
async function renderedProject(audio = 'sine=frequency=440:duration=36:sample_rate=8000') {
  const created = await projects.createProject({ name: 'Example Song' });
  await mkdir(PATHS.videos, { recursive: true });
  const filename = `master-${created.id.slice(3, 11)}.mp4`;
  await copyMaster(join(PATHS.videos, filename), audio, 36);
  await saveHistory([{ id: 'render-1', filename, durationSec: 36 }]);
  await projects.mutateProjectRecord(created.id, (current) => ({ project: {
    ...current,
    renderHistoryId: 'render-1',
    audioAnalysis: { durationSec: 36 },
    scenes: [scene(0, 12, 'Verse 1'), scene(12, 24, 'Chorus 1'), scene(24, 36, 'Outro', 'cutaway')],
    lyricCues: [cue('first verse line', 1, 4), cue('the chorus line', 13, 16), cue('last words', 25, 28)],
  } }));
  return created.id;
}

const publishFiles = async () => Promise.all([PATHS.videos, PATHS.videoThumbnails].map(async dir => (await readdir(dir)).sort()));

async function mediaTimeline(path) {
  const bin = await ffmpegService.findFfprobe();
  let output = '';
  const result = await runFfmpegProcess({ bin, onStdout: b => { output += b; }, args: [
    '-v', 'error', '-show_entries', 'stream=codec_type,start_time,duration,nb_frames', '-of', 'json', path,
  ] });
  expect(result.ok).toBe(true);
  const [video, audio] = JSON.parse(output).streams;
  return { video, audioEnd: Number(audio.start_time) + Number(audio.duration) };
}

async function deliveredAudio(path, { checkFades, startSec, endSec } = {}) {
  const filters = [
    ...(checkFades ? ['silencedetect=n=-24dB:d=0.01'] : []),
    'loudnorm=print_format=json',
  ];
  const result = await runFfmpegProcess({ bin: ffmpeg, returnStderr: true, stderrTailBytes: 4000, args: [
    '-hide_banner', '-nostats', '-copyts', '-i', path, '-vn', '-af', filters.join(','), '-f', 'null', '-',
  ] });
  expect(result.ok).toBe(true);
  const { input_i, input_tp } = JSON.parse(result.stderr.match(/\{[^{}]*"input_i"[^{}]*\}/)[0]);
  if (checkFades) {
    const onsets = [...result.stderr.matchAll(/silence_end: ([\d.]+)/g)].map(m => Number(m[1]));
    const offsets = [...result.stderr.matchAll(/silence_start: ([\d.]+)/g)].map(m => Number(m[1]));
    expect(onsets[0]).toBeGreaterThan(startSec);
    expect(onsets[0]).toBeLessThan(startSec + 0.08);
    expect(offsets.at(-1)).toBeGreaterThan(endSec - 0.6);
    expect(offsets.at(-1)).toBeLessThan(endSec - 0.01);
  }
  return { integratedLufs: Number(input_i), truePeakDb: Number(input_tp) };
}

describe('publishing kit build (#9281)', () => {
  it.skipIf(!ffmpeg)('exports just the song from zero without the credits or a hook offset', { timeout: 120000 }, async () => {
    const id = await renderedProject();
    await projects.mutateProjectRecord(id, current => ({ project: {
      ...current, audioAnalysis: { durationSec: 26 },
      creditsOutro: { enabled: true, title: 'Song', durationSec: 10 },
    } }));
    const master = (await loadHistory()).find(row => row.id === 'render-1').filename;
    // The source really carries the tags, so the stripped exports below are a real check.
    expect(await privateTagKeys(join(PATHS.videos, master))).toEqual(['comment', 'location', 'location-eng', 'title']);
    const { jobId } = await kit.startPublishKitBuild(id, { vertical: { mode: 'auto', span: 'song' } });
    expect((await buildEnded(jobId)).type).toBe('complete');
    const exports = (await projects.getProject(id)).publishKit.exports;
    const vertical = exports.find(e => e.kind === 'vertical-9x16');
    expect(vertical).toMatchObject({ layout: 'fit', startSec: 0, endSec: 26 });
    expect(await ffmpegService.probeVideoDuration(join(PATHS.videos, vertical.filename))).toBeCloseTo(26, 1);
    // Every encode the kit writes drops the master's location, title and comment tags (#25714).
    expect(exports.length).toBeGreaterThan(1);
    for (const exported of exports) expect(await privateTagKeys(join(PATHS.videos, exported.filename))).toEqual([]);
  });

  // Pins measured output metadata and no-upscale/aspect behavior through the actual build.
  // #23971: a 9:16 master scaled to 1080 high lands on an odd width (617) that libx264 rejects without force_divisible_by.
  it.skipIf(!ffmpeg).each([[1280, 720, 1280, 720], [1920, 1080, 1920, 1080], [640, 640, 640, 640], [768, 1344, 618, 1080]])('measures a %i × %i social export as %i × %i without stretching or upscaling', { timeout: 120000 }, async (width, height, outWidth, outHeight) => {
    const { id } = await projects.createProject({ name: 'Synthetic dimensions' });
    await mkdir(PATHS.videos, { recursive: true });
    const filename = `dimensions-${id}.mp4`;
    const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=s=${width}x${height}:r=1:d=1`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(PATHS.videos, filename)] });
    expect(made.ok).toBe(true);
    await saveHistory([{ id: `render-${id}`, filename, durationSec: 2 }]);
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, renderHistoryId: `render-${id}` } }));
    const { jobId } = await kit.startPublishKitBuild(id);
    expect((await buildEnded(jobId)).type).toBe('complete');
    const published = (await projects.getProject(id)).publishKit;
    expect(published.master).toMatchObject({ width, height, durationSec: 1 });
    const social = published.exports.find(e => e.kind === 'x-1080p');
    expect(social).toMatchObject({ width: outWidth, height: outHeight, label: 'X / social up to 1080p (12 Mbps)' });
    expect(await ffmpegService.probeVideoStreamInfo(join(PATHS.videos, social.filename))).toMatchObject({ width: outWidth, height: outHeight });
  });

  it.skipIf(!ffmpeg)('keeps full-size selected frames, caps the persisted list, and retains composed sources until released', { timeout: 120000 }, async () => {
    const id = await renderedProject();
    await expect(kit.capturePublishKitFrame(id, 36)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    const first = (await kit.capturePublishKitFrame(id, 2)).project.publishKit.frames[0];
    const sharp = (await import('sharp')).default;
    expect(await sharp(join(PATHS.videoThumbnails, first)).metadata()).toMatchObject({ width: 320, height: 180 });
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, publishKit: { ...current.publishKit,
      coverArt: { source: { kind: 'thumbnail', filename: first } },
    } } }));
    for (let i = 0; i < 12; i++) await kit.capturePublishKitFrame(id, i + 1);
    const saved = (await projects.getProject(id)).publishKit;
    expect(saved.frames).toHaveLength(12);
    expect(saved.frames).not.toContain(first);
    const { composeProjectCoverArt } = await import('./coverArt.js');
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, publishKit: { ...current.publishKit,
      coverArt: null, youtubeThumbnail: { source: { kind: 'thumbnail', filename: first } },
    } } }));
    await composeProjectCoverArt(id, { source: { kind: 'thumbnail', filename: first }, lettering: false });
    expect(existsSync(join(PATHS.videoThumbnails, first))).toBe(true);
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, publishKit: { ...current.publishKit, coverArt: null, youtubeThumbnail: null } } }));
    await kit.releaseKitFiles([first]);
    expect(existsSync(join(PATHS.videoThumbnails, first))).toBe(false);
    const evicted = saved.frames.at(-1);
    await kit.capturePublishKitFrame(id, 3);
    expect(existsSync(join(PATHS.videoThumbnails, evicted))).toBe(false);
  });

  it.skipIf(!ffmpeg)('copies the current Blender song frame losslessly and falls back to the master for stale or cleared frames', { timeout: 120000 }, async () => {
    const id = await renderedProject();
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, composition: { mode: 'blender' } } }));
    const film = await import('./blender/film.js');
    const { blenderFramesDir } = await import('./blender/renderIndex.js');
    const { blenderFrameName } = await import('../film/renderIndex.js');
    const directory = blenderFramesDir(id, 'shot-1', 'final');
    await mkdir(directory, { recursive: true });
    const original = join(directory, blenderFrameName(48, 'final'));
    const sharp = (await import('sharp')).default;
    await sharp({ create: { width: 640, height: 360, channels: 3, background: '#ff0000' } }).png().toFile(original);
    const state = { settings: { fps: 24 }, shots: [{ id: 'shot-1', start: 0, end: 12 }], renders: { 'shot-1': { final: { complete: true, stale: false } } } };
    const read = vi.spyOn(film, 'readBlenderFilm').mockResolvedValue(state);
    try {
      const clean = (await kit.capturePublishKitFrame(id, 2)).project.publishKit.frames[0];
      expect(await readFile(join(PATHS.videoThumbnails, clean))).toEqual(await readFile(original));
      state.renders['shot-1'].final.stale = true;
      const fallback = (await kit.capturePublishKitFrame(id, 2)).project.publishKit.frames[0];
      expect(await sharp(join(PATHS.videoThumbnails, fallback)).metadata()).toMatchObject({ width: 320, height: 180 });
      state.renders['shot-1'].final.stale = false;
      const cleared = (await kit.capturePublishKitFrame(id, 3)).project.publishKit.frames[0];
      expect(await sharp(join(PATHS.videoThumbnails, cleared)).metadata()).toMatchObject({ width: 320, height: 180 });
      // Capture times belong to the final video, which includes the lead-in before song time zero.
      state.shots.unshift({ id: 'lead', start: -1, end: 0 });
      state.renders.lead = { final: { complete: true, stale: false } };
      const leadDirectory = blenderFramesDir(id, 'lead', 'final');
      await mkdir(leadDirectory, { recursive: true });
      const leadOriginal = join(leadDirectory, blenderFrameName(-12, 'final'));
      await sharp({ create: { width: 640, height: 360, channels: 3, background: '#0000ff' } }).png().toFile(leadOriginal);
      const lead = (await kit.capturePublishKitFrame(id, 0.5)).project.publishKit.frames[0];
      expect(await readFile(join(PATHS.videoThumbnails, lead))).toEqual(await readFile(leadOriginal));
      const song = (await kit.capturePublishKitFrame(id, 3)).project.publishKit.frames[0];
      expect(await readFile(join(PATHS.videoThumbnails, song))).toEqual(await readFile(original));
    } finally { read.mockRestore(); }
  });

  // #27466: a square or portrait release has no other source of a 9:16 file.
  it.skipIf(!ffmpeg).each([['9:16', 180, 320, 'native'], ['9:16', 192, 336, 'native'], ['1:1', 240, 240, 'fit']])('builds the 1080x1920 vertical from a %s %i x %i final as %s', { timeout: 120000 }, async (aspectRatio, width, height, layout) => {
    const { id } = await projects.createProject({ name: 'Synthetic vertical' });
    await mkdir(PATHS.videos, { recursive: true });
    const filename = `shape-${id}.mp4`;
    await copyFixture(join(PATHS.videos, filename), ['-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=1:d=1`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
    await saveHistory([{ id: `render-${id}`, filename, durationSec: 1 }]);
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, renderHistoryId: `render-${id}`, treatment: { brief: { aspectRatio } } } }));
    await buildKit(id, { vertical: { span: 'full' } });
    const vertical = (await projects.getProject(id)).publishKit.exports.find(e => e.kind === 'vertical-9x16');
    expect(vertical).toMatchObject({ layout, width: 1080, height: 1920, startSec: 0, endSec: 1 });
    expect(vertical).not.toHaveProperty('fitReason');
  });

  // A Film or Timeline release has no composition or recorded dependencies, so its fitted 9:16 cut never claims a composition changed.
  it.skipIf(!ffmpeg)('fits a release without a fit reason', { timeout: 120000 }, async () => {
    const id = await documentRendered();
    await projects.mutateProjectRecord(id, (current) => ({ project: { ...current, composition: undefined, renderDependencies: undefined, source: { kind: 'film', timelineId: 'timeline-1' } } }));
    await buildKit(id);
    const vertical = (await projects.getProject(id)).publishKit.exports.find((e) => e.kind === 'vertical-9x16');
    expect(vertical).toMatchObject({ layout: 'fit' });
    expect(vertical).not.toHaveProperty('fitReason');
  });

  describe('frames from a shot, before or after a final exists', () => {
    // A 160x90 clip and a 64x48 still, so each source is recognizable from the frame it yields.
    async function shotProject({ final = false } = {}) {
      const id = final ? await renderedProject() : (await projects.createProject({ name: 'Unrendered Song' })).id;
      await mkdir(PATHS.videos, { recursive: true });
      await mkdir(PATHS.images, { recursive: true });
      const clipName = `shot-clip-${id.slice(3, 11)}.mp4`;
      await copyFixture(join(PATHS.videos, clipName), ['-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=4:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
      const sharp = (await import('sharp')).default;
      const stillName = `shot-still-${id.slice(3, 11)}.png`;
      await sharp({ create: { width: 64, height: 48, channels: 3, background: '#336699' } }).png().toFile(join(PATHS.images, stillName));
      const history = final ? [{ id: 'render-1', filename: `master-${id.slice(3, 11)}.mp4`, durationSec: 36 }] : [];
      await saveHistory([...history, { id: `clip-${id}`, filename: clipName, durationSec: 3 }]);
      await projects.mutateProjectRecord(id, current => ({ project: { ...current, scenes: [
        { ...scene(0, 3, 'Verse 1'), sceneId: 'shot-clip', videoHistoryId: `clip-${id}`, referenceImageId: stillName },
        { ...scene(3, 6, 'Chorus 1'), sceneId: 'shot-still', referenceImageId: stillName },
        { ...scene(6, 9, 'Bridge'), sceneId: 'shot-empty' },
      ] } }));
      return id;
    }
    const sizeOf = async (name) => (await import('sharp')).default(join(PATHS.videoThumbnails, name)).metadata();

    it.skipIf(!ffmpeg)('takes a frame from a shot clip with no final render, and records where it came from', { timeout: 60000 }, async () => {
      const id = await shotProject();
      await expect(kit.capturePublishKitFrame(id, 1)).rejects.toMatchObject({ code: 'NO_FINAL_RENDER' });
      await expect(kit.capturePublishKitFrame(id, 3, { sceneId: 'shot-clip' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      const saved = (await kit.capturePublishKitFrame(id, 1.25, { sceneId: 'shot-clip' })).project.publishKit;
      expect(await sizeOf(saved.frames[0])).toMatchObject({ width: 160, height: 90 });
      expect(saved.frameSources[saved.frames[0]]).toMatchObject({ kind: 'shot', sceneId: 'shot-clip', medium: 'clip', atSec: 1.25 });
    });

    it.skipIf(!ffmpeg)('returns the still of a shot with no clip, and keeps final captures marked as final', { timeout: 60000 }, async () => {
      const id = await shotProject({ final: true });
      const still = (await kit.capturePublishKitFrame(id, 0, { sceneId: 'shot-still' })).project.publishKit;
      expect(await sizeOf(still.frames[0])).toMatchObject({ width: 64, height: 48 });
      expect(still.frameSources[still.frames[0]]).toMatchObject({ kind: 'shot', sceneId: 'shot-still', medium: 'still' });
      const final = (await kit.capturePublishKitFrame(id, 2)).project.publishKit;
      expect(await sizeOf(final.frames[0])).toMatchObject({ width: 320, height: 180 });
      expect(final.frameSources[final.frames[0]]).toEqual({ kind: 'final', renderHistoryId: 'render-1' });
      expect(final.frameSources[final.frames[1]]).toMatchObject({ kind: 'shot' });
    });

    it.skipIf(!ffmpeg)('flips a mirrored shot clip and still as the render does, and leaves an unmirrored shot as drawn', { timeout: 60000 }, async () => {
      // Red on the left half, blue on the right: a flipped frame reads blue at its left edge.
      const id = (await projects.createProject({ name: 'Mirror Song' })).id;
      await mkdir(PATHS.videos, { recursive: true });
      await mkdir(PATHS.images, { recursive: true });
      const sharp = (await import('sharp')).default;
      const halves = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#ff0000' } })
        .composite([{ input: await sharp({ create: { width: 32, height: 48, channels: 3, background: '#0000ff' } }).png().toBuffer(), left: 32, top: 0 }]).png().toBuffer();
      const stillName = `split-still-${id.slice(3, 11)}.png`;
      await writeFile(join(PATHS.images, stillName), halves);
      const splitPng = join(PATHS.images, stillName);
      const clipName = `split-clip-${id.slice(3, 11)}.mp4`;
      const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-hide_banner', '-loglevel', 'error', '-loop', '1', '-i', splitPng, '-t', '2', '-r', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(PATHS.videos, clipName)] });
      expect(made.ok).toBe(true);
      await saveHistory([{ id: `split-${id}`, filename: clipName, durationSec: 2 }]);
      await projects.mutateProjectRecord(id, current => ({ project: { ...current, scenes: [
        { ...scene(0, 2, 'Verse 1'), sceneId: 'mirrored-clip', videoHistoryId: `split-${id}`, mirror: true },
        { ...scene(2, 4, 'Chorus 1'), sceneId: 'straight-clip', videoHistoryId: `split-${id}` },
        { ...scene(4, 6, 'Bridge'), sceneId: 'mirrored-still', referenceImageId: stillName, mirror: true },
        { ...scene(6, 8, 'Outro'), sceneId: 'straight-still', referenceImageId: stillName },
      ] } }));
      const leftEdge = async (name) => {
        const { data } = await sharp(join(PATHS.videoThumbnails, name)).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
        return data[2] > data[0] ? 'blue' : 'red';
      };
      for (const [sceneId, atSec, expected] of [['mirrored-clip', 0.5, 'blue'], ['straight-clip', 0.5, 'red'], ['mirrored-still', 0, 'blue'], ['straight-still', 0, 'red']]) {
        const saved = (await kit.capturePublishKitFrame(id, atSec, { sceneId })).project.publishKit;
        expect(await leftEdge(saved.frames[0]), sceneId).toBe(expected);
      }
      expect(await kit.describePublishFrameSource(id, 'mirrored-clip')).toMatchObject({ kind: 'clip', mirrored: true });
      expect(await kit.describePublishFrameSource(id, 'straight-clip')).toMatchObject({ kind: 'clip', mirrored: false });
    });

    it.skipIf(!ffmpeg)('refuses a shot with neither a clip nor a still, naming the shot, and an unknown shot', { timeout: 60000 }, async () => {
      const id = await shotProject();
      await expect(kit.capturePublishKitFrame(id, 0, { sceneId: 'shot-empty' })).rejects.toMatchObject({ status: 422, code: 'NO_SHOT_MEDIA', message: expect.stringContaining('Shot 3 · Bridge') });
      await expect(kit.capturePublishKitFrame(id, 0, { sceneId: 'missing' })).rejects.toMatchObject({ status: 404 });
      expect((await projects.getProject(id)).publishKit?.frames ?? []).toEqual([]);
    });

    it.skipIf(!ffmpeg)('describes each source for the picker with its frame rate', { timeout: 60000 }, async () => {
      const id = await shotProject({ final: true });
      expect(await kit.describePublishFrameSource(id)).toMatchObject({ kind: 'final', fps: 1, durationSec: 36, src: `/api/music-video/${id}/publish-kit/video?render=render-1` });
      expect(await kit.describePublishFrameSource(id, 'shot-clip')).toMatchObject({ kind: 'clip', fps: 4, src: expect.stringMatching(/^\/data\/videos\/shot-clip-/) });
      expect(await kit.describePublishFrameSource(id, 'shot-still')).toMatchObject({ kind: 'still', fps: null, src: expect.stringMatching(/^\/data\/images\/shot-still-/) });
      await expect(kit.describePublishFrameSource(id, 'shot-empty')).rejects.toMatchObject({ code: 'NO_SHOT_MEDIA' });
    });
  });

  it('refuses to build before there is a final render', async () => {
    const { id } = await projects.createProject({ name: 'Unrendered' });
    await expect(kit.startPublishKitBuild(id)).rejects.toMatchObject({ status: 409, code: 'NO_FINAL_RENDER' });
  });

  it('refuses a new build during render retirement and remains usable after cleanup releases', async () => {
    const { id } = await projects.createProject({ name: 'Example Cleanup' });
    const { withRenderCleanupReservation } = await import('./render/renderCleanupActivity.js');
    await withRenderCleanupReservation(id, async () => {
      await expect(kit.startPublishKitBuild(id)).rejects.toMatchObject({ code: 'RENDER_CLEANUP_ACTIVE' });
      expect(kit.isPublishKitBuildActive(id)).toBe(false);
    });
    await expect(kit.startPublishKitBuild(id)).rejects.toMatchObject({ code: 'NO_FINAL_RENDER' });
  });

  it('reserves a build before async prerequisites and releases the reservation after setup fails', async () => {
    const { id } = await projects.createProject({ name: 'Example Concurrent Build' });
    await mkdir(PATHS.videos, { recursive: true });
    await writeFile(join(PATHS.videos, 'concurrent-master.mp4'), 'placeholder; never encoded');
    await saveHistory([{ id: 'concurrent-render', filename: 'concurrent-master.mp4', durationSec: 36 }]);
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, renderHistoryId: 'concurrent-render' } }));
    let releasePrerequisite;
    const pendingPrerequisite = new Promise(resolve => { releasePrerequisite = resolve; });
    const probe = vi.spyOn(ffmpegService, 'findFfmpeg').mockReturnValue(pendingPrerequisite);
    try {
      const first = kit.startPublishKitBuild(id);
      const firstFailure = first.catch(error => error);
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
      const overlap = kit.startPublishKitBuild(id);
      releasePrerequisite(null);
      // No SSE job exists yet, so nothing is advertised as attachable.
      expect(kit.getActivePublishKitBuild(id)).toBeNull();
      expect(kit.isPublishKitBuildActive(id)).toBe(true);
      await expect(overlap).rejects.toMatchObject({ status: 409, code: 'PUBLISH_KIT_BUILD_IN_PROGRESS' });
      expect(await firstFailure).toMatchObject({ code: 'FFMPEG_MISSING' });
      expect(kit.isPublishKitBuildActive(id)).toBe(false);
      expect(probe).toHaveBeenCalledTimes(1);
      // A failed setup must leave the project available for the next attempt.
      await expect(kit.startPublishKitBuild(id)).rejects.toMatchObject({ code: 'FFMPEG_MISSING' });
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      releasePrerequisite(null);
      probe.mockRestore();
    }
  });

  it('keeps the original master identity when a new render finishes during a kit build', async () => {
    const { id } = await projects.createProject({ name: 'Example Master Identity' });
    await mkdir(PATHS.videos, { recursive: true });
    await writeFile(join(PATHS.videos, 'original-master.mp4'), 'placeholder; encoding is injected');
    await saveHistory([{ id: 'original-render', filename: 'original-master.mp4', durationSec: 36 }]);
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, renderHistoryId: 'original-render' } }));
    let releaseEncode;
    const pendingEncode = new Promise(resolve => { releaseEncode = resolve; });
    const probe = vi.spyOn(ffmpegService, 'findFfmpeg').mockResolvedValue('example-ffmpeg');
    const encode = vi.spyOn(ffmpegService, 'runFfmpegProcess')
      .mockResolvedValue({ ok: true }).mockImplementationOnce(() => pendingEncode);
    try {
      const { jobId } = await kit.startPublishKitBuild(id);
      const ended = buildEnded(jobId);
      await vi.waitFor(() => expect(encode).toHaveBeenCalledTimes(1));
      await projects.mutateProjectRecord(id, current => ({ project: { ...current, renderHistoryId: 'new-render' } }));
      releaseEncode({ ok: true });
      expect(await ended).toEqual({ type: 'complete', result: { projectId: id } });
      const project = await projects.getProject(id);
      expect(project.renderHistoryId).toBe('new-render');
      expect(project.publishKit.master).toEqual({ filename: 'original-master.mp4', renderHistoryId: 'original-render', width: null, height: null, durationSec: 36 });
      expect(project.publishKit.exports.find(e => e.kind === 'x-1080p')).toMatchObject({ width: null, height: null });
    } finally {
      releaseEncode({ ok: true });
      probe.mockRestore();
      encode.mockRestore();
    }
  });

  it('saves the loudness, layout and crop each build used, with frame text only where it was edited', async () => {
    const { id } = await projects.createProject({ name: 'Example Build Options' });
    await mkdir(PATHS.videos, { recursive: true });
    await writeFile(join(PATHS.videos, 'options-master.mp4'), 'placeholder; encoding is injected');
    await saveHistory([{ id: 'options-render', filename: 'options-master.mp4', durationSec: 36 }]);
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, renderHistoryId: 'options-render' } }));
    const verticalFrame = await import('./verticalFrameRender.js');
    const doubles = [
      vi.spyOn(ffmpegService, 'findFfmpeg').mockResolvedValue('example-ffmpeg'),
      vi.spyOn(ffmpegService, 'runFfmpegProcess').mockResolvedValue({ ok: true }),
      vi.spyOn(ffmpegService, 'probeVideoAudioSampleCount').mockResolvedValue(8000),
      vi.spyOn(ffmpegService, 'planLoudnessMaster').mockResolvedValue({ filter: 'anull' }),
      vi.spyOn(ffmpegService, 'reportMasteredLoudness').mockResolvedValue({ integratedLufs: -14, truePeakDb: -2 }),
      vi.spyOn(ffmpegService, 'installEncodedVideo').mockResolvedValue({ ok: true }),
      vi.spyOn(verticalFrame, 'renderVerticalFramedVideo').mockResolvedValue(),
    ];
    try {
      // The client sends the whole frame; `title` is the untouched project default.
      await buildKit(id, { loudnessPreset: 'web', vertical: { mode: 'framed', span: 'full', theme: 'cinema-matte', title: 'Example Build Options', footerNote: 'New song' } });
      expect((await projects.getProject(id)).publishKit.buildOptions).toEqual({ loudnessPreset: 'web', vertical: { mode: 'framed', span: 'full', footerNote: 'New song' } });
      await buildKit(id);
      expect((await projects.getProject(id)).publishKit.buildOptions).toEqual({ loudnessPreset: 'as-mixed', vertical: { mode: 'auto', span: 'hook' } });
    } finally {
      doubles.forEach(double => double.mockRestore());
    }
  });

  it.each(['complete', 'canceled'])('reports %s when a finished kit waits behind a backup cut (#18718)', async (outcome) => {
    const { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } = await import('../../lib/backupSnapshotBoundary.js');
    const { id } = await projects.createProject({ name: 'Example Backup Wait' });
    await mkdir(PATHS.videos, { recursive: true });
    await writeFile(join(PATHS.videos, 'backup-wait-master.mp4'), 'placeholder; encoding is injected');
    await saveHistory([{ id: 'backup-wait-render', filename: 'backup-wait-master.mp4', durationSec: 36 }]);
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, renderHistoryId: 'backup-wait-render' } }));
    const probe = vi.spyOn(ffmpegService, 'findFfmpeg').mockResolvedValue('example-ffmpeg');
    const encode = vi.spyOn(ffmpegService, 'runFfmpegProcess').mockResolvedValue({ ok: true });
    const releaseCut = await acquireBackupSnapshotCut();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { jobId } = await kit.startPublishKitBuild(id);
      const ended = buildEnded(jobId);
      // The build's real file I/O runs on the real event loop; let it reach the parked publication before the clock moves.
      while (_backupSnapshotWaitersForTests().publications < 1) await new Promise(resolve => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect((await projects.getProject(id)).publishKit?.exports ?? []).toEqual([]);
      if (outcome === 'canceled') expect(kit.cancelPublishKitBuild(jobId)).toBe(true);
      releaseCut();
      await vi.advanceTimersByTimeAsync(1000);
      vi.useRealTimers();
      expect((await ended).type).toBe(outcome);
      const exports = (await projects.getProject(id)).publishKit?.exports ?? [];
      expect(exports.length > 0).toBe(outcome === 'complete');
    } finally {
      vi.useRealTimers();
      releaseCut();
      probe.mockRestore();
      encode.mockRestore();
    }
  });

  it('stops a superseded kit build before the next case reuses the project', async () => {
    const { id } = await projects.createProject({ name: 'Example Held Build' });
    await mkdir(PATHS.videos, { recursive: true });
    await writeFile(join(PATHS.videos, 'held-master.mp4'), 'placeholder; encoding is held');
    await saveHistory([{ id: 'held-render', filename: 'held-master.mp4', durationSec: 36 }]);
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, renderHistoryId: 'held-render' } }));
    const probe = vi.spyOn(ffmpegService, 'findFfmpeg').mockResolvedValue('example-ffmpeg');
    const encode = vi.spyOn(ffmpegService, 'runFfmpegProcess').mockImplementation(({ signal }) => new Promise(resolve => {
      if (signal?.aborted) resolve({ ok: false, reason: 'cancelled' });
      else signal?.addEventListener('abort', () => resolve({ ok: false, reason: 'cancelled' }), { once: true });
    }));
    try {
      await kit.startPublishKitBuild(id);
      await vi.waitFor(() => expect(kit.getActivePublishKitBuild(id)?.jobId).toBeTruthy());
      await drainPublishKitBuilds();
      await projects.mutateProjectRecord(id, current => ({ project: { ...current, marker: 'next-case' } }));
      await new Promise(resolve => setTimeout(resolve, 30));
      const project = await projects.getProject(id);
      expect(project.marker).toBe('next-case');
      expect(project.publishKit?.builtAt).toBeFalsy();
    } finally {
      probe.mockRestore();
      encode.mockRestore();
    }
  });

  it.skipIf(!ffmpeg)('turns the final render into encodes, thumbnails, captions and chapters, and frees a rebuilt kit\'s old files', { timeout: 120000 }, async () => {
    const id = await renderedProject();
    await buildKit(id);
    const first = (await projects.getProject(id)).publishKit;
    expect(first.exports.map((e) => e.kind)).toEqual(['x-1080p', 'preview-720p', 'teaser', 'vertical-9x16']);
    for (const e of first.exports) expect(existsSync(join(PATHS.videos, e.filename))).toBe(true);
    // #10377: the vertical cut fits the whole frame over a blurred fill instead of center-cropping text away.
    const vertical = first.exports.find((e) => e.kind === 'vertical-9x16');
    const probed = await runFfmpegProcess({ bin: ffmpeg, args: ['-hide_banner', '-i', join(PATHS.videos, vertical.filename), '-f', 'null', '-'] });
    expect(probed.ok).toBe(true);
    expect(await ffmpegService.probeVideoStreamInfo(join(PATHS.videoThumbnails, first.thumbnails[0]))).toMatchObject({ width: 320, height: 180 });
    expect(first.thumbnails).toHaveLength(3); // the best frame of each shot
    expect(first.thumbnail).toBe(first.thumbnails[0]);
    expect(await readFile(join(PATHS.videos, first.captionsFilename), 'utf8')).toContain('the chorus line');
    expect(first.chapters.map((c) => c.label)).toEqual(['first verse line', 'the chorus line', 'last words']);

    const rebuild = await kit.startPublishKitBuild(id);
    const rebuilt = buildEnded(rebuild.jobId);
    await expect(kit.startPublishKitBuild(id)).rejects.toMatchObject({ code: 'PUBLISH_KIT_BUILD_IN_PROGRESS' });
    expect((await rebuilt).type).toBe('complete');
    expect((await projects.getProject(id)).publishKit.builtAt).not.toBe(first.builtAt);
    await vi.waitFor(() => expect(existsSync(join(PATHS.videos, first.exports[0].filename))).toBe(false));
  });

  it.skipIf(!ffmpeg)('times the captions and chapters to a final that opens with a cold open', { timeout: 120000 }, async () => {
    const id = await renderedProject();
    const { loadHistory } = await import('../videoGen/history.js');
    await saveHistory((await loadHistory()).map((row) => (row.id === 'render-1' ? { ...row, songStartSec: 12 } : row)));
    await buildKit(id);
    const built = (await projects.getProject(id)).publishKit;
    expect(built.chapters).toEqual([
      { startSec: 0, label: 'Cold open' }, { startSec: 12, label: 'first verse line' }, { startSec: 24, label: 'the chorus line' }, { startSec: 36, label: 'last words' },
    ]);
    const srt = await readFile(join(PATHS.videos, built.captionsFilename), 'utf8');
    expect(srt).toContain('00:00:13,000 --> ');
    expect(srt).toContain('00:00:25,000 --> ');
    expect(srt).not.toContain('00:00:01,000 --> ');
  });

  it.skipIf(!ffmpeg)('cuts the teaser, the hook vertical and the song-only vertical on the master clock of a final with a cold open', { timeout: 120000 }, async () => {
    const id = await renderedProject();
    const { kitCutWindows } = await import('./socialCuts.js');
    const longer = `lead-${id.slice(3, 11)}.mp4`;
    await copyMaster(join(PATHS.videos, longer), 'sine=frequency=440:duration=48:sample_rate=8000', 48);
    await saveHistory([{ id: 'render-1', filename: longer, durationSec: 48, songStartSec: 12, songDurationSec: 36 }]);
    // A shot moved before the song keeps its old song span; it must not shape the hook windows.
    await projects.mutateProjectRecord(id, (current) => ({ project: { ...current, scenes: [...current.scenes, { ...scene(100, 130, 'Chorus 2'), sceneId: 'mvs-cold', preMusic: { durationSec: 12 } }] } }));
    const expected = kitCutWindows(await projects.getProject(id));
    expect(expected.teaser.endSec).toBeLessThanOrEqual(36);

    await buildKit(id, { vertical: { span: 'song' } });
    const built = (await projects.getProject(id)).publishKit;
    const teaser = built.exports.find((e) => e.kind === 'teaser');
    expect(teaser.startSec).toBe(expected.teaser.startSec + 12);
    expect(teaser.endSec).toBe(expected.teaser.endSec + 12);
    const songOnly = built.exports.find((e) => e.kind === 'vertical-9x16');
    expect({ startSec: songOnly.startSec, endSec: songOnly.endSec }).toEqual({ startSec: 12, endSec: 48 });

    await buildKit(id);
    expect((await projects.getProject(id)).publishKit.builtAt).not.toBe(built.builtAt);
    const hook = (await projects.getProject(id)).publishKit.exports.find((e) => e.kind === 'vertical-9x16');
    expect(hook.startSec).toBe(expected.vertical.startSec + 12);
    expect(hook.endSec).toBe(expected.vertical.endSec + 12);
  });

  // A document project whose final render was made from its current composition.
  const documentRendered = async () => {
    const id = await renderedProject();
    await projects.mutateProjectRecord(id, (current) => {
      const next = { ...current, composition: { mode: 'document', version: 'v1' } };
      return { project: { ...next, renderDependencies: captureMusicVideoEvidence(next) } };
    });
    return id;
  };

  it.skipIf(!ffmpeg).each(['fit', 'native', 'crop'])('measures each delivered Web copy, including the %s vertical cut', { timeout: 120000 }, async (layout) => {
    // The loud transient outside the hook limits full-length gain only.
    const id = await renderedProject("aevalsrc=if(between(t\\,32\\,32.04)\\,0.9\\,0.045)*sin(2*PI*440*t):s=8000:d=36");
    const source = await kit.finalRenderFile(await projects.getProject(id));
    const master = await readFile(source.path);
    const mix = (await projects.getProject(id)).audioAnalysis;
    let native;
    if (layout === 'native') {
      await projects.mutateProjectRecord(id, current => {
        const next = { ...current, composition: { mode: 'document', version: 'v1' } };
        return { project: { ...next, renderDependencies: captureMusicVideoEvidence(next) } };
      });
      native = vi.spyOn(excerptRender, 'renderSeekedWindow').mockImplementation(async (_project, { outputPath, startSec, endSec, fade }) => {
        expect(fade).toBe(true);
        const duration = endSec - startSec;
        const audioDuration = duration - 0.381;
        const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', `testsrc2=s=180x320:r=1:d=${duration}`,
          '-itsoffset', '0.375', '-f', 'lavfi', '-i', `sine=f=880:r=8000:d=${audioDuration}`,
          '-af', `volume=0.4${ffmpegService.edgeFadeFilter(audioDuration)}`, '-c:v', 'libx264', '-c:a', 'aac', '-y', outputPath,
        ] });
        expect(made.ok).toBe(true);
        return { width: 180, height: 320 };
      });
    }
    try {
      const buildOptions = layout === 'crop' ? { crop: { ...await kit.getPublishKitCropPreview(id), position: 0.85 } } : {};
      const first = await kit.startPublishKitBuild(id, buildOptions);
      expect((await buildEnded(first.jobId)).type).toBe('complete');
      const previous = (await projects.getProject(id)).publishKit;
      const timelines = new Map();
      for (const e of previous.exports) {
        expect(e).not.toHaveProperty('loudness');
        timelines.set(e.kind, await mediaTimeline(join(PATHS.videos, e.filename)));
      }

      const web = await kit.startPublishKitBuild(id, { ...buildOptions, loudnessPreset: 'web' });
      expect(await buildEnded(web.jobId)).toMatchObject({ type: 'complete' });
      const project = await projects.getProject(id);
      expect(project.publishKit.master).toEqual(previous.master);
      expect(project.audioAnalysis).toEqual(mix);
      expect(await readFile(source.path)).toEqual(master);
      expect(project.publishKit.exports.map(e => e.kind)).toEqual(['x-1080p', 'preview-720p', 'teaser', 'vertical-9x16']);
      for (const e of project.publishKit.exports) {
        const path = join(PATHS.videos, e.filename);
        const timeline = await mediaTimeline(path);
        expect(timeline.video).toEqual(timelines.get(e.kind).video);
        expect(timeline.audioEnd).toBeCloseTo(timelines.get(e.kind).audioEnd, 3);
        const isNative = e.kind === 'vertical-9x16' && layout === 'native';
        const measured = await deliveredAudio(path, { checkFades: Boolean(e.endSec), startSec: isNative ? 0.375 : 0, endSec: timeline.audioEnd });
        expect(e.loudness.targetLufs).toBe(-14);
        expect(e.loudness.integratedLufs).toBe(Math.round(measured.integratedLufs * 10) / 10);
        expect(e.loudness.truePeakDb).toBe(Math.round(measured.truePeakDb * 10) / 10);
        expect(measured.truePeakDb).toBeLessThanOrEqual(-1.5);
        if (e.endSec) {
          expect(e.startSec).toBeGreaterThan(0);
          expect(measured.integratedLufs).toBeCloseTo(-14, 0);
        } else {
          expect(measured.integratedLufs).toBeLessThan(-16);
        }
      }
      expect(project.publishKit.exports.find(e => e.kind === 'vertical-9x16').layout).toBe(layout);
    } finally {
      native?.mockRestore();
    }
  });

  it.skipIf(!ffmpeg)('keeps the previous kit and removes unfinished copies when Web mastering fails or is cancelled', { timeout: 120000 }, async () => {
    const id = await documentRendered();
    const first = await kit.startPublishKitBuild(id);
    expect((await buildEnded(first.jobId)).type).toBe('complete');
    const previous = (await projects.getProject(id)).publishKit;
    const previousFiles = await publishFiles();
    // Three copies have already been mastered when the native cut turns out to be silent.
    const native = vi.spyOn(excerptRender, 'renderSeekedWindow').mockImplementation(async (_project, { outputPath }) => {
      const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=s=180x320:r=1:d=1', '-f', 'lavfi', '-i', 'anullsrc=r=8000:d=1',
        '-c:v', 'libx264', '-c:a', 'aac', '-y', outputPath,
      ] });
      expect(made.ok).toBe(true);
      return { width: 180, height: 320 };
    });
    try {
      const { jobId } = await kit.startPublishKitBuild(id, { loudnessPreset: 'web' });
      expect(await buildEnded(jobId)).toMatchObject({ type: 'error', error: expect.stringMatching(/Vertical.*Web mastering failed: Soundtrack is silent/) });
      expect((await projects.getProject(id)).publishKit).toEqual(previous);
      expect(await publishFiles()).toEqual(previousFiles);
    } finally {
      native.mockRestore();
    }

    const install = vi.spyOn(ffmpegService, 'installEncodedVideo').mockResolvedValue({
      ok: false, reason: 'Failed to install publish-kit loudness video: file is locked',
    });
    try {
      const { jobId } = await kit.startPublishKitBuild(id, { loudnessPreset: 'web' });
      expect(await buildEnded(jobId)).toMatchObject({ type: 'error', error: expect.stringContaining('file is locked') });
      expect((await projects.getProject(id)).publishKit).toEqual(previous);
      expect(await publishFiles()).toEqual(previousFiles);
    } finally {
      install.mockRestore();
    }

    const measure = vi.spyOn(ffmpegService, 'reportMasteredLoudness').mockImplementation(({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    try {
      const { jobId } = await kit.startPublishKitBuild(id, { loudnessPreset: 'web' });
      const ended = buildEnded(jobId);
      await vi.waitFor(() => expect(measure).toHaveBeenCalled(), { timeout: 30000 });
      expect(kit.cancelPublishKitBuild(jobId)).toBe(true);
      expect(await ended).toEqual({ type: 'canceled', error: 'Publishing kit build cancelled' });
      expect((await projects.getProject(id)).publishKit).toEqual(previous);
      expect(await publishFiles()).toEqual(previousFiles);
    } finally {
      measure.mockRestore();
    }
  });

  it.skipIf(!ffmpeg)('uses the previewed hook and off-center framing in the full-bleed vertical export', { timeout: 120000 }, async () => {
    const { id } = await projects.createProject({ name: 'Example marked frame' });
    await mkdir(PATHS.videos, { recursive: true });
    const filename = `crop-${id}.mp4`;
    const masterPath = join(PATHS.videos, filename);
    const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=1:d=34',
      '-vf', "drawbox=x=260:y=50:w=30:h=80:color=red:t=fill:enable='gte(t,5)'", '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', masterPath] });
    expect(made.ok).toBe(true);
    const renderHistoryId = `render-${id}`;
    await saveHistory([{ id: renderHistoryId, filename, durationSec: 34 }]);
    const setHook = (startSec) => projects.mutateProjectRecord(id, current => ({ project: {
      ...current, renderHistoryId, audioAnalysis: { durationSec: 34 }, lyricCues: [cue('Example marked frame', startSec, 32)],
    } }));
    await setHook(5.25);
    const preview = await kit.getPublishKitCropPreview(id);
    expect(preview).toEqual({ renderHistoryId, filename, width: 320, height: 180, startSec: 5, endSec: 32.35 });
    const crop = { ...preview, position: 1 };
    const rect = publishCropRect(preview.width, preview.height, crop.position);
    expect(rect.x + rect.width).toBe(preview.width);
    expect(rect.y + rect.height).toBeLessThanOrEqual(preview.height);
    expect(rect.width / rect.height).toBe(9 / 16);
    expect(Object.values(rect).every(value => value >= 0 && value % 2 === 0)).toBe(true);
    expect(publishCropRect(preview.width, preview.height, 0).x).toBe(0);

    await setHook(6.25);
    await expect(kit.startPublishKitBuild(id, { crop })).rejects.toMatchObject({ status: 409, code: 'PUBLISH_CROP_PREVIEW_STALE' });
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, renderHistoryId: 'another-render' } }));
    await expect(kit.startPublishKitBuild(id, { crop })).rejects.toMatchObject({ status: 409, code: 'PUBLISH_CROP_PREVIEW_STALE' });
    await setHook(5.25);
    const { jobId } = await kit.startPublishKitBuild(id, { crop });
    expect((await buildEnded(jobId)).type).toBe('complete');
    const saved = (await projects.getProject(id)).publishKit;
    expect(saved.master).toEqual({ filename, renderHistoryId, width: 320, height: 180, durationSec: 34 });
    const vertical = saved.exports.find(e => e.kind === 'vertical-9x16');
    expect(vertical).toMatchObject({ layout: 'crop', width: 1080, height: 1920, startSec: preview.startSec, endSec: preview.endSec });

    const sharp = (await import('sharp')).default;
    const readRedMarker = async (input, startSec, x, y) => {
      const output = join(PATHS.videos, `pixel-${x}-${y}.png`);
      const sample = await runFfmpegProcess({ bin: ffmpeg, args: ['-v', 'error', '-ss', String(startSec), '-i', input, '-frames:v', '1', '-y', output] });
      expect(sample.ok).toBe(true);
      const [red, green, blue] = await sharp(output).extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer();
      expect(red).toBeGreaterThan(210);
      expect(Math.max(green, blue)).toBeLessThan(40);
    };
    await readRedMarker(masterPath, preview.startSec, rect.x + rect.width / 2, rect.y + rect.height / 2);
    await readRedMarker(join(PATHS.videos, vertical.filename), 0, 540, 960);
  });

  it.skipIf(!ffmpeg)('renders the 9:16 cut natively when the composition lays itself out at that frame', { timeout: 120000 }, async () => {
    const id = await documentRendered();
    const progress = [];
    const native = vi.spyOn(excerptRender, 'renderSeekedWindow').mockImplementation(async (project, { outputPath, aspect, startSec, endSec, fade, onProgress }) => {
      onProgress(0.5);
      progress.push(0.5);
      expect({ id: project.id, aspect, fade }).toEqual({ id, aspect: '9:16', fade: true });
      expect(endSec).toBeGreaterThan(startSec);
      await writeFile(outputPath, 'native 9:16 render');
      return { width: 1080, height: 1920 };
    });
    const encode = vi.spyOn(ffmpegService, 'runFfmpegProcess');
    try {
      await buildKit(id);
      const vertical = (await projects.getProject(id)).publishKit.exports.find((e) => e.kind === 'vertical-9x16');
      expect(vertical.layout).toBe('native');
      expect(native).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        videoArgs: expect.arrayContaining(['-b:v', '10M', '-maxrate', '12M', '-bufsize', '24M']),
      }));
      expect(await readFile(join(PATHS.videos, vertical.filename), 'utf8')).toBe('native 9:16 render');
      // the master was never squeezed into 9:16 for it
      expect(encode.mock.calls.some(([o]) => o.args.includes(kit.VERTICAL_FIT_FILTER))).toBe(false);
    } finally {
      native.mockRestore();
      encode.mockRestore();
    }
  });

  it.skipIf(!ffmpeg)('fits the master when the composition has no 9:16 layout', { timeout: 120000 }, async () => {
    const id = await documentRendered();
    const native = vi.spyOn(excerptRender, 'renderSeekedWindow').mockImplementation(async (_project, { outputPath }) => {
      await writeFile(outputPath, 'partial');
      throw Object.assign(new Error('The composition document is 1920x1080 and does not declare 1080x1920'), { code: 'COMPOSITION_DOCUMENT_FORMAT' });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await buildKit(id);
      const vertical = (await projects.getProject(id)).publishKit.exports.find((e) => e.kind === 'vertical-9x16');
      expect(vertical).toMatchObject({ layout: 'fit', fitReason: 'unavailable' });
      const probed = await runFfmpegProcess({ bin: ffmpeg, args: ['-hide_banner', '-i', join(PATHS.videos, vertical.filename), '-f', 'null', '-'] });
      expect(probed.ok).toBe(true);
      expect(warn.mock.calls.some(([m]) => /fitting the master/.test(m))).toBe(true);
    } finally {
      native.mockRestore();
      warn.mockRestore();
    }
  });

  it.skipIf(!ffmpeg)('fits the master when the composition changed since the final render', { timeout: 120000 }, async () => {
    const id = await documentRendered();
    await projects.mutateProjectRecord(id, (current) => ({ project: { ...current, composition: { ...current.composition, version: 'v2' } } }));
    const native = vi.spyOn(excerptRender, 'renderSeekedWindow');
    try {
      await buildKit(id);
      expect((await projects.getProject(id)).publishKit.exports.find((e) => e.kind === 'vertical-9x16')).toMatchObject({ layout: 'fit', fitReason: 'changed' });
      expect(native).not.toHaveBeenCalled();
    } finally {
      native.mockRestore();
    }
  });

  it.skipIf(!ffmpeg)('cancelling during the native cut cancels the build and leaves no partial file', { timeout: 120000 }, async () => {
    const id = await documentRendered();
    let partial = null;
    const native = vi.spyOn(excerptRender, 'renderSeekedWindow').mockImplementation(async (_project, { outputPath, signal }) => {
      partial = outputPath;
      await writeFile(outputPath, 'partial');
      // The cancel can land while the write is still pending; a listener added after it would never fire (#10643).
      await new Promise((_, reject) => {
        const cancelled = () => reject(Object.assign(new Error('Render cancelled'), { code: 'CANCELED' }));
        if (signal.aborted) cancelled();
        else signal.addEventListener('abort', cancelled, { once: true });
      });
    });
    const encode = vi.spyOn(ffmpegService, 'runFfmpegProcess');
    try {
      await kit.startPublishKitBuild(id);
      await vi.waitFor(() => expect(partial).toBeTruthy(), { timeout: 90000, interval: 50 });
      const fitsBefore = encode.mock.calls.length;
      kit.cancelPublishKitBuild(kit.getActivePublishKitBuild(id).jobId);
      await vi.waitFor(() => expect(kit.getActivePublishKitBuild(id)).toBeNull(), { timeout: 15000, interval: 20 });
      expect(existsSync(partial)).toBe(false);
      expect(encode.mock.calls.slice(fitsBefore).some(([o]) => o.args.includes(kit.VERTICAL_FIT_FILTER))).toBe(false);
      expect((await projects.getProject(id)).publishKit?.builtAt).toBeFalsy();
    } finally {
      native.mockRestore();
      encode.mockRestore();
    }
  });
});

describe('renderSeekedWindow (the kit\'s native 9:16 cut)', () => {
  it('has nothing to render for a footage project', async () => {
    expect(await excerptRender.renderSeekedWindow({ id: 'mv-x', composition: { mode: 'footage' } }, { startSec: 0, endSec: 10, aspect: '9:16' }, { renderers: {} })).toBeNull();
  });

  it('renders the window at the asked aspect, clamped to the song', async () => {
    const encode = vi.fn(async (input) => ({ width: 1080, height: 1920, input }));
    const renderers = { document: { prepare: vi.fn(async (project) => ({ totalSec: 30, project })), encode } };
    const stored = { id: 'mv-x', aspect: '16:9', composition: { mode: 'document' } };
    const videoArgs = ['-maxrate', '12M', '-bufsize', '24M'];
    const out = await excerptRender.renderSeekedWindow(stored, { videoArgs, startSec: 20, endSec: 45, aspect: '9:16', fade: true, outputPath: '/tmp/v.mp4', jobId: 'job' }, { renderers, resolveAudio: async () => '/tmp/song.wav' });
    expect(out).toMatchObject({ width: 1080, height: 1920 });
    const input = encode.mock.calls[0][0];
    expect(input).toMatchObject({ window: { startSec: 20, endSec: 30 }, fade: true, videoArgs, outputPath: '/tmp/v.mp4', audioPath: '/tmp/song.wav', soundBed: null });
    expect(renderers.document.prepare.mock.calls[0][0]).not.toBe(stored); // re-framed view, the record untouched
  });
});

const ALL_ON = Object.fromEntries(['youtube', 'shorts', 'x', 'tiktok', 'instagram', 'reddit', 'stackerNews', 'suno'].map((t) => [t, { enabled: true }]));

describe('publishing kit copy (#9281)', () => {
  const runner = (text) => ({
    resolveProviderAndModel: vi.fn(async () => ({ provider: { id: 'p1' }, selectedModel: 'm1' })),
    runPromptThroughProvider: vi.fn(async () => ({ text })),
  });

  const heldDraft = () => {
    const entered = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const draftRunner = runner('');
    draftRunner.runPromptThroughProvider.mockImplementation(async () => {
      entered.resolve();
      await reply.promise;
      return { text: JSON.stringify({ youtube: { title: 'Drafted' } }) };
    });
    return { entered, reply, deps: { platforms: ALL_ON, history: {}, runner: draftRunner } };
  };

  it.each([false, true])('honors replaceEdited=%s when a post is saved during drafting', async (replaceEdited) => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    const { entered, reply, deps } = heldDraft();
    const draft = kit.draftPublishKitCopy(id, { replaceEdited }, deps);
    try {
      await entered.promise;
      await kit.updatePublishKitCopy(id, { youtube: { title: 'My title' } });
    } finally {
      reply.resolve();
    }
    if (replaceEdited) await draft;
    else await expect(draft).rejects.toMatchObject({ status: 409, code: 'PUBLISH_COPY_EDITED' });
    const saved = (await projects.getProject(id)).publishKit;
    expect(saved.copy.youtube.title).toBe(replaceEdited ? 'Drafted' : 'My title');
    if (replaceEdited) expect(Date.parse(saved.copyDraftedAt)).toBeGreaterThanOrEqual(Date.parse(saved.copyEditedAt));
    else expect(saved.copyDraftedAt).toBeUndefined();
  });

  it('times the chapters in the draft prompt to the final\'s cold open', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    await saveHistory([{ id: 'render-lead', filename: 'lead.mp4', songStartSec: 12 }]);
    await projects.mutateProjectRecord(id, (current) => ({ project: {
      ...current, renderHistoryId: 'render-lead',
      scenes: [scene(0, 12, 'Verse 1'), scene(12, 24, 'Chorus 1'), scene(24, 36, 'Outro')],
      lyricCues: [cue('first verse line', 1, 4), cue('the chorus line', 13, 16), cue('last words', 25, 28)],
    } }));
    const deps = { platforms: ALL_ON, history: {}, runner: runner(JSON.stringify({ youtube: { title: 'T' } })) };
    await kit.draftPublishKitCopy(id, { include: { chapters: true } }, deps);
    expect(deps.runner.runPromptThroughProvider.mock.calls[0][0].prompt).toContain('0:00 Cold open\n0:12 first verse line\n0:24 the chorus line\n0:36 last words');
  });

  it('previews exactly the prompt the draft sends, with labeled additions, and sends 8000 characters of notes whole', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    await saveHistory([{ id: 'render-lead', filename: 'lead.mp4', songStartSec: 12 }]);
    await projects.mutateProjectRecord(id, (current) => ({ project: {
      ...current, renderHistoryId: 'render-lead',
      scenes: [scene(0, 12, 'Verse 1'), scene(12, 24, 'Chorus 1'), scene(24, 36, 'Outro')],
      lyricCues: Array.from({ length: 400 }, (_, i) => cue(`example sung line number ${i}`, 1 + (i % 10), 2 + (i % 10))),
    } }));
    const deps = { platforms: ALL_ON, history: {}, runner: runner(JSON.stringify({ youtube: { title: 'T' } })) };
    const input = { notes: 'n'.repeat(8000), links: { youtube: 'https://example.com/v' }, include: { lyrics: true, chapters: true } };
    const preview = await kit.previewPublishKitCopy(id, input, deps);
    expect(deps.runner.runPromptThroughProvider).not.toHaveBeenCalled();
    expect(preview.prompt).toContain('n'.repeat(8000));
    expect(preview.promptAdditions.map((a) => a.label)).toEqual(expect.arrayContaining(['Lyrics', 'Lyrics shortened to 4000 characters', 'Chapters', 'Links']));
    await kit.draftPublishKitCopy(id, { ...input, effort: 'high' }, deps);
    expect(deps.runner.runPromptThroughProvider.mock.calls[0][0]).toMatchObject({ prompt: preview.prompt, effort: 'high' });
    await expect(kit.previewPublishKitCopy(id, { notes: 'n'.repeat(8001) }, deps)).rejects.toMatchObject({ status: 422 });
  });

  it('keeps notes and a cleared link saved during drafting and applies the unchanged link and posts', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    await kit.updatePublishKitCopy(id, { links: { youtube: 'https://example.com/old' } });
    const { entered, reply, deps } = heldDraft();
    const draft = kit.draftPublishKitCopy(id, {
      notes: 'Old notes', links: { youtube: 'https://example.com/old', song: 'https://example.com/song' },
    }, deps);
    try {
      await entered.promise;
      await kit.updatePublishKitCopy(id, { notes: 'New notes', links: { youtube: '' } });
    } finally {
      reply.resolve();
    }
    const { project } = await draft;
    expect(project.publishKit.notes).toBe('New notes');
    expect(project.publishKit.links).toEqual({ song: 'https://example.com/song' });
    expect(project.publishKit.copy.youtube.title).toBe('Drafted');
  });

  it('drafts Hook copy only when the Hook is enabled', async () => {
    const reply = JSON.stringify({ sunoHook: { caption: 'Hook draft' }, x: { hook: 'Post' } });
    const enabled = await projects.createProject({ name: 'Hook' });
    const on = await kit.draftPublishKitCopy(enabled.id, {}, { platforms: { sunoHook: { enabled: true } }, history: {}, runner: runner(reply) });
    expect(on.project.publishKit.copy.sunoHook.caption).toBe('Hook draft');
    const disabled = await projects.createProject({ name: 'No Hook' });
    const off = await kit.draftPublishKitCopy(disabled.id, {}, { platforms: { x: { enabled: true } }, history: {}, runner: runner(reply) });
    expect(off.project.publishKit.copy.sunoHook).toBeUndefined();
    expect(validation.musicVideoPublishCopyPatchSchema.safeParse({ sunoHook: { caption: 'x'.repeat(301) } }).success).toBe(false);
  });

  it('drafts every platform from one call and keeps each field editable', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    const deps = { platforms: ALL_ON, history: {}, runner: runner(JSON.stringify({ youtube: { title: 'A title', description: 'desc', tags: ['music'] }, x: { hook: 'a hook', story: 'story' } })) };
    const { project } = await kit.draftPublishKitCopy(id, { notes: 'made it on a Sunday', links: { youtube: 'https://example.com/v' } }, deps);
    expect(deps.runner.runPromptThroughProvider).toHaveBeenCalledTimes(1);
    expect(deps.runner.runPromptThroughProvider.mock.calls[0][0]).toMatchObject({ source: 'music-video-publish-copy' });
    // Nothing beyond the title is ticked by default, so the model's tags are dropped and the choice is kept for a redraft.
    expect(project.publishKit).toMatchObject({ notes: 'made it on a Sunday', links: { youtube: 'https://example.com/v' }, copy: { youtube: { title: 'A title' }, x: { hook: 'a hook' } } });
    expect(project.publishKit.copy.youtube).not.toHaveProperty('tags');
    expect(project.publishKit.draftOptions).toEqual({ include: { title: true, lyrics: false, spend: false, chapters: false, hashtags: false }, length: 'short' });
    const edited = await kit.updatePublishKitCopy(id, { x: { hook: 'my own hook' } });
    expect(edited.project.publishKit.copy.x).toEqual({ hook: 'my own hook', story: 'story' });
    expect(edited.project.publishKit.copy.youtube.title).toBe('A title');
  });

  it('will not replace posts edited by hand unless the director confirms, and keeps fields the draft leaves out', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    await kit.updatePublishKitCopy(id, { youtube: { title: 'My title', tags: ['my tag'] } });
    const deps = { platforms: ALL_ON, history: {}, runner: runner(JSON.stringify({ youtube: { title: 'Drafted', description: 'd', tags: ['model tag'] } })) };
    await expect(kit.draftPublishKitCopy(id, {}, deps)).rejects.toMatchObject({ status: 409, code: 'PUBLISH_COPY_EDITED' });
    expect(deps.runner.runPromptThroughProvider).not.toHaveBeenCalled();
    const { project } = await kit.draftPublishKitCopy(id, { replaceEdited: true }, deps);
    expect(project.publishKit.copy.youtube).toEqual({ title: 'Drafted', description: 'd', tags: ['my tag'] });
    // Right after a draft nothing was edited, so redrafting needs no confirmation.
    await expect(kit.draftPublishKitCopy(id, {}, deps)).resolves.toBeTruthy();
  });

  it('merges the flyer fields as they are edited and clears the QR link override with an empty string', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    await kit.updatePublishKitCopy(id, { flyer: { title: 'EXAMPLE', url: 'https://example.com/watch' } });
    const { project } = await kit.updatePublishKitCopy(id, { flyer: { tagline: 'Out now', url: '' } });
    expect(project.publishKit.flyer).toEqual({ title: 'EXAMPLE', tagline: 'Out now', url: '' });
    expect(project.publishKit).not.toHaveProperty('copyEditedAt');
    expect(() => validation.musicVideoPublishCopyPatchSchema.parse({ flyer: { image: 'elsewhere' } })).toThrow();
    expect(() => validation.musicVideoPublishCopyPatchSchema.parse({ flyer: { imageFile: '../secrets.png' } })).toThrow();
    expect(validation.musicVideoPublishCopyPatchSchema.parse({ flyer: { image: 'gallery', imageFile: 'art.png' } }).flyer.imageFile).toBe('art.png');
  });

  it('saves the draft inputs as they are edited without marking the posts hand-edited', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    await kit.updatePublishKitCopy(id, { notes: 'made it on a Sunday', links: { youtube: 'https://example.com/v', song: 'https://example.com/s' } });
    await kit.updatePublishKitCopy(id, { links: { song: '' }, draftOptions: { include: { lyrics: true }, length: 'full' } });
    const { project } = await kit.updatePublishKitCopy(id, { draftOptions: { include: { spend: true } } });
    expect(project.publishKit).toMatchObject({
      notes: 'made it on a Sunday',
      links: { youtube: 'https://example.com/v' },
      draftOptions: { include: { lyrics: true, spend: true }, length: 'full' },
    });
    expect(project.publishKit.links).not.toHaveProperty('song');
    // Notes, links and options are draft inputs, not posts: a draft still runs without the replace confirmation.
    expect(project.publishKit).not.toHaveProperty('copyEditedAt');
  });

  it('keeps each platform row\'s answers, replacing that platform\'s and dropping blanks', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    await kit.updatePublishKitCopy(id, { postOptions: { suno: { songUrl: 'https://suno.com/s/AbCdEf123', pin: false }, x: { storyImage: 't2.jpg' } } });
    let { project } = await kit.updatePublishKitCopy(id, { postOptions: { suno: { songUrl: 'https://suno.com/song/abc', prompt: '' } } });
    expect(project.publishKit.postOptions).toEqual({ suno: { songUrl: 'https://suno.com/song/abc' }, x: { storyImage: 't2.jpg' } });
    ({ project } = await kit.updatePublishKitCopy(id, { postOptions: { x: {} } }));
    expect(project.publishKit.postOptions).toEqual({ suno: { songUrl: 'https://suno.com/song/abc' } });
    expect(project.publishKit).not.toHaveProperty('copyEditedAt');
    // A half-typed link is kept; an unknown platform or answer, or `again`, is refused.
    expect(validation.musicVideoPublishCopyPatchSchema.parse({ postOptions: { suno: { songUrl: 'https://su' } } }).postOptions.suno.songUrl).toBe('https://su');
    expect(() => validation.musicVideoPublishCopyPatchSchema.parse({ postOptions: { myspace: {} } })).toThrow();
    expect(() => validation.musicVideoPublishCopyPatchSchema.parse({ postOptions: { x: { color: 'red' } } })).toThrow();
    expect(() => validation.musicVideoPublishCopyPatchSchema.parse({ postOptions: { x: { again: true } } })).toThrow();
  });

  it('persists an explicit Instagram reel Facebook opt-out without changing Facebook receipts', async () => {
    const { id } = await projects.createProject({ name: 'Example video' });
    const options = { instagramShareToFacebook: false };
    expect(validation.musicVideoPublishPrepareSchema.parse(options)).toEqual(options);
    expect(() => validation.musicVideoPublishPrepareSchema.parse({ instagramShareToFacebook: 'false' })).toThrow();
    const patch = { postOptions: { instagram: options } };
    expect(validation.musicVideoPublishCopyPatchSchema.parse(patch)).toEqual(patch);
    expect(() => validation.musicVideoPublishCopyPatchSchema.parse({ postOptions: { instagram: { instagramShareToFacebook: 'false' } } })).toThrow();
    const { project } = await kit.updatePublishKitCopy(id, patch);
    expect(project.publishKit.postOptions.instagram).toEqual(options);
    expect(project.publishKit.posts?.facebook).toBeUndefined();
    const { project: updated } = await kit.updatePublishKitCopy(id, { postOptions: { instagram: { instagramShareToFacebook: true } } });
    expect(updated.publishKit.postOptions.instagram.instagramShareToFacebook).toBe(true);
    expect(updated.publishKit.posts?.facebook).toBeUndefined();
  });

  it('saves a Suno share link as the song page it opens, and keeps it as typed when it cannot be followed', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    const songId = '0a1b2c3d-1111-4222-8333-444455556666';
    const resolveUrl = async () => `https://suno.com/song/${songId}`;
    let { project } = await kit.updatePublishKitCopy(id, { links: { song: 'https://suno.com/s/AbCdEf123' } }, { resolveUrl });
    expect(project.publishKit.links.song).toBe(`https://suno.com/song/${songId}`);
    ({ project } = await kit.updatePublishKitCopy(id, { links: { song: 'https://suno.com/s/Gone1234' } }, { resolveUrl: async () => null }));
    expect(project.publishKit.links.song).toBe('https://suno.com/s/Gone1234');
  });

  it('clears tags an earlier draft wrote once hashtags are unticked', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    const reply = JSON.stringify({ youtube: { title: 'Drafted', description: 'd', tags: ['model tag'] } });
    const deps = { platforms: { youtube: { enabled: true } }, history: {}, runner: runner(reply) };
    const first = await kit.draftPublishKitCopy(id, { include: { hashtags: true } }, deps);
    expect(first.project.publishKit.copy.youtube.tags).toEqual(['model tag']);
    // A draft with YouTube off in between still remembers which tags the model wrote.
    await kit.draftPublishKitCopy(id, {}, { ...deps, platforms: { x: { enabled: true } }, runner: runner(JSON.stringify({ x: { hook: 'h' } })) });
    const second = await kit.draftPublishKitCopy(id, {}, deps);
    expect(second.project.publishKit.copy.youtube.tags).toEqual([]);
  });

  it('reports an unusable draft instead of saving it', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    await expect(kit.draftPublishKitCopy(id, {}, { platforms: ALL_ON, history: {}, runner: runner('sorry, no JSON') })).rejects.toMatchObject({ status: 502, code: 'PUBLISH_COPY_UNPARSEABLE' });
    expect((await projects.getProject(id)).publishKit).toBeFalsy();
  });

  it('drafts only the platforms the director posts to, keeps other copy, and passes their ratings on', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    await projects.mutateProjectRecord(id, (current) => ({ project: { ...current, publishKit: { copy: { reddit: { title: 'kept', body: '' } } } } }));
    const deps = {
      platforms: { x: { enabled: true }, suno: { enabled: true }, reddit: { enabled: false } },
      history: { x: { notes: [{ reception: 'good', notes: 'the cost hook worked' }] }, reddit: { notes: [{ reception: 'poor', notes: 'downvoted' }] } },
      runner: runner(JSON.stringify({ youtube: { title: 'T' }, x: { hook: 'h' }, reddit: { title: 'ignored' } })),
    };
    const { project } = await kit.draftPublishKitCopy(id, {}, deps);
    const prompt = deps.runner.runPromptThroughProvider.mock.calls[0][0].prompt;
    expect(prompt).toContain('"x":{');
    expect(prompt).toContain('"youtube":{'); // Suno's caption reuses it
    expect(prompt).not.toContain('"reddit":{');
    expect(prompt).toContain('x (good): the cost hook worked');
    expect(prompt).not.toContain('downvoted');
    expect(Object.keys(project.publishKit.copy).sort()).toEqual(['reddit', 'x', 'youtube']);
    expect(project.publishKit.copy.reddit.title).toBe('kept');
  });

  it('refuses to draft before any platform is turned on', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    await expect(kit.draftPublishKitCopy(id, {}, { platforms: {}, history: {}, runner: runner('{}') })).rejects.toMatchObject({ status: 409, code: 'PUBLISH_NO_PLATFORMS' });
  });

  it('skips platforms per release in copy drafts while keeping their saved copy', async () => {
    const { id } = await projects.createProject({ name: 'Example Song' });
    await kit.updatePublishKitCopy(id, { linkedin: { post: 'Saved LinkedIn' }, skippedTargets: ['linkedin', 'linkedin'] });
    const seen = [];
    const customRunner = {
      resolveProviderAndModel: async () => ({ provider: { id: 'p' }, selectedModel: 'm' }),
      runPromptThroughProvider: async ({ prompt }) => {
        seen.push(prompt);
        return { text: JSON.stringify({ x: { hook: 'New X hook', story: '' } }) };
      },
    };
    const { project } = await kit.draftPublishKitCopy(id, { replaceEdited: true }, {
      platforms: { x: { enabled: true }, linkedin: { enabled: true } },
      history: {},
      runner: customRunner,
    });
    expect(project.publishKit.skippedTargets).toEqual(['linkedin']);
    expect(project.publishKit.copy.linkedin.post).toBe('Saved LinkedIn');
    expect(project.publishKit.copy.x.hook).toBe('New X hook');
    expect(seen[0]).not.toMatch(/linkedin/i);
    const cleared = await kit.updatePublishKitCopy(id, { skippedTargets: [] });
    expect(cleared.project.publishKit.skippedTargets).toBeUndefined();
  });
});

describe('thumbnail frames', () => {
  const project = {
    scenes: [scene(0, 10, 'Verse 1'), scene(10, 20, 'Chorus 1', 'cutaway')],
    lyricCues: [cue('a line', 1, 6), cue('another line', 10, 20)],
  };

  it('looks inside each shot, away from its cuts, and where the shot has a moment with no lyric on screen, inside it', () => {
    const candidates = frames.thumbnailCandidates(project, 20);
    expect(candidates).toHaveLength(4);
    // Shot 1: lyrics cover 1–6 s of its 1.5–8.5 s middle, so both frames come from 6–8.5 s.
    const first = candidates.filter((c) => c.shot === 'mvs-0');
    for (const c of first) { expect(c.t).toBeGreaterThanOrEqual(6); expect(c.t).toBeLessThanOrEqual(8.5); }
    expect(first.every((c) => !c.lyric && c.performance)).toBe(true);
    // Shot 2 is sung throughout: its frames stay off the cuts and are marked as maybe carrying a lyric.
    const second = candidates.filter((c) => c.shot === 'mvs-10');
    for (const c of second) { expect(c.t).toBeGreaterThan(11.4); expect(c.t).toBeLessThan(18.6); }
    expect(second.every((c) => c.lyric && !c.performance)).toBe(true);
    // Too many shots: an even spread across the song, at most `max`.
    const many = { scenes: Array.from({ length: 40 }, (_, i) => scene(i, i + 1, `Shot ${i}`)) };
    const spread = frames.thumbnailCandidates(many, 40, { max: 10 });
    expect(spread).toHaveLength(10);
    expect(spread[spread.length - 1].t).toBeGreaterThan(30);
  });

  it('samples the master clock of a final with a cold open and adds the cold open as a candidate', () => {
    const candidates = frames.thumbnailCandidates({ ...project, titleCard: undefined }, 28, { leadSec: 8 });
    const cold = candidates.filter((c) => c.shot === 'cold-open');
    expect(cold).toHaveLength(2);
    for (const c of cold) { expect(c.t).toBeGreaterThan(0); expect(c.t).toBeLessThan(8); }
    const first = candidates.filter((c) => c.shot === 'mvs-0');
    for (const c of first) { expect(c.t).toBeGreaterThanOrEqual(14); expect(c.t).toBeLessThanOrEqual(16.5); }
    const second = candidates.filter((c) => c.shot === 'mvs-10');
    for (const c of second) { expect(c.t).toBeGreaterThan(19.4); expect(c.t).toBeLessThan(26.6); }
    expect(frames.thumbnailCandidates(project, 20, { leadSec: 0.5 }).some((c) => c.shot === 'cold-open')).toBe(false);
  });

  it('ignores a shot moved before the song even when it keeps a song span', () => {
    const moved = { ...project, scenes: [...project.scenes, { ...scene(2, 8, 'Gone'), sceneId: 'mvs-cold', preMusic: { durationSec: 4 } }] };
    expect(frames.thumbnailCandidates(moved, 20)).toEqual(frames.thumbnailCandidates(project, 20));
  });

  it('excludes title and outro windows even when lyrics cover every clean span', () => {
    const candidates = frames.thumbnailCandidates({
      scenes: [scene(0, 4, 'Opener'), scene(4, 12, 'Middle'), scene(12, 20, 'Outro')],
      titleCard: { enabled: true, title: 'Song', startSec: 0, endSec: 4, outro: true, outroStartSec: 12, outroEndSec: 20 },
      lyricCues: [cue('sung', 0, 20)],
    }, 20);
    expect(candidates).toHaveLength(2);
    expect(candidates.every(c => c.t > 4 && c.t < 12 && c.lyric)).toBe(true);
    const noShots = frames.thumbnailCandidates({ titleCard: { enabled: true, title: 'Song', startSec: 0, endSec: 8 } }, 10);
    expect(noShots.every(c => c.t >= 8)).toBe(true);
  });

  it('keeps the best frame of each shot, best first, favoring the singer and frames with no lyric', () => {
    const picked = frames.pickThumbnailFrames([
      { name: 'a1', shot: 'a', score: 10, performance: false, lyric: false },
      { name: 'a2', shot: 'a', score: 12, performance: false, lyric: false },
      { name: 'b1', shot: 'b', score: 11, performance: true, lyric: false },
      { name: 'c1', shot: 'c', score: 14, performance: false, lyric: true },
      { name: 'd1', shot: 'd', score: NaN, performance: true, lyric: false },
    ], 2);
    // b1 (11 × 1.15 = 12.65) beats a2 (12) and c1 (14 × 0.75 = 10.5); a failed score never makes the cut.
    expect(picked.map((c) => c.name)).toEqual(['b1', 'a2']);
  });

  it('scores a crisp frame over a blurred copy of it, and either over a near-black one', async () => {
    const sharp = (await import('sharp')).default;
    await mkdir(PATHS.videoThumbnails, { recursive: true });
    const crisp = join(PATHS.videoThumbnails, 'score-crisp.png');
    const blurred = join(PATHS.videoThumbnails, 'score-blurred.png');
    const dark = join(PATHS.videoThumbnails, 'score-dark.png');
    // A checkerboard: hard edges everywhere, which a blur or a dissolve smears.
    const cells = Buffer.alloc(320 * 180 * 3);
    for (let y = 0; y < 180; y++) for (let x = 0; x < 320; x++) cells.fill(((x >> 4) + (y >> 4)) % 2 ? 210 : 40, (y * 320 + x) * 3, (y * 320 + x) * 3 + 3);
    await sharp(cells, { raw: { width: 320, height: 180, channels: 3 } }).png().toFile(crisp);
    await sharp(crisp).blur(6).toFile(blurred);
    await sharp(crisp).linear(0.08, 0).toFile(dark);
    const [c, b, d] = await Promise.all([crisp, blurred, dark].map((p) => frames.scoreThumbnailFrame(p)));
    expect(c).toBeGreaterThan(b * 1.5);
    expect(b).toBeGreaterThan(d);
  });
});


it.skipIf(!ffmpeg)('preserves stale kit files and retires admission after a terminal cleanup-reference read failure', { timeout: 120000 }, async () => {
  const projectId = await renderedProject();
  const filename = 'shared-kit-example.mp4';
  const path = join(PATHS.videos, filename);
  await writeFile(path, 'synthetic shared output');
  await projects.mutateProjectRecord(projectId, current => ({ project: {
    ...current, publishKit: { exports: [{ filename }], thumbnails: [] },
  } }));
  const list = vi.spyOn(projects, 'listProjects').mockRejectedValueOnce(new Error('Synthetic project store unavailable'));
  try {
    const { jobId } = await kit.startPublishKitBuild(projectId);
    expect(await buildEnded(jobId)).toEqual({ type: 'error', error: 'Synthetic project store unavailable' });
    expect(kit.isPublishKitBuildActive(projectId)).toBe(false);
    expect(await readFile(path, 'utf8')).toBe('synthetic shared output');
    // Final record publication succeeded; only cleanup's reference read failed.
    const published = (await projects.getProject(projectId)).publishKit;
    expect(published.master.renderHistoryId).toBe('render-1');
    expect(published.exports.some(output => output.filename === filename)).toBe(false);
    const update = maintenance.deferredUpdate.request();
    // The build's event goes out before its admission release is journalled.
    try { await vi.waitFor(() => expect(maintenance.deferredUpdate.acquire(update.id)).toBe(true), { timeout: 10000 }); }
    finally { maintenance.deferredUpdate.finish(update.id, false); }
  } finally { list.mockRestore(); }
});

it.each(['before commit', 'after commit'])('reconciles files after a kit record mutation fails %s', async (failure) => {
  const { id } = await projects.createProject({ name: 'Example Publish Failure' });
  await mkdir(PATHS.videos, { recursive: true });
  await writeFile(join(PATHS.videos, 'publication-master.mp4'), 'synthetic master');
  await writeFile(join(PATHS.videos, 'previous-preview.mp4'), 'synthetic previous kit');
  await saveHistory([{ id: 'publication-render', filename: 'publication-master.mp4', durationSec: 1 }]);
  const previous = { builtAt: '2026-01-01T00:00:00.000Z', exports: [{ filename: 'previous-preview.mp4' }] };
  const mutateRecord = projects.mutateProjectRecord;
  await mutateRecord(id, current => ({ project: { ...current, renderHistoryId: 'publication-render', publishKit: previous } }));
  const find = vi.spyOn(ffmpegService, 'findFfmpeg').mockResolvedValue('example-ffmpeg');
  const paths = [];
  const encode = vi.spyOn(ffmpegService, 'runFfmpegProcess').mockImplementation(async ({ args }) => {
    const path = args.at(-1);
    await writeFile(path, 'synthetic output');
    paths.push(path);
    return { ok: true };
  });
  const mutate = vi.spyOn(projects, 'mutateProjectRecord').mockImplementationOnce(async (id, transform) => {
    if (failure === 'after commit') await mutateRecord(id, transform);
    else transform(await projects.getProject(id));
    throw new Error('Synthetic mutation failure');
  });
  try {
    const { jobId } = await kit.startPublishKitBuild(id);
    expect(await buildEnded(jobId)).toEqual({ type: 'error', error: 'Synthetic mutation failure' });
    const project = await projects.getProject(id);
    expect(paths.length).toBeGreaterThan(0);
    if (failure === 'after commit') {
      expect(project.publishKit.master.renderHistoryId).toBe('publication-render');
      for (const e of project.publishKit.exports) expect(existsSync(join(PATHS.videos, e.filename))).toBe(true);
    } else {
      expect(project.publishKit).toEqual(previous);
      for (const path of paths) expect(existsSync(path)).toBe(false);
    }
    expect(await readFile(join(PATHS.videos, previous.exports[0].filename), 'utf8')).toBe('synthetic previous kit');
  } finally {
    mutate.mockRestore();
    encode.mockRestore();
    find.mockRestore();
    await maintenance.finishResource('settlement', 'Output publication');
    await maintenance.finishResource('render:music-video-publish-kit', id);
  }
});

it.each(['before commit', 'after commit'])('reconciles a captured frame when record mutation fails %s', async (failure) => {
  const { id } = await projects.createProject({ name: 'Example Frame Capture Failure' });
  await mkdir(PATHS.videos, { recursive: true });
  await mkdir(PATHS.videoThumbnails, { recursive: true });
  await writeFile(join(PATHS.videos, 'frame-capture-master.mp4'), 'synthetic master');
  await saveHistory([{ id: 'frame-capture-render', filename: 'frame-capture-master.mp4', durationSec: 10 }]);
  const mutateRecord = projects.mutateProjectRecord;
  await mutateRecord(id, current => ({ project: { ...current, renderHistoryId: 'frame-capture-render' } }));
  const find = vi.spyOn(ffmpegService, 'findFfmpeg').mockResolvedValue('example-ffmpeg');
  let capturedPath = null;
  const encode = vi.spyOn(ffmpegService, 'runFfmpegProcess').mockImplementation(async ({ args }) => {
    capturedPath = args.at(-1);
    await writeFile(capturedPath, 'synthetic png');
    return { ok: true };
  });
  const mutate = vi.spyOn(projects, 'mutateProjectRecord').mockImplementationOnce(async (projectId, transform) => {
    if (failure === 'after commit') await mutateRecord(projectId, transform);
    else transform(await projects.getProject(projectId));
    throw new Error('Synthetic post-commit presentation failure');
  });
  try {
    await expect(kit.capturePublishKitFrame(id, 2)).rejects.toThrow('Synthetic post-commit presentation failure');
    expect(capturedPath).toBeTruthy();
    const project = await projects.getProject(id);
    if (failure === 'after commit') {
      expect(project.publishKit.frames).toHaveLength(1);
      expect(existsSync(capturedPath)).toBe(true);
    } else {
      expect(project.publishKit?.frames ?? []).toEqual([]);
      expect(existsSync(capturedPath)).toBe(false);
    }
  } finally {
    mutate.mockRestore();
    encode.mockRestore();
    find.mockRestore();
  }
});

it('defers releaseKitFiles during a backup snapshot cut, serializes with project media mutations, and retains live and tombstoned references', async () => {
  const { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } = await import('../../lib/backupSnapshotBoundary.js');
  await mkdir(PATHS.videoThumbnails, { recursive: true });
  const live = await projects.createProject({ name: 'Live Project' });
  const tombstoned = await projects.createProject({ name: 'Tombstoned Project' });
  const liveFile = `live-frame-${live.id.slice(3, 11)}.png`;
  const tombFile = `tomb-frame-${tombstoned.id.slice(3, 11)}.png`;
  const orphanFile = `orphan-frame-${live.id.slice(3, 11)}.png`;
  const racedFile = `raced-frame-${live.id.slice(3, 11)}.png`;
  for (const name of [liveFile, tombFile, orphanFile, racedFile]) {
    await writeFile(join(PATHS.videoThumbnails, name), 'synthetic png');
  }
  await projects.mutateProjectRecord(live.id, current => ({ project: { ...current, publishKit: { frames: [liveFile] } } }));
  await projects.mutateProjectRecord(tombstoned.id, current => ({ project: { ...current, publishKit: { frames: [tombFile] } } }));
  await projects.deleteProject(tombstoned.id);

  const releaseCut = await acquireBackupSnapshotCut();
  let pending;
  try {
    pending = kit.releaseKitFiles([liveFile, tombFile, orphanFile]);
    await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBeGreaterThanOrEqual(1));
    expect(existsSync(join(PATHS.videoThumbnails, orphanFile))).toBe(true);
  } finally {
    releaseCut();
  }
  await pending;
  expect(existsSync(join(PATHS.videoThumbnails, orphanFile))).toBe(false);
  expect(existsSync(join(PATHS.videoThumbnails, liveFile))).toBe(true);
  expect(existsSync(join(PATHS.videoThumbnails, tombFile))).toBe(true);

  let releaseMutation;
  const mutationHeld = new Promise(resolve => { releaseMutation = resolve; });
  let entered;
  const mutationEntered = new Promise(resolve => { entered = resolve; });
  const writer = projects.withProjectMediaMutation(async ({ mutateProjectRecord }) => {
    entered();
    await mutationHeld;
    await mutateProjectRecord(live.id, current => ({
      project: { ...current, publishKit: { ...current.publishKit, frames: [...current.publishKit.frames, racedFile] } },
    }));
  });
  await mutationEntered;
  const racedRelease = kit.releaseKitFiles([racedFile]);
  await new Promise(resolve => setImmediate(resolve));
  expect(existsSync(join(PATHS.videoThumbnails, racedFile))).toBe(true);
  releaseMutation();
  await Promise.all([writer, racedRelease]);
  expect(existsSync(join(PATHS.videoThumbnails, racedFile))).toBe(true);
});
