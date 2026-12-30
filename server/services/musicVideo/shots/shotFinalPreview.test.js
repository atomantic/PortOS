import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../../lib/mockPathsDataRoot.js';

vi.mock('../../../lib/fileUtils.js', async (actual) => makePathsProxy(await actual(), { dataRoot: () => lazyTempDataRoot('portos-shot-final-preview-test-') }));

const state = vi.hoisted(() => ({
  project: null,
  historyItem: null,
  composedPlan: null,
  encodeDocumentCalls: 0,
}));

vi.mock('../projects/projects.js', () => ({ getProject: vi.fn(async () => state.project) }));
vi.mock('../../videoGen/history.js', async (actual) => ({
  ...await actual(),
  getHistoryItem: vi.fn(async (id) => (state.historyItem?.id === id ? state.historyItem : null)),
}));
vi.mock('../render/shotSegmentPlan.js', async (actual) => ({
  ...(await actual()),
  planShotSegments: vi.fn(async () => state.composedPlan),
}));
vi.mock('../render/shotSegmentRender.js', async (actual) => ({
  ...(await actual()),
  renderSegment: vi.fn(async (_plan, segment) => {
    mkdirSync(join(segment.path, '..'), { recursive: true });
    writeFileSync(segment.path, 'fake-mp4');
    return segment.path;
  }),
}));
vi.mock('../composition/documentRender.js', () => ({
  prepareDocumentRender: vi.fn(async () => ({ directory: '/tmp/doc', width: 64, height: 64, fps: 24, durationSec: 4, songDurationSec: 4 })),
  encodeDocumentComposition: vi.fn(async ({ outputPath }) => {
    state.encodeDocumentCalls += 1;
    writeFileSync(outputPath, 'rendered-doc-shot');
    return { width: 64, height: 64, fps: 24, durationSec: 1 };
  }),
}));

