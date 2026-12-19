import { describe, it as vitestIt, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { mkdir, writeFile, readFile } from 'fs/promises';
import { createHash } from 'crypto';
import { ownTestBodies } from '../../lib/mockPathsDataRoot.js';
import { lockAllAnchors, writeCandidatePng } from './spriteTestFixtures.js';
import { restoreSharpThreads, sha256 } from './walk.testFixtures.js';

afterAll(restoreSharpThreads);

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'sprite-walk-test-'));

// Fail-fast cancellation (--bail from another worker) settles a test's wrapper
// while its body keeps writing into TEST_ROOT; teardown drains the bodies first
// so the root is not removed under them and recreated by their next write.
const owned = ownTestBodies(vitestIt);

const it = owned.it;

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
const executeTuiRun = vi.fn(() => new Promise(() => {}));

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
const probeVideoDuration = vi.fn(async () => null);

vi.mock('../../lib/ffmpeg.js', async (importOriginal) => ({
  ...await importOriginal(),
  probeVideoDuration: (...args) => probeVideoDuration(...args),
}));

// The real helper measures the anchor with sharp; the stub reports a fixed
// PORTRAIT size so the local lane's canvas choice is exercised for real (the
// chooser is the production one — only the measurement is stubbed).
const STUB_ANCHOR_SIZE = { width: 512, height: 896 };

