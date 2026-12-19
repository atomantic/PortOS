import { spriteEvents } from './events.js';
import { describe, it as vitestIt, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { mkdir, writeFile, readFile } from 'fs/promises';
import { createHash } from 'crypto';
import { ownTestBodies } from '../../lib/mockPathsDataRoot.js';
import { lockAllAnchors } from './spriteTestFixtures.js';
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

const { lockReference, loadManifest } = await import('./reference.js');

const { getWalkState, startWalkGeneration, attachTuiWalkResult, approveWalkDirection, rerunWalkPostprocess, setWalkTarget } = await import('./walk.js');

const { SPRITE_DIRECTIONS, ANCHOR_DIRECTIONS } = await import('./prompts.js');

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

describe('startWalkGeneration — local render lane (#4876)', () => {
  beforeEach(() => {
    localRuntimeReady = true;
    enqueuedVideoJobs.length = 0;
    queuedJobsById.clear();
  });

  it('defaults to grok when no provider is requested, exactly as before the lane existed', async () => {
    const id = await characterWithLockedAnchors(newId());
    const res = await startWalkGeneration(id, { direction: 'east' });
    expect(res.provider).toBe('grok');
    expect(res.shellSession).toBe(res.runId);
    expect(enqueuedVideoJobs).toHaveLength(0);
    expect(executeTuiRun).toHaveBeenCalled();
    const [run] = (await getWalkState(id)).runs;
    expect(run.provider).toBe('grok-tui');
    expect(run.jobId).toBeUndefined();
  });

  for (const runtime of ['minimax_h3', 'minimax_h3_cuda']) {
    it(`pins both endpoints through ${runtime} and persists the exact inputs/prompt`, async () => {
      const originalRuntime = H3_MODEL.runtime;
      H3_MODEL.runtime = runtime;
      try {
        const id = await characterWithLockedAnchors(newId(), ['east']);
        const correctionPrompt = '  lift both feet.\nKeep the hat!  ';
        const { runId } = await startWalkGeneration(id, {
          direction: 'east', provider: 'local', returnToIdleAnchor: true, correctionPrompt,
        });
        const params = enqueuedVideoJobs[0].params;
        expect(params.mode).toBe('fflf');
        expect(params.lastImagePath).toBe(params.sourceImagePath);
        expect(params.prompt.endsWith(correctionPrompt)).toBe(true);
        expect(prepareWalkAnchorChromaInput).toHaveBeenCalledOnce();
        const stored = JSON.parse(await readFile(join(TEST_ROOT, 'sprites', id, 'runs', runId, 'animation-run.json'), 'utf8'));
        const reloaded = (await getWalkState(id)).runs.find((run) => run.id === runId);
        expect(reloaded).toMatchObject({
          conditioningMode: 'fflf', returnToIdleAnchor: true, direction: 'east',
          renderPrompt: params.prompt, correctionPrompt,
        });
        expect(stored.conditioningInputs.first).toEqual(stored.conditioningInputs.last);
        expect(stored.conditioningInputs.first).toEqual({
          path: stored.animationInputPath,
          sha256: createHash('sha256').update(await readFile(params.sourceImagePath)).digest('hex'),
        });
        expect(executeTuiRun).not.toHaveBeenCalled();
      } finally {
        H3_MODEL.runtime = originalRuntime;
      }
    });

  }

  it('refuses unsupported endpoint mode before queue admission or any run record', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const modes = H3_MODEL.supportedModes;
    H3_MODEL.supportedModes = ['image'];
    try {
      await expect(startWalkGeneration(id, { direction: 'east', provider: 'local', returnToIdleAnchor: true }))
        .rejects.toMatchObject({ code: 'LOCAL_VIDEO_MODE_UNSUPPORTED' });
      expect(enqueuedVideoJobs).toHaveLength(0);
      expect((await getWalkState(id)).runs).toHaveLength(0);
    } finally {
      H3_MODEL.supportedModes = modes;
    }
  });

  it('refuses an anchor changed behind its lock without queueing a render', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const reference = await loadManifest(id);
    const anchor = reference.anchors.find((item) => item.direction === 'east');
    await writeFile(join(TEST_ROOT, 'sprites', id, anchor.path), 'changed after lock');
    await expect(startWalkGeneration(id, { direction: 'east', provider: 'local', returnToIdleAnchor: true }))
      .rejects.toMatchObject({ code: 'ANCHOR_STALE' });
    expect(enqueuedVideoJobs).toHaveLength(0);
  });

  it('queues a MEDIA JOB instead of a TUI session when provider is local', async () => {
    const id = await characterWithLockedAnchors(newId());
    executeTuiRun.mockClear();
    const res = await startWalkGeneration(id, { direction: 'east', provider: 'local', duration: 6 });
    expect(executeTuiRun).not.toHaveBeenCalled();
    expect(res.provider).toBe('local');
    expect(enqueuedVideoJobs[0].params).not.toHaveProperty('lastImagePath');
    expect(res.jobId).toBe('mjob-1');
    // No PTY exists, so the card must not offer a Shell deep-link.
    expect(res.shellSession).toBeUndefined();
    // owner 'sprites' + the spriteWalk tag is the shipped contract the client's
    // pending-render rehydrate reads; spriteAnimation is what the durable
    // completion hook decodes.
    expect(enqueuedVideoJobs[0]).toMatchObject({ kind: 'video', owner: 'sprites' });
    expect(enqueuedVideoJobs[0].params.spriteWalk).toEqual({ recordId: id, direction: 'east' });
    expect(enqueuedVideoJobs[0].params.spriteAnimation).toMatchObject({ recordId: id, track: 'walk', direction: 'east' });
    expect(enqueuedVideoJobs[0].params).toMatchObject({
      modelId: 'minimax_h3_8bit',
      mode: 'image',
      // 6s at 24fps = 144 requested → 141 is the nearest legal H3 count.
      numFrames: 141,
      fps: 24,
      hidden: true,
    });
    expect(enqueuedVideoJobs[0].params.prompt).toMatch(/walk-in-place/);
  });

  it('renders on the canvas matching the ANCHOR aspect, not the model default', async () => {
    const id = await characterWithLockedAnchors(newId());
    await startWalkGeneration(id, { direction: 'east', provider: 'local' });
    // The stub anchor is 512x896 (portrait). H3 defaults to 1344x768; sending
    // that would center-crop the character's head and feet off.
    expect(enqueuedVideoJobs[0].params).toMatchObject({ width: 768, height: 1024 });
  });

  it('stamps the lane, model, runtime, geometry, and job id on the run record', async () => {
    const id = await characterWithLockedAnchors(newId());
    const { runId } = await startWalkGeneration(id, { direction: 'east', provider: 'local', duration: 6 });
    const run = (await getWalkState(id)).runs.find((r) => r.id === runId);
    expect(run).toMatchObject({
      provider: 'minimax-h3-local',
      videoModelId: 'minimax_h3_8bit',
      videoRuntime: 'minimax_h3',
      renderFrames: 141,
      renderFps: 24,
      renderWidth: 768,
      renderHeight: 1024,
      jobId: 'mjob-1',
      status: 'rendering',
    });
    // The provenance spread must WIN over the grok defaults, not be overwritten.
    expect(run.shellSession).toBeNull();
    // The postprocess knobs stay the SET's target, untouched by the render
    // geometry above — a 141-frame 24fps source clip still packs the pinned cycle.
    const { walkTarget } = await getWalkState(id);
    expect(run.frameCount).toBe(walkTarget.frameCount);
    expect(run.fps).toBe(walkTarget.fps);
    expect(run.frameCount).not.toBe(run.renderFrames);
    expect(run.animationInputPreparation).toBe('composited-over-solid-chroma-matte-padded-to-render-canvas');
  });

  it('409s before writing any run record when the local runtime is not installed', async () => {
    const id = await characterWithLockedAnchors(newId());
    localRuntimeReady = false;
    await expect(startWalkGeneration(id, { direction: 'east', provider: 'local' }))
      .rejects.toMatchObject({ status: 409, code: 'LOCAL_VIDEO_PROVIDER_NOT_READY' });
    expect((await getWalkState(id)).runs).toHaveLength(0);
    expect(enqueuedVideoJobs).toHaveLength(0);
  });

  it('rejects an unknown provider rather than falling back to the paid lane', async () => {
    const id = await characterWithLockedAnchors(newId());
    await expect(startWalkGeneration(id, { direction: 'east', provider: 'minimax' }))
      .rejects.toMatchObject({ status: 400, code: 'ANIMATION_PROVIDER_INVALID' });
    expect(executeTuiRun).not.toHaveBeenCalledWith(expect.objectContaining({ label: expect.stringContaining(id) }));
  });

  it('keeps a long-running local render LIVE past the grok staleness cutoff', async () => {
    const id = await characterWithLockedAnchors(newId());
    const { runId } = await startWalkGeneration(id, { direction: 'east', provider: 'local' });
    // Backdate the run well beyond grok's ~31-minute cutoff. A local H3 clip is
    // a multi-hour render, so the wall clock must not decide this.
    const runJson = join(TEST_ROOT, 'sprites', id, 'runs', runId, 'animation-run.json');
    const stored = JSON.parse(await readFile(runJson, 'utf8'));
    stored.createdAt = new Date(Date.now() - 5 * 60 * 60_000).toISOString();
    await writeFile(runJson, JSON.stringify(stored));
    const run = (await getWalkState(id)).runs.find((r) => r.id === runId);
    expect(run.status).toBe('rendering');
  });

  it('flips a local run to error as soon as its job settles without an attach', async () => {
    const id = await characterWithLockedAnchors(newId());
    const { runId } = await startWalkGeneration(id, { direction: 'east', provider: 'local' });
    // Job terminal but the run still says 'rendering' — the server died between
    // the two. Reported immediately rather than after a wall-clock wait.
    queuedJobsById.set('mjob-1', { id: 'mjob-1', status: 'failed', error: 'oom' });
    const run = (await getWalkState(id)).runs.find((r) => r.id === runId);
    expect(run.status).toBe('error');
    expect(run.postprocessError).toMatch(/interrupted/);
  });

  it('leaves a local run alone when the queue has forgotten its job but the clock is young', async () => {
    const id = await characterWithLockedAnchors(newId());
    const { runId } = await startWalkGeneration(id, { direction: 'east', provider: 'local' });
    queuedJobsById.delete('mjob-1');
    const run = (await getWalkState(id)).runs.find((r) => r.id === runId);
    expect(run.status).toBe('rendering');
  });

  it('keeps a local run that renders for HOURS then packs looking healthy, and still blocked', async () => {
    // The user-visible shape of the packaging-window bug: `getWalkState` is what
    // the card polls every few seconds while a run packages, and the in-flight
    // guard reads the same normalized state. Anchoring the window on `createdAt`
    // made a successful 3-hour render report "interrupted" the instant it began
    // to pack AND released the guard — so a Regenerate click would start a second
    // multi-hour render for a facing that already had a good candidate.
    const id = await characterWithLockedAnchors(newId());
    const { runId } = await startWalkGeneration(id, { direction: 'east', provider: 'local' });
    const runJson = join(TEST_ROOT, 'sprites', id, 'runs', runId, 'animation-run.json');
    const stored = JSON.parse(await readFile(runJson, 'utf8'));
    stored.createdAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    stored.status = 'postprocessing';
    stored.postprocessingStartedAt = new Date().toISOString();
    await writeFile(runJson, JSON.stringify(stored));

    const run = (await getWalkState(id)).runs.find((r) => r.id === runId);
    expect(run.status).toBe('postprocessing');
    expect(run.postprocessError).toBeUndefined();
    await expect(startWalkGeneration(id, { direction: 'east', provider: 'local' }))
      .rejects.toMatchObject({ code: 'WALK_RENDER_IN_PROGRESS' });
  });

  it('errors a run whose PACKAGING itself was interrupted, freeing the direction', async () => {
    const id = await characterWithLockedAnchors(newId());
    const { runId } = await startWalkGeneration(id, { direction: 'east', provider: 'local' });
    const runJson = join(TEST_ROOT, 'sprites', id, 'runs', runId, 'animation-run.json');
    const stored = JSON.parse(await readFile(runJson, 'utf8'));
    stored.status = 'postprocessing';
    stored.postprocessingStartedAt = new Date(Date.now() - 40 * 60_000).toISOString();
    await writeFile(runJson, JSON.stringify(stored));

    const run = (await getWalkState(id)).runs.find((r) => r.id === runId);
    expect(run.status).toBe('error');
    // Both in-flight guards count `postprocessing` as busy, so without the
    // normalization this direction would be unrenderable forever.
    await expect(startWalkGeneration(id, { direction: 'east', provider: 'local' })).resolves.toBeTruthy();
  });

  it('reports a local attach that found no clip in local terms, not grok terms', async () => {
    const id = await characterWithLockedAnchors(newId());
    const { runId } = await startWalkGeneration(id, { direction: 'east', provider: 'local' });
    await attachTuiWalkResult(id, runId, join(TEST_ROOT, 'sprites', id, 'runs', runId, 'generated', 'source-video.mp4'));
    const stored = JSON.parse(await readFile(join(TEST_ROOT, 'sprites', id, 'runs', runId, 'animation-run.json'), 'utf8'));
    expect(stored.status).toBe('error');
    expect(stored.postprocessError).toMatch(/Render Queue/);
    expect(stored.postprocessError).not.toMatch(/shell session/);
  });

  it('runs the SAME deterministic postprocess on a local clip as on a grok one', async () => {
    const id = await characterWithLockedAnchors(newId());
    const { runId } = await startWalkGeneration(id, { direction: 'east', provider: 'local', returnToIdleAnchor: true });
    const videoAbs = join(TEST_ROOT, 'sprites', id, 'runs', runId, 'generated', 'source-video.mp4');
    await writeFile(videoAbs, 'local-rendered-clip');
    runWalkPostprocess.mockClear();
    const persisted = [];
    const onChanged = ({ recordId }) => {
      if (recordId === id) persisted.push(JSON.parse(readFileSync(
        join(TEST_ROOT, 'sprites', id, 'runs', runId, 'animation-run.json'), 'utf8',
      )).status);
    };
    spriteEvents.on('changed', onChanged);
    try {
      await attachTuiWalkResult(id, runId, videoAbs);
    } finally {
      spriteEvents.off('changed', onChanged);
    }
    expect(persisted).toEqual(['postprocessing', 'candidate']);
    expect(runWalkPostprocess).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(await readFile(join(TEST_ROOT, 'sprites', id, 'runs', runId, 'animation-run.json'), 'utf8'));
    expect(stored.status).toBe('candidate');
    expect(stored.conditioningMode).toBe('fflf');
    expect(stored.conditioningInputs.first).toEqual(stored.conditioningInputs.last);
    // Provenance survives packaging, so an approved frame set still names the
    // model that produced it.
    expect(stored.provider).toBe('minimax-h3-local');
    expect(stored.videoModelId).toBe('minimax_h3_8bit');
  });
});