const { findFfmpeg } = await import('../../../lib/ffmpeg.js');
const ffmpegBin = await findFfmpeg();
const ffprobeBin = ffmpegBin ? ffmpegBin.replace(/ffmpeg(\.exe)?$/, 'ffprobe$1') : null;
const available = Boolean(ffmpegBin && ffprobeBin && (() => {
  try {
    execFileSync(ffprobeBin, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})());

const { PATHS } = await import('../../../lib/fileUtils.js');
const { captureMusicVideoEvidence } = await import('../../../lib/musicVideo/musicVideoDependencies.js');
const { shotSegmentDir } = await import('../render/shotSegmentPaths.js');
const { shotSegmentFile } = await import('../render/shotRenderJobs.js');
const { getShotFinalPreview, renderShotFinalPreview } = await import('./shotFinalPreview.js');

describe.skipIf(!available)('shotFinalPreview', () => {
  beforeAll(() => {
    mkdirSync(PATHS.videos, { recursive: true });
    // 1s red (cold open / shot 1), 1s blue (shot 2), 1s green (shot 3) @ 24 fps
    execFileSync(ffmpegBin, [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=red:size=64x64:rate=24:duration=1',
      '-f', 'lavfi', '-i', 'color=blue:size=64x64:rate=24:duration=1',
      '-f', 'lavfi', '-i', 'color=green:size=64x64:rate=24:duration=1',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
      '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      join(PATHS.videos, 'final.mp4'),
    ]);
  });

  afterAll(cleanupTempDataRoots);

  beforeEach(() => {
    state.project = null;
    state.historyItem = { id: 'final-1', filename: 'final.mp4', fps: 24, numFrames: 72, songStartSec: 1 };
    state.composedPlan = null;
    state.encodeDocumentCalls = 0;
  });

  it('extracts and caches the exact frame-aligned shot slice from a document final render, served by shotSegmentFile', async () => {
    const project = {
      id: 'mv-doc-1',
      composition: { mode: 'document' },
      renderHistoryId: 'final-1',
      scenes: [
        { sceneId: 'shot-a', startSec: 0, endSec: 1, videoHistoryId: 'clip-a', offsetFrames: 18 },
        { sceneId: 'shot-b', startSec: 1, endSec: 2, videoHistoryId: 'clip-b' },
      ],
    };
    project.renderDependencies = captureMusicVideoEvidence(project, { clipFrames: false });
    state.project = project;

    // With songStartSec=1, shot-a [0..1s] lands at [1..2s] of final.mp4 (blue)
    const preview = await getShotFinalPreview('mv-doc-1', 'shot-a');
    expect(preview).toMatchObject({
      available: true,
      source: 'final-render',
      stale: false,
      staleReasons: [],
      canRender: true,
      startSec: 0,
      endSec: 1,
      offsetFrames: 18,
      fps: 24,
    });
    expect(preview.url).toBe(`/api/music-video/mv-doc-1/shot-renders/${preview.name}`);
    const filePath = shotSegmentFile('mv-doc-1', preview.name);
    expect(filePath).toBeTruthy();

    const probe = JSON.parse(execFileSync(ffprobeBin, ['-v', 'error', '-show_format', '-of', 'json', filePath]));
    expect(Number(probe.format.duration)).toBeCloseTo(1, 1);
    const pixel = execFileSync(ffmpegBin, ['-v', 'error', '-i', filePath, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    expect(pixel[2]).toBeGreaterThan(pixel[0] + 100);

    // Editing shot-b must NOT mark shot-a stale
    project.scenes[1].offsetFrames = 12;
    const stillCurrent = await getShotFinalPreview('mv-doc-1', 'shot-a');
    expect(stillCurrent.stale).toBe(false);

    // Editing shot-a's filmLook DOES mark shot-a stale
    project.scenes[0].filmLook = { version: 2, grain: 0.6 };
    const stalePreview = await getShotFinalPreview('mv-doc-1', 'shot-a');
    expect(stalePreview.available).toBe(true);
    expect(stalePreview.stale).toBe(true);
    expect(stalePreview.staleReasons.length).toBeGreaterThan(0);

    // Rendering just shot-a caches a fresh shot-preview and clears stale
    const fresh = await renderShotFinalPreview('mv-doc-1', 'shot-a');
    expect(state.encodeDocumentCalls).toBe(1);
    expect(fresh).toMatchObject({ available: true, source: 'shot-preview', stale: false });
    expect(shotSegmentFile('mv-doc-1', fresh.name)).toBeTruthy();

    // Subsequent GET hits the fresh cache without re-encoding
    const cached = await getShotFinalPreview('mv-doc-1', 'shot-a');
    expect(cached).toMatchObject({ available: true, source: 'shot-preview', stale: false, name: fresh.name });
  });

  it('reuses a cached composed shot segment directly without slicing', async () => {
    const dir = shotSegmentDir('mv-comp-1');
    mkdirSync(dir, { recursive: true });
    const segName = `${'a'.repeat(32)}-${'b'.repeat(32)}.mp4`;
    const segPath = join(dir, segName);
    writeFileSync(segPath, 'cached-segment');

    state.project = {
      id: 'mv-comp-1',
      composition: { mode: 'composed' },
      scenes: [{ sceneId: 'shot-1', startSec: 2, endSec: 4, videoHistoryId: 'clip-1', offsetFrames: 6 }],
    };
    state.composedPlan = {
      fps: 24,
      dir,
      segments: [{ sceneId: 'shot-1', startSec: 2, endSec: 4, frames: 48, path: segPath }],
    };

    const preview = await getShotFinalPreview('mv-comp-1', 'shot-1');
    expect(preview).toMatchObject({
      available: true,
      source: 'segment',
      stale: false,
      canRender: true,
      name: segName,
      url: `/api/music-video/mv-comp-1/shot-renders/${segName}`,
      offsetFrames: 6,
    });
    expect(existsSync(segPath)).toBe(true);
  });

  it('reports unavailable states cleanly for untimed shots, missing final renders, and unknown scenes', async () => {
    state.project = {
      id: 'mv-doc-2',
      composition: { mode: 'document' },
      renderHistoryId: null,
      scenes: [
        { sceneId: 'untimed', startSec: null, endSec: null },
        { sceneId: 'timed', startSec: 0, endSec: 2 },
      ],
    };
    expect(await getShotFinalPreview('mv-doc-2', 'untimed')).toEqual({ available: false, reason: 'untimed', canRender: false });
    expect(await getShotFinalPreview('mv-doc-2', 'timed')).toEqual({ available: false, reason: 'no-final-render', canRender: true });
    await expect(getShotFinalPreview('mv-doc-2', 'missing')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
});

describe('shotFinalPreview extract: false defense-in-depth', () => {
  afterAll(cleanupTempDataRoots);

  beforeEach(() => {
    mkdirSync(PATHS.videos, { recursive: true });
    writeFileSync(join(PATHS.videos, 'final-readonly.mp4'), 'stub-final-render');
    state.historyItem = { id: 'final-readonly', filename: 'final-readonly.mp4', fps: 24, numFrames: 72, songStartSec: 0 };
    state.composedPlan = null;
    state.encodeDocumentCalls = 0;
  });

  it('returns not-cached without creating directories or spawning ffmpeg on a cache miss when extract is false', async () => {
    state.project = {
      id: 'mv-readonly-miss',
      composition: { mode: 'document' },
      renderHistoryId: 'final-readonly',
      scenes: [{ sceneId: 'shot-a', startSec: 0, endSec: 1, videoHistoryId: 'clip-a' }],
    };
    const segDir = shotSegmentDir('mv-readonly-miss');
    expect(existsSync(segDir)).toBe(false);

    const preview = await getShotFinalPreview('mv-readonly-miss', 'shot-a', { extract: false });
    expect(preview).toEqual({ available: false, reason: 'not-cached', canRender: false });
    expect(existsSync(segDir)).toBe(false);
  });
});
