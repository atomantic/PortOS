// Shared fixtures for the walk.*.test.js suites (test-only helpers).
// Importing this module registers the suites' shared module mocks and file-level
// hooks, so every walk suite imports it first, before any mocked module.

import { it as vitestIt, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { ownTestBodies } from '../../lib/mockPathsDataRoot.js';
import { capSharpThreads } from './spriteTestFixtures.js';

export const restoreSharpThreads = capSharpThreads();

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

afterAll(restoreSharpThreads);

export const TEST_ROOT = mkdtempSync(join(tmpdir(), 'sprite-walk-test-'));

// Fail-fast cancellation (--bail from another worker) settles a test's wrapper
// while its body keeps writing into TEST_ROOT; teardown drains the bodies first
// so the root is not removed under them and recreated by their next write.
export const owned = ownTestBodies(vitestIt);

export const it = owned.it;

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  Object.assign(actual.PATHS, {
    data: TEST_ROOT,
    sprites: join(TEST_ROOT, 'sprites'),
    images: join(TEST_ROOT, 'images'),
    videos: join(TEST_ROOT, 'videos'),
  });
  return actual;
});

// Walk generation now runs grok as an observable TUI session (executeTuiRun)
// rather than a headless media-job. Default mock returns a promise that never
// resolves, so the fire-and-forget render started by startWalkGeneration does
// NOT race the test with a background attach; a happy-path test overrides it
// with mockImplementationOnce to simulate grok writing the MP4.
export const executeTuiRun = vi.fn(() => new Promise(() => {}));

vi.mock('../tuiPromptRunner.js', () => ({
  executeTuiRun: (...args) => executeTuiRun(...args),
}));

vi.mock('../../lib/image/imageCleanDefaults.js', () => ({
  resolveImageCleaners: () => ({ cleanC2PA: false, denoise: false }),
}));

vi.mock('../settings.js', () => ({
  getSettings: async () => ({
    imageGen: { mode: 'grok', grok: { enabled: true, grokPath: '/usr/local/bin/grok' } },
  }),
}));

// The clip-length contract now comes from the dependency-free lib/grokVideoClip.js
// leaf (#3022), so the videoGen graph is out of this suite by construction — no
// mock needed, and the REAL `[6, 10]` list is what the assertions below exercise.

// ffprobe isn't available to every test environment and the suite's stub clips
// aren't decodable media anyway, so the delivered-clip-length probe is a spy:
// unmocked it resolves null (the real "couldn't measure" path), and a test that
// cares about a measured value primes it with mockResolvedValueOnce.
export const probeVideoDuration = vi.fn(async () => null);

vi.mock('../../lib/ffmpeg.js', async (importOriginal) => ({
  ...await importOriginal(),
  probeVideoDuration: (...args) => probeVideoDuration(...args),
}));

// The real helper measures the anchor with sharp; the stub reports a fixed
// PORTRAIT size so the local lane's canvas choice is exercised for real (the
// chooser is the production one — only the measurement is stubbed).
export const STUB_ANCHOR_SIZE = { width: 512, height: 896 };

export const prepareWalkAnchorChromaInput = vi.fn(async (_anchorAbs, destAbs, _chromaKey, chooseCanvas = null) => {
  await mkdir(join(destAbs, '..'), { recursive: true });
  await writeFile(destAbs, 'stub-chroma-anchor');
  const canvas = chooseCanvas ? chooseCanvas(STUB_ANCHOR_SIZE) : null;
  return {
    preparation: canvas
      ? 'composited-over-solid-chroma-matte-padded-to-render-canvas'
      : 'composited-over-solid-chroma-matte',
    canvas,
    sha256: createHash('sha256').update('stub-chroma-anchor').digest('hex'),
  };
});

export const runWalkPostprocess = vi.fn(async ({
  runRel, runAbs, recordId, direction, frameCount = 8, fps = 12,
}) => {
  // Faithfully land the packed strip AND the packaged manifest on disk (the real
  // postprocess writes both) — getWalkState's missing-strip guard flips a
  // candidate whose strip is absent to an error, and approveWalkDirection
  // re-validates the manifest, so a mock that only returned paths would make a
  // re-derived run look broken and un-approvable.
  const stripBytes = 'packaged-strip-bytes';
  await mkdir(join(runAbs, 'generated'), { recursive: true });
  await writeFile(join(runAbs, 'generated', 'strip.png'), stripBytes);
  await writeFile(join(runAbs, 'generated', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    kind: 'deterministically-packaged-grok-walk-video',
    characterId: recordId,
    direction,
    frameCount,
    frameRate: fps,
    stripPath: `${runRel}/generated/strip.png`,
    stripSha256: createHash('sha256').update(Buffer.from(stripBytes)).digest('hex'),
  }));
  return {
    manifestPath: `${runRel}/generated/manifest.json`,
    stripPreview: {
      stripPath: `${runRel}/generated/strip.png`, frameCount, fps, cellWidth: 384, cellHeight: 384, row: 0, startColumn: 0,
    },
  };
});