describe('attachTuiWalkResult (grok-tui completion)', () => {
  // Write a source video directly into a run's generated dir (grok's TUI run
  // saves it there in production) and return its abs path.
  async function landVideo(id, runId, bytes = 'grok-clip') {
    const videoAbs = join(TEST_ROOT, 'sprites', id, 'runs', runId, 'generated', 'source-video.mp4');
    await mkdir(join(videoAbs, '..'), { recursive: true });
    await writeFile(videoAbs, bytes);
    return videoAbs;
  }

  it('refuses to attach onto an approved run (a late render must not overwrite frozen evidence)', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await makeCandidateRun(id, 'east');
    await approveWalkDirection(id, { direction: 'east', runId });
    const videoAbs = await landVideo(id, runId, 'late');
    runWalkPostprocess.mockClear();
    await attachTuiWalkResult(id, runId, videoAbs);
    expect(runWalkPostprocess).not.toHaveBeenCalled();
    const { runs } = await getWalkState(id);
    expect(runs.find((r) => r.id === runId).status).toBe('candidate'); // untouched
  });

  it('refuses to attach after the walk set is finalized', async () => {
    const id = await characterWithLockedAnchors(newId(), ANCHOR_DIRECTIONS);
    for (const direction of SPRITE_DIRECTIONS) {
      const { runId } = await makeCandidateRun(id, direction);
      await approveWalkDirection(id, { direction, runId });
    }
    const staleRunId = 'walk-east-0badc0de';
    await mkdir(join(TEST_ROOT, 'sprites', id, 'runs', staleRunId, 'generated'), { recursive: true });
    await writeFile(join(TEST_ROOT, 'sprites', id, 'runs', staleRunId, 'animation-run.json'), JSON.stringify({
      schemaVersion: 1, id: staleRunId, status: 'rendering', characterId: id, direction: 'east', chromaKey: '#FF00FF',
    }));
    const videoAbs = await landVideo(id, staleRunId, 'late');
    runWalkPostprocess.mockClear();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await attachTuiWalkResult(id, staleRunId, videoAbs);
      expect(runWalkPostprocess).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith(expect.stringContaining('walk set is finalized'));
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('skips silently when the run record is missing', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const videoAbs = await landVideo(id, 'walk-east-deadbeef');
    await attachTuiWalkResult(id, 'walk-east-deadbeef', videoAbs); // no throw
    expect(runWalkPostprocess).not.toHaveBeenCalled();
  });

  it('files a canceled retry as error without re-attaching a prior source-video.mp4 on disk', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await startWalkGeneration(id, { direction: 'east' });
    const videoAbs = await landVideo(id, runId, 'prior-failed-clip');
    runWalkPostprocess.mockClear();
    await attachTuiWalkResult(id, runId, videoAbs, { canceled: true });
    expect(runWalkPostprocess).not.toHaveBeenCalled();
    const { runs } = await getWalkState(id);
    const run = runs.find((r) => r.id === runId);
    expect(run.status).toBe('error');
    expect(run.postprocessError).toBe('The local render was canceled');
    expect(run.completedAt).toBeTruthy();
    expect(await readFile(videoAbs, 'utf8')).toBe('prior-failed-clip');
  });
});