const prepareWalkAnchorChromaInput = vi.fn(async (_anchorAbs, destAbs, _chromaKey, chooseCanvas = null) => {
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

const runWalkPostprocess = vi.fn(async ({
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
const EXTRACTED_FRAME_NAMES = ['source-0001.png', 'source-0002.png', 'source-0003.png'];

const extractVideoFrames = vi.fn(async (_videoPath, rawDir) => {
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
const H3_MODEL = {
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

let localRuntimeReady = true;

vi.mock('../../lib/mediaModels.js', async (importOriginal) => ({
  ...await importOriginal(),
  getVideoModels: () => [H3_MODEL],
}));

vi.mock('../videoGen/runtimes.js', async (importOriginal) => ({
  ...await importOriginal(),
  BYOV_RUNTIME_INFO: { minimax_h3: { label: 'MiniMax H3 MLX' } },
  isByovRuntimeReady: async () => localRuntimeReady,
}));

vi.mock('../../lib/hfCache.js', async (importOriginal) => ({
  ...await importOriginal(),
  inspectModelCache: async () => ({ cached: true, sizeBytes: 1, snapshotPath: '/snap' }),
  findCachedRepoFiles: async () => ['/snap/a.safetensors'],
}));

const enqueuedVideoJobs = [];

const queuedJobsById = new Map();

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

const records = await import('./records.js');

const { listSpriteAssets } = await import('./paths.js');

const { lockReference } = await import('./reference.js');

const { getWalkState, approveWalkDirection, rerunWalkPostprocess, unlockWalkSet, getWalkSourceFrames } = await import('./walk.js');

const { SPRITE_DIRECTIONS } = await import('./prompts.js');

let seq = 0;

const newId = () => `walker-${++seq}`;

async function characterWithLockedAnchors(id, directions = ['east']) {
  await records.createRecord({ kind: 'character', name: 'Walker' }, id);
  await lockAllAnchors(TEST_ROOT, id, { lockReference, directions, records });
  return id;
}

// `anchored: true` builds the run the way the source-pipeline importer leaves
// it (#2978): every embedded path stays anchored at the SOURCE repo root
// (`art-source/sprites/<id>/…`) because the importer copies manifests
// byte-for-byte against pinned hashes. Readers must re-anchor at read time.
async function makeCandidateRun(recordId, direction, {
  stripBytes = `strip-${direction}`, anchored = false, frameCount = 8, fps = 12,
  anchorSha256,
} = {}) {
  const runId = `walk-${direction}-${(seq++).toString(16).padStart(8, '0')}`;
  const runDir = join(TEST_ROOT, 'sprites', recordId, 'runs', runId, 'generated');
  await mkdir(runDir, { recursive: true });
  const stripName = `${recordId}-walk-${direction}-strip.png`;
  await writeFile(join(runDir, stripName), stripBytes);
  const anchor = (rel) => (anchored ? `art-source/sprites/${recordId}/${rel}` : rel);
  const stripRel = `runs/${runId}/generated/${stripName}`;
  const packaged = {
    schemaVersion: 1,
    kind: 'deterministically-packaged-grok-walk-video',
    characterId: recordId,
    direction,
    frameRate: fps,
    frameCount,
    stripPath: anchor(stripRel),
    stripSha256: sha256(Buffer.from(stripBytes)),
  };
  const manifestRel = `runs/${runId}/generated/${recordId}-walk-${direction}-manifest.json`;
  await writeFile(join(runDir, `${recordId}-walk-${direction}-manifest.json`), JSON.stringify(packaged));
  await writeFile(join(TEST_ROOT, 'sprites', recordId, 'runs', runId, 'animation-run.json'), JSON.stringify({
    schemaVersion: 1,
    kind: 'grok-game-animation-frames-run',
    status: 'candidate',
    id: runId,
    characterId: recordId,
    direction,
    chromaKey: '#FF00FF',
    ...(anchorSha256 ? { anchorSha256 } : {}),
    createdAt: new Date().toISOString(),
    postprocessManifest: anchor(manifestRel),
    // The run's i2v clip — imported alongside the run since #2984, and
    // anchored the same way every other imported path is.
    sourceVideoPath: anchor(`runs/${runId}/generated/source-video.mp4`),
    // Real candidate records carry the packed-strip preview the UI renders.
    // The importer stamps it as `path` (repo-anchored); PortOS uses `stripPath`.
    stripPreview: {
      ...(anchored ? { path: anchor(stripRel) } : { stripPath: stripRel }),
      frameCount, fps, cellWidth: 384, cellHeight: 384, row: 0, startColumn: 0,
    },
  }));
  return { runId, manifestRel };
}

/**
 * Build ONE approved direction the way the source-pipeline importer leaves it
 * (#2895/#2984): the run under `<base>/<runId>/` with every embedded path
 * anchored at the SOURCE repo root, no `id` field at all, and — unless
 * `clip: false` — the `source-video.mp4` the importer now copies across.
 *
 * `declaredBase` differs from `base` to reproduce source-tree layout drift: the
 * manifests say one run layout while the files sit under the other, and both
 * spellings denote the same run.
 */
async function makeImportedDirection(recordId, direction, {
  base = 'grok', declaredBase = base, clip = true, frameCount = 8, fps = 12,
  status = 'approved',
} = {}) {
  const runId = `run-${(seq++).toString(16)}`;
  const spriteRoot = join(TEST_ROOT, 'sprites', recordId);
  const genAbs = join(spriteRoot, base, runId, 'generated');
  await mkdir(genAbs, { recursive: true });
  const anchor = (rel) => `art-source/sprites/${recordId}/${rel}`;
  const declaredRun = `${declaredBase}/${runId}`;
  const stripRel = `${declaredRun}/generated/${direction}-strip.png`;
  const manifestRel = `${declaredRun}/generated/${direction}-manifest.json`;
  const stripBytes = `imported-strip-${direction}`;
  await writeFile(join(genAbs, `${direction}-strip.png`), stripBytes);
  await writeFile(join(genAbs, `${direction}-manifest.json`), JSON.stringify({
    schemaVersion: 1,
    kind: 'deterministically-packaged-grok-walk-video',
    characterId: recordId,
    direction,
    frameRate: fps,
    frameCount,
    stripPath: anchor(stripRel),
    stripSha256: sha256(Buffer.from(stripBytes)),
  }));
  if (clip) await writeFile(join(genAbs, 'source-video.mp4'), 'IMPORTED-CLIP');
  await writeFile(join(spriteRoot, base, runId, 'animation-run.json'), JSON.stringify({
    kind: 'grok-walk-animation-run',
    status: 'candidate',
    characterId: recordId,
    direction,
    postprocessManifest: anchor(manifestRel),
    sourceVideoPath: anchor(`${declaredRun}/generated/source-video.mp4`),
    stripPreview: {
      path: anchor(stripRel), frameCount, fps, cellWidth: 384, cellHeight: 384, row: 0, startColumn: 0,
    },
  }));
  return {
    runId,
    entry: { status, runPath: anchor(declaredRun), runManifest: anchor(manifestRel) },
  };
}

// A finalized, imported character: `perDirection` maps each direction to its
// makeImportedDirection options. Both the selection and the frozen walk set are
// copied source-anchored, exactly as the importer leaves them.
async function importedCharacter(id, perDirection) {
  const walkDir = join(TEST_ROOT, 'sprites', id, 'walk');
  await mkdir(walkDir, { recursive: true });
  const directions = {};
  const runIds = {};
  for (const [direction, options] of Object.entries(perDirection)) {
    const made = await makeImportedDirection(id, direction, options);
    directions[direction] = made.entry;
    runIds[direction] = made.runId;
  }
  await writeFile(join(walkDir, `${id}-walk-selection-v1.json`), JSON.stringify({
    schemaVersion: 1,
    kind: 'reviewed-directional-walk-selection',
    characterId: id,
    status: 'complete',
    animationTargets: {},
    directions,
  }));
  await writeFile(join(walkDir, `${id}-walk-set-v1.json`), JSON.stringify({
    schemaVersion: 1,
    kind: 'finalized-eight-direction-walk-set',
    characterId: id,
    status: 'final',
    selectionPath: `art-source/sprites/${id}/walk/${id}-walk-selection-v1.json`,
    directionOrder: SPRITE_DIRECTIONS,
    directions,
  }));
  return runIds;
}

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

// The Loop Trimmer can only DROP columns from a packed strip, so the raw frames
// are the only path back to a HIGHER frame count — and they are invisible
// everywhere else by design. These cover the narrow read that surfaces them.
describe('getWalkSourceFrames', () => {
  // Braced deliberately: `mockClear()` RETURNS the mock, and a beforeEach that
  // returns a function hands vitest a teardown callback — which would then call
  // the extractor with no arguments after every test in this block.
  beforeEach(() => { extractVideoFrames.mockClear(); });

  const rawName = (i) => `source-${String(i).padStart(4, '0')}.png`;

  async function seedRawFrames(runAbs, count) {
    const rawAbs = join(runAbs, 'generated', 'raw');
    await mkdir(rawAbs, { recursive: true });
    for (let i = 1; i <= count; i++) await writeFile(join(rawAbs, rawName(i)), `raw-${i}`);
    return rawAbs;
  }

  // The provenance the packer records: the window it chose out of the usable
  // span, plus which raw frames became packed columns.
  //
  // `windowStart: 2` with a first packed frame at raw index 5 encodes a usable
  // span starting at raw frame 3 (span.start = 2) — deliberately NOT the
  // degenerate span.start = 0 case, where `windowStart + 1` and
  // `frames[0].sourceFrameIndex` coincide and a translation that ignored the
  // packed frames entirely would still look correct.
  async function stampCycleProvenance(id, runId, direction = 'east', {
    sourcePaths = true, shas = true, partial = false,
  } = {}) {
    const manifestAbs = join(
      TEST_ROOT, 'sprites', id, 'runs', runId, 'generated', `${id}-walk-${direction}-manifest.json`,
    );
    const manifest = JSON.parse(await readFile(manifestAbs, 'utf8'));
    manifest.cycleSelection = {
      windowStart: 2, windowLength: 4, endpointSeamScore: 1.25, medianMotionScore: 3.5,
      periodEstimate: 4, periodAgreement: 'ok',
    };
    manifest.frames = [5, 7].map((index, i) => ({
      sourceFrameIndex: index,
      // `partial` declares a path on only the first frame — evidence about one
      // frame is not evidence about the rest.
      ...(sourcePaths && !(partial && i > 0)
        ? { sourcePath: `runs/${runId}/generated/raw/${rawName(index)}` }
        : {}),
      // The bytes `seedRawFrames` writes, so a matching hash is the healthy case.
      ...(shas && !(partial && i > 0) ? { sourceSha256: sha256(Buffer.from(`raw-${index}`)) } : {}),
    }));
    await writeFile(manifestAbs, JSON.stringify(manifest));
  }

  it('lists every raw frame, the cycle window, and the packed columns', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await makeCandidateRun(id, 'east');
    const runAbs = join(TEST_ROOT, 'sprites', id, 'runs', runId);
    const rawAbs = await seedRawFrames(runAbs, 8);
    // A non-frame file in the same directory must not be listed as a frame.
    await writeFile(join(rawAbs, 'notes.txt'), 'scratch');
    await writeFile(join(runAbs, 'generated', 'source-video.mp4'), 'CLIP');
    await stampCycleProvenance(id, runId);

    const out = await getWalkSourceFrames(id, runId);
    expect(out.available).toBe(true);
    expect(out.reason).toBeNull();
    expect(out.extractionFps).toBe(12);
    expect(out.frames).toHaveLength(8);
    expect(out.frames[0]).toEqual({ index: 1, path: `runs/${runId}/generated/raw/source-0001.png` });
    expect(out.selectedSourceIndices).toEqual([5, 7]);
    // `windowStart` counts from the usable span the packer kept (here starting at
    // raw frame 3), while the client renders raw 1-based numbering — so the
    // window is re-expressed off the FIRST PACKED frame, not off windowStart+1
    // (which would be 3, four frames to the left of the frames it covers).
    expect(out.cycle).toMatchObject({
      windowStart: 2, windowLength: 4, windowStartFrame: 5, windowEndFrame: 9,
      periodEstimate: 4, periodAgreement: 'ok',
    });
    expect(out.cycleProvenance).toBe('verified');
    // Older records predate run.frameCount/run.fps — the packed preview is the
    // fallback the re-derive control seeds from.
    expect(out.current).toEqual({ frameCount: 8, fps: 12 });
    expect(out.editable).toBe(true);
    expect(out.lockReason).toBeNull();
    // The set target, not a free authoring range, bounds the re-derive.
    expect(out.target).toMatchObject({ frameCount: 8, fps: 12 });
    expect(extractVideoFrames).not.toHaveBeenCalled();
  });

  // The read must stay side-effect free: the importer never copies raw/, so
  // every imported run lands here — extracting from the read would spawn an
  // ffmpeg decode per direction just because the trimmer rendered.
  it('reports raw-frames-cleaned WITHOUT extracting when the clip is on disk', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await makeCandidateRun(id, 'east');
    const generatedAbs = join(TEST_ROOT, 'sprites', id, 'runs', runId, 'generated');
    await writeFile(join(generatedAbs, 'source-video.mp4'), 'CLIP');

    const out = await getWalkSourceFrames(id, runId);
    expect(extractVideoFrames).not.toHaveBeenCalled();
    expect(out.available).toBe(false);
    expect(out.reason).toBe('raw-frames-cleaned');
    expect(out.frames).toEqual([]);
    // …and the run is still re-derivable: the clip is what that depends on.
    expect(out.editable).toBe(true);
  });

  it('re-extracts from the clip only when the caller asks for it', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await makeCandidateRun(id, 'east');
    const generatedAbs = join(TEST_ROOT, 'sprites', id, 'runs', runId, 'generated');
    await writeFile(join(generatedAbs, 'source-video.mp4'), 'CLIP');

    const out = await getWalkSourceFrames(id, runId, { extract: true });
    expect(extractVideoFrames).toHaveBeenCalledWith(
      join(generatedAbs, 'source-video.mp4'),
      join(generatedAbs, 'raw'),
    );
    expect(out.available).toBe(true);
    expect(out.frames.map((f) => f.index)).toEqual([1, 2, 3]);
    // No packaged provenance stamped on this run: the window and the packed
    // columns report empty rather than inventing a selection.
    expect(out.cycle).toBeNull();
    expect(out.selectedSourceIndices).toEqual([]);
    expect(out.cycleProvenance).toBe('none');
  });

  // A manifest's frame indices were recorded against the extraction that packed
  // the strip; frames re-extracted here may not be the same files. Marking the
  // wrong frames as "the gait cycle" is worse than marking none.
  it('withholds the cycle markers when the manifest\'s source frames are not on disk', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await makeCandidateRun(id, 'east');
    const runAbs = join(TEST_ROOT, 'sprites', id, 'runs', runId);
    await seedRawFrames(runAbs, 4); // only 1–4 exist; the manifest names 5 and 7
    await stampCycleProvenance(id, runId);

    const out = await getWalkSourceFrames(id, runId);
    expect(out.available).toBe(true);
    expect(out.cycleProvenance).toBe('stale');
    expect(out.cycle).toBeNull();
    expect(out.selectedSourceIndices).toEqual([]);
  });

  // The subtle case a filename check cannot catch: BOTH extractions name their
  // output source-%04d.png, so a source pipeline that sampled at a different fps
  // declares files that all "exist" here while holding different moments of the
  // clip. The bytes are what settle it.
  it('withholds the markers when the declared frames are present but not the same bytes', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await makeCandidateRun(id, 'east');
    const runAbs = join(TEST_ROOT, 'sprites', id, 'runs', runId);
    await seedRawFrames(runAbs, 8);
    await stampCycleProvenance(id, runId);
    // Same filename, different content — exactly a re-extraction at another fps.
    await writeFile(join(runAbs, 'generated', 'raw', rawName(5)), 'a-different-moment');

    const out = await getWalkSourceFrames(id, runId);
    expect(out.cycleProvenance).toBe('stale');
    expect(out.cycle).toBeNull();
    expect(out.selectedSourceIndices).toEqual([]);
  });

  // A minimal manifest that declares no sourcePath has nothing to verify — take
  // it at its word rather than punishing it for being terse. A PARTIALLY
  // declared one is different: evidence about one frame is not evidence about
  // the rest, so it stays unverified.
  it('trusts a manifest that declares no source paths, but not a partial one', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const bare = await makeCandidateRun(id, 'east');
    await seedRawFrames(join(TEST_ROOT, 'sprites', id, 'runs', bare.runId), 8);
    await stampCycleProvenance(id, bare.runId, 'east', { sourcePaths: false, shas: false });
    const bareOut = await getWalkSourceFrames(id, bare.runId);
    expect(bareOut.cycleProvenance).toBe('verified');
    expect(bareOut.selectedSourceIndices).toEqual([5, 7]);

    const half = await makeCandidateRun(id, 'east');
    await seedRawFrames(join(TEST_ROOT, 'sprites', id, 'runs', half.runId), 8);
    await stampCycleProvenance(id, half.runId, 'east', { partial: true });
    const halfOut = await getWalkSourceFrames(id, half.runId);
    expect(halfOut.cycleProvenance).toBe('stale');
    expect(halfOut.selectedSourceIndices).toEqual([]);
  });

  it('reports no-source-video rather than an empty-looking success', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: { clip: false } });

    const out = await getWalkSourceFrames(id, runIds.east);
    expect(out.available).toBe(false);
    expect(out.reason).toBe('no-source-video');
    expect(out.frames).toEqual([]);
    expect(extractVideoFrames).not.toHaveBeenCalled();
  });

  // An imported run's manifest names everything under the SOURCE repo root, and
  // it commonly lives under `grok/` — both must resolve, or the trimmer would
  // show an empty grid for exactly the runs this feature exists for.
  it('re-anchors an imported run\'s frames onto the layout it actually lives in', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: {} });
    await unlockWalkSet(id);
    const generatedAbs = join(TEST_ROOT, 'sprites', id, 'grok', runIds.east, 'generated');

    const out = await getWalkSourceFrames(id, runIds.east, { extract: true });
    expect(extractVideoFrames).toHaveBeenCalledWith(
      join(generatedAbs, 'source-video.mp4'),
      join(generatedAbs, 'raw'),
    );
    expect(out.frames[0].path).toBe(`grok/${runIds.east}/generated/raw/source-0001.png`);
    expect(out.imported).toBe(true);
    expect(out.editable).toBe(true);
    expect(out.lockReason).toBeNull();
  });

  // `editable` answers a different question from `available`: these mirror the
  // guards rerunWalkPostprocess actually applies, so the UI never offers a
  // re-derive the server will 409.
  it('locks a finalized set and names the unlock as the reason', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: {} });

    const out = await getWalkSourceFrames(id, runIds.east);
    expect(out.editable).toBe(false);
    expect(out.lockReason).toBe('finalized');
    await expect(rerunWalkPostprocess(id, { runId: runIds.east }))
      .rejects.toMatchObject({ code: 'WALK_SET_FINAL' });
  });

  it('locks an approved direction and names the reopen as the reason', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await makeCandidateRun(id, 'east');
    await writeFile(join(TEST_ROOT, 'sprites', id, 'runs', runId, 'generated', 'source-video.mp4'), 'CLIP');
    await approveWalkDirection(id, { direction: 'east', runId });

    const out = await getWalkSourceFrames(id, runId);
    expect(out.editable).toBe(false);
    expect(out.lockReason).toBe('approved');
    await expect(rerunWalkPostprocess(id, { runId }))
      .rejects.toMatchObject({ code: 'RUN_APPROVED' });
  });

  // Frames can exist for a run whose clip has since been deleted — listable, but
  // nothing to re-derive from. The two facts must not collapse.
  it('lists frames but refuses the re-derive when only the clip is gone', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await makeCandidateRun(id, 'east');
    await seedRawFrames(join(TEST_ROOT, 'sprites', id, 'runs', runId), 4);

    const out = await getWalkSourceFrames(id, runId);
    expect(out.available).toBe(true);
    expect(out.frames).toHaveLength(4);
    expect(out.editable).toBe(false);
    expect(out.lockReason).toBe('no-source-video');
  });

  // A synthesized redraw cycle (#2924) is a legitimate trimmer source with no
  // run directory behind it — a soft sentinel, not the 404 an unknown id earns.
  it('reports run-not-packaged for an imagegen redraw cycle', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const dir = join(TEST_ROOT, 'sprites', id, 'imagegen', 'v19');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'clean-alpha.png'), 'strip');
    await writeFile(join(dir, 'walk-east-v19-manifest.json'), JSON.stringify({
      schemaVersion: 1,
      characterId: id,
      direction: 'east',
      cellSize: 384,
      cycle: { frameCount: 12, referenceFps: 12, stripAlpha: 'imagegen/v19/clean-alpha.png' },
    }));
    await mkdir(join(TEST_ROOT, 'sprites', id, 'walk'), { recursive: true });
    await writeFile(join(TEST_ROOT, 'sprites', id, 'walk', `${id}-walk-selection-v1.json`), JSON.stringify({
      schemaVersion: 1,
      characterId: id,
      status: 'in-progress',
      directions: {
        east: {
          status: 'approved',
          runId: `${id}-v19-east`,
          runPath: 'imagegen/v19',
          runManifest: 'imagegen/v19/walk-east-v19-manifest.json',
        },
      },
    }));

    const out = await getWalkSourceFrames(id, `${id}-v19-east`);
    expect(out.available).toBe(false);
    expect(out.reason).toBe('run-not-packaged');
    expect(out.editable).toBe(false);
    expect(out.current).toEqual({ frameCount: 12, fps: 12 });
    // Not finalized here (no walk-set file), so the clipless reason stands.
    expect(out.lockReason).toBe('no-source-video');

    /**
     * …but a FROZEN set outranks it. This branch hardcoded 'no-source-video',
     * so for a redraw-only direction — the one shape with no run directory —
     * the Loop Trimmer treated a finalized set as merely clipless: it left
     * `CycleTarget` enabled (which 409s on change) and suppressed the lock
     * panel carrying the unlock. Both are the defects #3043 exists to fix,
     * reachable through the single direction that has no run behind it.
     */
    await writeFile(join(TEST_ROOT, 'sprites', id, 'walk', `${id}-walk-set-v1.json`), JSON.stringify({
      schemaVersion: 1,
      kind: 'finalized-eight-direction-walk-set',
      characterId: id,
      status: 'final',
      directionOrder: SPRITE_DIRECTIONS,
      directions: {
        east: {
          status: 'approved',
          runId: `${id}-v19-east`,
          runPath: 'imagegen/v19',
          runManifest: 'imagegen/v19/walk-east-v19-manifest.json',
        },
      },
    }));
    const frozen = await getWalkSourceFrames(id, `${id}-v19-east`);
    expect(frozen.lockReason).toBe('finalized');
  });

  it('404s an unknown run', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await expect(getWalkSourceFrames(id, 'walk-east-deadbeef'))
      .rejects.toMatchObject({ status: 404, code: 'RUN_NOT_FOUND' });
  });
});

