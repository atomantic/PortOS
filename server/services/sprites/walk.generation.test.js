import { on } from 'node:events';
import { spriteEvents } from './events.js';
import { describe, it as vitestIt, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { mkdir, writeFile, readFile } from 'fs/promises';
import { createHash } from 'crypto';
import { ownTestBodies } from '../../lib/mockPathsDataRoot.js';
import { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } from '../../lib/backupSnapshotBoundary.js';
import { lockAllAnchors, lockAllAnchorsReal, expectCarriesCorrection, normalizeManifestForComparison } from './spriteTestFixtures.js';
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

const { lockReference, loadManifest } = await import('./reference.js');

const { getWalkState, startWalkGeneration, rerunWalkPostprocess, setWalkTarget } = await import('./walk.js');

const { ANCHOR_DIRECTIONS } = await import('./prompts.js');

let seq = 0;

const newId = () => `walker-${++seq}`;

async function characterWithLockedAnchors(id, directions = ['east']) {
  await records.createRecord({ kind: 'character', name: 'Walker' }, id);
  await lockAllAnchors(TEST_ROOT, id, { lockReference, directions, records });
  return id;
}

// #6180 — characterWithLockedAnchors materializes every locked character from
// a single real-locked prototype (spriteTestFixtures.js's lockAllAnchors)
// instead of re-running the real lock pipeline per test. This is the
// acceptance gate for that refactor: it proves a materialized character is
// indistinguishable from one the real pipeline built, for both the full
// anchor set and a partial one — the partial case is the one where the
// reset-to-pending logic could silently drift from a real partial lock.
describe('lockAllAnchors fixture materialization (#6180)', () => {
  it('matches the real lock pipeline byte-for-byte (file names, PNG bytes, manifest, record state) after id normalization', async () => {
    const realId = newId();
    await records.createRecord({ kind: 'character', name: 'Walker' }, realId);
    await lockAllAnchorsReal(TEST_ROOT, realId, { lockReference, directions: ANCHOR_DIRECTIONS });
    const fastId = await characterWithLockedAnchors(newId(), ANCHOR_DIRECTIONS);

    const [realAssets, fastAssets] = await Promise.all([
      listSpriteAssets(realId, { subdir: 'reference', metadata: false }),
      listSpriteAssets(fastId, { subdir: 'reference', metadata: false }),
    ]);
    const idNormalizedNames = (id, assets) => assets.map((a) => a.path.split(id).join('<id>')).sort();
    expect(idNormalizedNames(fastId, fastAssets)).toEqual(idNormalizedNames(realId, realAssets));

    for (const asset of realAssets.filter((a) => a.path.endsWith('.png'))) {
      const fastRel = asset.path.split(realId).join(fastId);
      const [realBytes, fastBytes] = await Promise.all([
        readFile(join(TEST_ROOT, 'sprites', realId, asset.path)),
        readFile(join(TEST_ROOT, 'sprites', fastId, fastRel)),
      ]);
      expect(fastBytes.equals(realBytes)).toBe(true);
    }

    const [realManifest, fastManifest] = await Promise.all([loadManifest(realId), loadManifest(fastId)]);
    expect(normalizeManifestForComparison(fastManifest, fastId))
      .toEqual(normalizeManifestForComparison(realManifest, realId));

    const [realRecord, fastRecord] = await Promise.all([records.getRecord(realId), records.getRecord(fastId)]);
    expect(fastRecord.chromaKey).toBe(realRecord.chromaKey);
    expect(fastRecord.status).toBe(realRecord.status);
  });

  it('resets an anchor outside the requested set to the exact seeded-pending shape a fresh partial lock would leave', async () => {
    const realId = newId();
    await records.createRecord({ kind: 'character', name: 'Walker' }, realId);
    await lockAllAnchorsReal(TEST_ROOT, realId, { lockReference, directions: ['east'] });
    const fastId = await characterWithLockedAnchors(newId(), ['east']);

    const [realManifest, fastManifest] = await Promise.all([loadManifest(realId), loadManifest(fastId)]);
    expect(normalizeManifestForComparison(fastManifest, fastId))
      .toEqual(normalizeManifestForComparison(realManifest, realId));

    const west = fastManifest.anchors.find((a) => a.direction === 'west');
    expect(west.status).toBe('pending');
    expect(west.path).toBeUndefined();
    expect(west.sha256).toBeUndefined();
    expect(fastManifest.status).toBe('in-progress');

    const [realRecord, fastRecord] = await Promise.all([records.getRecord(realId), records.getRecord(fastId)]);
    expect(fastRecord.status).toBe(realRecord.status);
    expect(fastRecord.status).toBe('reference');
  });
});

describe('named-track isolation', () => {
  it('does not surface or reprocess a scanner run through the walk workflow', async () => {
    const id = await characterWithLockedAnchors(newId(), []);
    const runId = 'scanner-east-00000001';
    const runDir = join(TEST_ROOT, 'sprites', id, 'runs', runId);
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, 'animation-run.json'), JSON.stringify({
      id: runId,
      track: 'scanner',
      status: 'rendering',
      characterId: id,
      direction: 'east',
      createdAt: new Date().toISOString(),
    }));

    expect((await getWalkState(id)).runs).toEqual([]);
    await expect(rerunWalkPostprocess(id, { runId, frameCount: 8, fps: 12 }))
      .rejects.toMatchObject({ code: 'RUN_NOT_FOUND' });
  });
});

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