describe('rerunWalkPostprocess', () => {
  it('404s an unknown run and 409s a run with no video', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await expect(rerunWalkPostprocess(id, { runId: 'walk-east-deadbeef' }))
      .rejects.toMatchObject({ code: 'RUN_NOT_FOUND' });
    const { runId } = await startWalkGeneration(id, { direction: 'east' });
    await expect(rerunWalkPostprocess(id, { runId }))
      .rejects.toMatchObject({ code: 'VIDEO_NOT_READY' });
  });

  it('re-packages a landed video and 409s an approved run', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await startWalkGeneration(id, { direction: 'east' });
    const videoAbs = join(TEST_ROOT, 'sprites', id, 'runs', runId, 'generated', 'source-video.mp4');
    await writeFile(videoAbs, 'landed');
    const run = await rerunWalkPostprocess(id, { runId });
    expect(run.status).toBe('candidate');

    // Approve it (needs a packaged manifest + strip on disk), then rerun 409s.
    const { runId: approvedRun } = await makeCandidateRun(id, 'east');
    await writeFile(join(TEST_ROOT, 'sprites', id, 'runs', approvedRun, 'generated', 'source-video.mp4'), 'landed');
    await approveWalkDirection(id, { direction: 'east', runId: approvedRun });
    await expect(rerunWalkPostprocess(id, { runId: approvedRun }))
      .rejects.toMatchObject({ code: 'RUN_APPROVED' });
  });

  it('reprocesses the on-disk clip at a new frame count + fps (no regeneration)', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await setWalkTarget(id, { frameCount: 8, fps: 12 });
    const { runId } = await startWalkGeneration(id, { direction: 'east', frameCount: 8, fps: 12 });
    await writeFile(join(TEST_ROOT, 'sprites', id, 'runs', runId, 'generated', 'source-video.mp4'), 'landed');
    runWalkPostprocess.mockClear();
    // Retargeting the SET is what unlocks a reprocess at a new geometry — the
    // reprocess is how a drifted direction is brought back into line.
    await setWalkTarget(id, { frameCount: 16, fps: 6 });
    const run = await rerunWalkPostprocess(id, { runId, frameCount: 16, fps: 6 });
    // The override reaches the deterministic packer — same clip, new count/fps.
    expect(runWalkPostprocess).toHaveBeenCalledOnce();
    expect(runWalkPostprocess.mock.calls[0][0]).toMatchObject({ frameCount: 16, fps: 6 });
    // …and is stamped back onto the run record so the card reflects the choice.
    expect(run).toMatchObject({ frameCount: 16, fps: 6 });
  });
});