// The real extractor shells out to ffmpeg; the source-frame reader (#2980)
// re-extracts on demand when `raw/` was cleaned, so stand in for it with a mock
// that lands the same `source-NNNN.png` shape on disk and returns the sorted
// names, exactly as the real one does.
export const EXTRACTED_FRAME_NAMES = ['source-0001.png', 'source-0002.png', 'source-0003.png'];

export const extractVideoFrames = vi.fn(async (_videoPath, rawDir) => {
  await mkdir(rawDir, { recursive: true });
  for (const name of EXTRACTED_FRAME_NAMES) {
    await writeFile(join(rawDir, name), `re-extracted:${name}`);
  }
  return [...EXTRACTED_FRAME_NAMES];
});

vi.mock('./walkPostprocess.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    prepareWalkAnchorChromaInput: (...args) => prepareWalkAnchorChromaInput(...args),
    runWalkPostprocess: (...args) => runWalkPostprocess(...args),
    extractVideoFrames: (...args) => extractVideoFrames(...args),
  };
});

// ── Local render lane (#4876) ───────────────────────────────────────────────
// The lane's own unit coverage lives in localAnimationRender.test.js; what these
// mocks buy HERE is that the real lane logic runs THROUGH walk.js, so the
// dispatch, the run-record provenance, and the job-backed staleness rule are
// exercised end to end. Only the ENVIRONMENT is stubbed — the model catalog, the
// runtime/weight probes, and the job queue — never the lane itself, which would
// make these assertions a restatement of the mock.
export const H3_MODEL = {
  id: 'minimax_h3_8bit',
  name: 'MiniMax H3 MLX 8-bit',
  repo: 'pipenetwork/MiniMax-H3-MLX-8bit',
  revision: 'rev-abc',
  runtime: 'minimax_h3',
  defaultFrames: 124,
  frameOptions: [107, 124, 141, 158, 175],
  supportedModes: ['text', 'image', 'fflf'],
  fpsOptions: [24],
  defaultWidth: 1344,
  defaultHeight: 768,
  resolutionOptions: [
    { w: 1344, h: 768 }, { w: 1024, h: 768 }, { w: 768, h: 768 }, { w: 768, h: 1024 },
  ],
};

export const runtimeReadiness = { ready: true };

vi.mock('../../lib/mediaModels.js', async (importOriginal) => ({
  ...await importOriginal(),
  getVideoModels: () => [H3_MODEL],
}));

vi.mock('../videoGen/runtimes.js', async (importOriginal) => ({
  ...await importOriginal(),
  BYOV_RUNTIME_INFO: { minimax_h3: { label: 'MiniMax H3 MLX' } },
  isByovRuntimeReady: async () => runtimeReadiness.ready,
}));

vi.mock('../../lib/hfCache.js', async (importOriginal) => ({
  ...await importOriginal(),
  inspectModelCache: async () => ({ cached: true, sizeBytes: 1, snapshotPath: '/snap' }),
  findCachedRepoFiles: async () => ['/snap/a.safetensors'],
}));

export const enqueuedVideoJobs = [];

export const queuedJobsById = new Map();

vi.mock('../mediaJobQueue/index.js', async (importOriginal) => ({
  ...await importOriginal(),
  enqueueJob: (job) => {
    const id = `mjob-${enqueuedVideoJobs.length + 1}`;
    enqueuedVideoJobs.push({ id, ...job });
    queuedJobsById.set(id, { id, status: 'running' });
    return { jobId: id, position: 1, status: 'queued' };
  },
  getJob: (id) => queuedJobsById.get(id) || null,
}));

beforeEach(() => {
  executeTuiRun.mockClear();
  executeTuiRun.mockImplementation(() => new Promise(() => {}));
  prepareWalkAnchorChromaInput.mockClear();
  runWalkPostprocess.mockClear();
  // Reset the probe too (not just mockClear): a `mockResolvedValueOnce` primed
  // by a test whose run errors before packageRun would otherwise stay queued
  // and leak its value into the next test's first probe.
  probeVideoDuration.mockReset();
  probeVideoDuration.mockResolvedValue(null);
  rmSync(join(TEST_ROOT, 'sprite-records.json'), { force: true });
});

afterAll(async () => {
  try {
    await owned.drain();
  } finally {
    rmSync(TEST_ROOT, { recursive: true, force: true });
  }
});