describe('startWalkGeneration', () => {
  it('409s when the direction anchor is not locked', async () => {
    const id = newId();
    await records.createRecord({ kind: 'character', name: 'Walker' }, id);
    await expect(startWalkGeneration(id, { direction: 'east' }))
      .rejects.toMatchObject({ code: 'ANCHOR_NOT_LOCKED' });
  });

  it('starts an observable grok-tui render off a locked anchor', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const result = await startWalkGeneration(id, { direction: 'east' });
    expect(result.runId).toMatch(/^walk-east-[0-9a-f]{8}$/);
    expect(result.duration).toBe(6); // GROK_VIDEO_DEFAULT_DURATION — grok's shortest deliverable clip
    // The shell session id is the run id, so the card can deep-link to /shell/<id>.
    expect(result.shellSession).toBe(result.runId);

    // grok runs as a TUI session (not a media job) so the user can watch it.
    expect(executeTuiRun).toHaveBeenCalledOnce();
    const call = executeTuiRun.mock.calls[0][0];
    expect(call.runId).toBe(result.runId);
    expect(call.provider).toMatchObject({ id: 'grok-tui', type: 'tui', command: '/usr/local/bin/grok' });
    expect(call.workspacePath).toBe(join(TEST_ROOT, 'sprites', id, 'runs', result.runId, 'generated'));
    // The task points grok at the chroma-backed input and the exact MP4 path.
    expect(call.prompt).toContain('walking east');
    expect(call.prompt).toContain('magenta (#FF00FF)');
    expect(call.prompt).toContain(join(TEST_ROOT, 'sprites', id, 'runs', result.runId, 'generated', 'input-anchor-chroma.png'));
    expect(call.prompt).toContain(join(TEST_ROOT, 'sprites', id, 'runs', result.runId, 'generated', 'source-video.mp4'));
    expect(call.idleMs).toBeGreaterThan(8000); // longer than the default one-shot idle

    // Chroma-backed input prepared from the anchor; run persisted as 'rendering'
    // with the shell session id.
    expect(prepareWalkAnchorChromaInput).toHaveBeenCalledOnce();
    const { runs } = await getWalkState(id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      id: result.runId, status: 'rendering', provider: 'grok-tui', shellSession: result.runId,
      direction: 'east', chromaKey: '#FF00FF',
    });
    expect(runs[0].animationInputPreparation).toBe('composited-over-solid-chroma-matte');
  });

  it('appends a trimmed correction note to the motion prompt and stamps it on the run (#3134)', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await startWalkGeneration(id, {
      direction: 'east', correctionPrompt: '  the legs barely lift  ',
    });
    expectCarriesCorrection(expect, executeTuiRun.mock.calls[0][0].prompt, 'the legs barely lift');
    // Persisted on the run so the provenance rebuild can reproduce it.
    const { runs } = await getWalkState(id);
    expect(runs.find((r) => r.id === runId).correctionPrompt).toBe('the legs barely lift');
  });

  it('leaves a blank correction note out of the prompt and the run record (#3134)', async () => {
    // The TUI task is `<motion prompt>\n\n<per-run input/output paths>`, so
    // compare the motion prompt only — the paths legitimately differ per run.
    const motionPrompt = () => executeTuiRun.mock.calls[0][0].prompt.split('\n\n')[0];
    const plain = await characterWithLockedAnchors(newId(), ['east']);
    await startWalkGeneration(plain, { direction: 'east' });
    const blindPrompt = motionPrompt();
    executeTuiRun.mockClear();

    const blank = await characterWithLockedAnchors(newId(), ['east']);
    const { runId: blankRun } = await startWalkGeneration(blank, { direction: 'east', correctionPrompt: '   ' });
    expect(motionPrompt()).toBe(blindPrompt);
    const { runs } = await getWalkState(blank);
    expect(runs.find((r) => r.id === blankRun)).not.toHaveProperty('correctionPrompt');
  });

  it('honors duration 10 (passed to the grok task)', async () => {
    const id = await characterWithLockedAnchors(newId(), []);
    const result = await startWalkGeneration(id, { direction: 'south', duration: 10 });
    expect(result.duration).toBe(10);
    expect(executeTuiRun.mock.calls[0][0].prompt).toContain('for 10 seconds');
  });

  // 2s is the length a user reaches for to "save render time"; grok renders 6s
  // for it regardless (#3022), so the prompt must ask for 6 — putting a number
  // in it that the tool silently ignores is what made the old picker a lie.
  // (The full fallback table is unit-tested in lib/grokVideoClip.test.js.)
  for (const duration of [2, 5]) {
    it(`asks grok for 6s when ${duration}s is requested, since ${duration}s is not deliverable`, async () => {
      const id = await characterWithLockedAnchors(newId(), ['east']);
      const result = await startWalkGeneration(id, { direction: 'east', duration });
      expect(result.duration).toBe(6);
      expect(executeTuiRun.mock.calls[0][0].prompt).toContain('for 6 seconds');
      expect(executeTuiRun.mock.calls[0][0].prompt).not.toContain(`for ${duration} seconds`);
    });
  }

  // Own completion through the persisted invalidation stream, not waitFor's
  // one-second polling budget. Subscribe before releasing the fake TUI so a
  // fast attachment cannot publish its terminal event before the test listens.
  async function generateAndWaitForTerminal(id, options, signal, render) {
    let release;
    const released = new Promise(resolve => { release = resolve; });
    executeTuiRun.mockImplementationOnce(async args => { await released; await render(args); });
    const result = await startWalkGeneration(id, options);
    const changes = on(spriteEvents, 'changed', { signal });
    release();
    try {
      for await (const [{ recordId }] of changes) {
        if (recordId !== id) continue;
        const { runs } = await getWalkState(id);
        const run = runs.find(entry => entry.id === result.runId);
        if (run && ['candidate', 'error'].includes(run.status)) return { ...result, run };
      }
      throw new Error('Walk completion event stream ended before a terminal run');
    } finally { await changes.return(); }
  }

  it('stores the chosen frame count + fps on the run and passes them to the packer', async ({ signal }) => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    // Frame count / fps are pinned at the SET level now (#2985) — a render must
    // agree with the target, so pin it first, then generate against it.
    await setWalkTarget(id, { frameCount: 14, fps: 8 });
    const { runId, run } = await generateAndWaitForTerminal(id, { direction: 'east', frameCount: 14, fps: 8 }, signal, async ({ workspacePath }) => {
      await writeFile(join(workspacePath, 'source-video.mp4'), 'grok-clip-bytes');
    });
    expect(run.status).toBe('candidate');
    const { runs } = await getWalkState(id);
    expect(runs[0]).toMatchObject({ id: runId, frameCount: 14, fps: 8 });
    expect(runWalkPostprocess.mock.calls[0][0]).toMatchObject({ frameCount: 14, fps: 8 });
  });

  it('packages the candidate once grok writes the clip (full render→attach)', async ({ signal }) => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    // Simulate grok saving the MP4 to the directed path, then finishing.
    const { runId, run } = await generateAndWaitForTerminal(id, { direction: 'east' }, signal, async ({ workspacePath }) => {
      await writeFile(join(workspacePath, 'source-video.mp4'), 'grok-clip-bytes');
    });
    expect(run.status).toBe('candidate');
    expect(runWalkPostprocess).toHaveBeenCalledOnce();
    const { runs } = await getWalkState(id);
    expect(runs[0]).toMatchObject({
      id: runId, status: 'candidate', postprocessManifest: `runs/${runId}/generated/manifest.json`,
    });
    expect(runs[0].sourceVideoSha256).toBe(sha256(Buffer.from('grok-clip-bytes')));
    // The stub clip isn't real media, so ffprobe finds no duration — the field
    // must be ABSENT rather than 0, so "we couldn't measure it" never renders as
    // "grok returned a zero-length clip" (#3022).
    expect(runs[0]).not.toHaveProperty('sourceVideoSeconds');
  });

  it('keeps a finished Grok clip in flight through a long backup cut, then attaches it', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const tui = Promise.withResolvers();
    executeTuiRun.mockReturnValueOnce(tui.promise);
    const { runId } = await startWalkGeneration(id, { direction: 'east' });
    const [{ workspacePath }] = executeTuiRun.mock.lastCall;
    await writeFile(join(workspacePath, 'source-video.mp4'), 'grok-clip-bytes');
    const release = await acquireBackupSnapshotCut();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      tui.resolve();
      await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBe(1));
      // Cross both the old admission timeout and the Grok render staleness window.
      await vi.advanceTimersByTimeAsync(32 * 60_000);
      const { runs } = await getWalkState(id);
      expect(runs.find(run => run.id === runId)).toMatchObject({ status: 'rendering' });
      expect(runWalkPostprocess).not.toHaveBeenCalled();
      expect(_backupSnapshotWaitersForTests().publications).toBe(1);
    } finally {
      vi.useRealTimers();
      release();
    }
    await vi.waitFor(async () => {
      const { runs } = await getWalkState(id);
      expect(runs.find(run => run.id === runId)).toMatchObject({ status: 'candidate' });
    });
    expect(runWalkPostprocess).toHaveBeenCalledOnce();
  });

  it('stamps the DELIVERED clip length, which need not match what was requested', async ({ signal }) => {
    // grok's image_to_video renders 6s for anything shorter than 6s, so the
    // requested length is not a promise — the probe is. Here the request is 10s
    // and the file measures 6s, the exact divergence the field exists to expose.
    probeVideoDuration.mockResolvedValueOnce(6.041667);
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { run } = await generateAndWaitForTerminal(id, { direction: 'east', duration: 10 }, signal, async ({ workspacePath }) => {
      await writeFile(join(workspacePath, 'source-video.mp4'), 'grok-clip-bytes');
    });
    expect(run.status).toBe('candidate');
    const { runs } = await getWalkState(id);
    expect(runs[0].duration).toBe(10);      // what we asked grok for
    expect(runs[0].sourceVideoSeconds).toBe(6.04); // what grok actually delivered
  });

  it('marks the run errored when grok finishes without a clip', async ({ signal }) => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { run } = await generateAndWaitForTerminal(id, { direction: 'east' }, signal, async () => {});
    expect(run.status).toBe('error');
    const { runs } = await getWalkState(id);
    expect(runs[0].postprocessError).toMatch(/without writing the walk video/);
    expect(runWalkPostprocess).not.toHaveBeenCalled();
  });

  it('refuses a second render while one is already in flight for the direction', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    // Default executeTuiRun mock never resolves → the first run stays 'rendering'.
    await startWalkGeneration(id, { direction: 'east' });
    await expect(startWalkGeneration(id, { direction: 'east' }))
      .rejects.toMatchObject({ code: 'WALK_RENDER_IN_PROGRESS' });
    expect(executeTuiRun).toHaveBeenCalledTimes(1); // the second never dispatched
  });

  it('treats a long-stale rendering run as errored and allows regenerating it', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    // A run left 'rendering' by a server that died mid-render, well past the cap.
    const staleId = 'walk-east-deadbeef';
    await mkdir(join(TEST_ROOT, 'sprites', id, 'runs', staleId, 'generated'), { recursive: true });
    await writeFile(join(TEST_ROOT, 'sprites', id, 'runs', staleId, 'animation-run.json'), JSON.stringify({
      schemaVersion: 1, id: staleId, status: 'rendering', characterId: id, direction: 'east',
      chromaKey: '#FF00FF', createdAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    }));
    const { runs } = await getWalkState(id);
    const stale = runs.find((r) => r.id === staleId);
    expect(stale.status).toBe('error');
    expect(stale.postprocessError).toMatch(/interrupted/);
    // The in-flight guard must NOT treat a stale run as live — regeneration works.
    const result = await startWalkGeneration(id, { direction: 'east' });
    expect(result.runId).toMatch(/^walk-east-[0-9a-f]{8}$/);
    expect(result.runId).not.toBe(staleId);
  });
});