describe('listSpriteAssets run-intermediate exclusion', () => {
  it('omits raw extraction frames but keeps packaged frames and the review sheet', async () => {
    const id = await characterWithLockedAnchors(newId(), []);
    const gen = join(TEST_ROOT, 'sprites', id, 'grok', 'walk-east-00c0ffee', 'generated');
    await mkdir(join(gen, 'raw'), { recursive: true });
    await mkdir(join(gen, 'frames'), { recursive: true });
    await mkdir(join(gen, 'review'), { recursive: true });
    await writeFile(join(gen, 'raw', 'source-0001.png'), 'raw');
    // Included assets are real images: this public listing also probes their
    // headers. Corrupt-image handling belongs to pathsAssets.test.js.
    await writeCandidatePng(join(gen, 'frames', '00-left-contact.png'));
    await writeCandidatePng(join(gen, 'review', 'contrast.png'));
    const assets = await listSpriteAssets(id);
    const paths = assets.map((a) => a.path);
    expect(paths).not.toContain('grok/walk-east-00c0ffee/generated/raw/source-0001.png');
    expect(paths).toContain('grok/walk-east-00c0ffee/generated/frames/00-left-contact.png');
    expect(paths).toContain('grok/walk-east-00c0ffee/generated/review/contrast.png');
    for (const path of [
      'grok/walk-east-00c0ffee/generated/frames/00-left-contact.png',
      'grok/walk-east-00c0ffee/generated/review/contrast.png',
    ]) {
      expect(assets.find(asset => asset.path === path)).toMatchObject({ width: 64, height: 64, format: 'png', frameCount: 1 });
    }
  });
});

describe('getWalkState — run directory with no readable record', () => {
  it('skips the orphan instead of failing the whole read', async () => {
    // A run directory can exist with no `animation-run.json`: the server died
    // between creating it and writing the record, or a partial copy landed. The
    // scan used to keep that null (`isWalkRun(null)` is true, since a run with no
    // `track` IS a walk run) and then dereference `.id` on it — taking the entire
    // walk panel down with a 500 for one stray directory.
    const id = await characterWithLockedAnchors(newId());
    await mkdir(join(TEST_ROOT, 'sprites', id, 'runs', 'walk-east-orphaned', 'generated'), { recursive: true });
    const state = await getWalkState(id);
    expect(state.runs).toEqual([]);
  });

  it('still surfaces the healthy runs alongside an orphan directory', async () => {
    const id = await characterWithLockedAnchors(newId());
    const { runId } = await makeCandidateRun(id, 'east');
    await mkdir(join(TEST_ROOT, 'sprites', id, 'runs', 'walk-east-orphaned2', 'generated'), { recursive: true });
    const state = await getWalkState(id);
    expect(state.runs.map((r) => r.id)).toEqual([runId]);
  });
});
