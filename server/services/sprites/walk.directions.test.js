import { describe, it as vitestIt, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { mkdir, writeFile, readFile, rm } from 'fs/promises';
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

const { lockReference } = await import('./reference.js');

const { getWalkState, startWalkGeneration, approveWalkDirection, rerunWalkPostprocess, unlockWalkSet, reopenWalkDirection, setWalkTarget } = await import('./walk.js');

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

// #2985: the cycle geometry is pinned per SET and enforced when each render is
// queued, instead of surfacing as an atlas-compile wall eight renders later.
describe('walk cycle target', () => {
  const readSelection = (id) => readFile(
    join(TEST_ROOT, 'sprites', id, 'walk', `${id}-walk-selection-v1.json`), 'utf8',
  ).then(JSON.parse);

  it('derives the target from the first packaged direction and reports drift', async () => {
    // The exact shape this issue exists for: one direction packed at 12 frames
    // and the rest at 8. It must LOAD, resolve a target, and name the drifted
    // directions — not throw, and not wait until compile to complain.
    const id = await characterWithLockedAnchors(newId(), SPRITE_DIRECTIONS);
    await makeCandidateRun(id, 'south', { frameCount: 12, fps: 10 });
    await makeCandidateRun(id, 'east');
    await makeCandidateRun(id, 'west');
    const { walkTarget } = await getWalkState(id);
    expect(walkTarget).toMatchObject({ frameCount: 12, fps: 10, source: 'derived' });
    expect(walkTarget.drift.map((d) => d.direction).sort()).toEqual(['east', 'west']);
    expect(walkTarget.drift[0]).toMatchObject({ frameCount: 8, fps: 12, frameCountDrifts: true });
  });

  it('resolves the target from the bound app\'s runtime contract and refuses to override it', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await records.updateRecord(id, {
      publishBinding: { appId: 'example-game', runtimeContract: { walkFrameCount: 16 } },
    });
    const { walkTarget } = await getWalkState(id);
    expect(walkTarget).toMatchObject({
      frameCount: 16, source: 'app', frameCountLocked: true, appId: 'example-game',
    });
    // Per-render override → refused; the app decides what its atlas may hold.
    await expect(startWalkGeneration(id, { direction: 'east', frameCount: 12, fps: 10 }))
      .rejects.toMatchObject({ code: 'WALK_TARGET_MISMATCH' });
    // …and so is retargeting the set behind the contract's back.
    await expect(setWalkTarget(id, { frameCount: 12, fps: 10 }))
      .rejects.toMatchObject({ code: 'WALK_TARGET_LOCKED' });
  });

  it('409s a generate whose geometry disagrees with the target, naming both values', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east', 'west']);
    await setWalkTarget(id, { frameCount: 12, fps: 10 });
    await expect(startWalkGeneration(id, { direction: 'east', frameCount: 8, fps: 10 }))
      .rejects.toMatchObject({
        code: 'WALK_TARGET_MISMATCH',
        status: 409,
        message: expect.stringContaining('targets 12 frames @ 10fps'),
      });
    await expect(startWalkGeneration(id, { direction: 'east', frameCount: 12, fps: 24 }))
      .rejects.toMatchObject({ code: 'WALK_TARGET_MISMATCH' });
    expect(executeTuiRun).not.toHaveBeenCalled();
    // A matching request goes through, and an omitted geometry adopts the target.
    const matching = await startWalkGeneration(id, { direction: 'east', frameCount: 12, fps: 10 });
    expect(matching.runId).toMatch(/^walk-east-/);
    await startWalkGeneration(id, { direction: 'west' });
    const { runs } = await getWalkState(id);
    expect(runs.every((r) => r.frameCount === 12 && r.fps === 10)).toBe(true);
  });

  it('409s a reprocess whose geometry disagrees with the target', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await startWalkGeneration(id, { direction: 'east' });
    await writeFile(join(TEST_ROOT, 'sprites', id, 'runs', runId, 'generated', 'source-video.mp4'), 'landed');
    runWalkPostprocess.mockClear();
    await expect(rerunWalkPostprocess(id, { runId, frameCount: 6, fps: 10 }))
      .rejects.toMatchObject({ code: 'WALK_TARGET_MISMATCH' });
    expect(runWalkPostprocess).not.toHaveBeenCalled();
    // Omitting the geometry adopts the target rather than 409ing.
    await rerunWalkPostprocess(id, { runId });
    expect(runWalkPostprocess.mock.calls[0][0]).toMatchObject({ frameCount: 12, fps: 10 });
  });

  it('persists an explicit target track-keyed, preserving an unknown sibling track', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await setWalkTarget(id, { frameCount: 12, fps: 10 });
    // Simulate a newer PortOS (or a peer) having written a track this build
    // knows nothing about — it must survive the next write untouched.
    const selection = await readSelection(id);
    selection.animationTargets.scanner = { frameCount: 4, fps: 6, source: 'set' };
    await writeFile(
      join(TEST_ROOT, 'sprites', id, 'walk', `${id}-walk-selection-v1.json`),
      JSON.stringify(selection),
    );
    const state = await setWalkTarget(id, { frameCount: 14, fps: 8 });
    expect(state.walkTarget).toMatchObject({ frameCount: 14, fps: 8, source: 'set' });
    expect(await readSelection(id)).toMatchObject({
      animationTargets: {
        walk: { frameCount: 14, fps: 8, source: 'set' },
        scanner: { frameCount: 4, fps: 6, source: 'set' },
      },
    });
  });

  it('lazily pins a derived target on the first write, stamped as derived', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east', 'west']);
    await makeCandidateRun(id, 'east');
    // Nothing written yet — a read never mutates the record, so an older peer
    // keeps seeing exactly what it wrote.
    expect((await getWalkState(id)).walkTarget).toMatchObject({ frameCount: 8, fps: 12, source: 'derived' });
    await expect(readSelection(id)).rejects.toThrow();
    // The first write path resolves it and records it, so it stops being implicit.
    await startWalkGeneration(id, { direction: 'west', frameCount: 8, fps: 12 });
    expect((await readSelection(id)).animationTargets.walk)
      .toEqual({ frameCount: 8, fps: 12, source: 'derived' });
    expect((await getWalkState(id)).walkTarget).toMatchObject({ source: 'derived' });
  });

  it('409s approving a direction that drifts from the target, so a ragged set can\'t finalize', async () => {
    // Retargeting mid-set is a sanctioned action, so the queue-time gate alone
    // leaves a hole: approve one direction at the old target, retarget, approve
    // the rest, and the ragged set only fails at atlas-compile time — exactly
    // the failure this issue moves earlier. Approval is where geometry is frozen
    // into the compiled set, so the target has to hold there too.
    const id = await characterWithLockedAnchors(newId(), SPRITE_DIRECTIONS);
    const { runId } = await makeCandidateRun(id, 'south', { frameCount: 12, fps: 10 });
    await approveWalkDirection(id, { direction: 'south', runId });
    const { runId: eastId } = await makeCandidateRun(id, 'east', { frameCount: 8, fps: 10 });
    await expect(approveWalkDirection(id, { direction: 'east', runId: eastId }))
      .rejects.toMatchObject({
        code: 'WALK_TARGET_MISMATCH',
        message: expect.stringContaining('targets 12 frames @ 10fps'),
      });
    // The drifted direction stays unapproved rather than half-recorded.
    const { selection } = await getWalkState(id);
    expect(selection.directions.east).toBeUndefined();
  });

  it('refuses to FINALIZE a set whose earlier approvals drifted from a retarget', async () => {
    // Retargeting mid-set is sanctioned, so the per-direction gate alone isn't
    // enough: a direction approved under the OLD target stays drifted while
    // every later approval matches the new one, and the 8th approval would
    // otherwise freeze a ragged set for atlas.js to reject.
    const id = await characterWithLockedAnchors(newId(), SPRITE_DIRECTIONS);
    const { runId: southId } = await makeCandidateRun(id, 'south', { frameCount: 12, fps: 10 });
    await approveWalkDirection(id, { direction: 'south', runId: southId });
    await setWalkTarget(id, { frameCount: 8, fps: 10 });
    const rest = SPRITE_DIRECTIONS.filter((d) => d !== 'south');
    for (const direction of rest.slice(0, -1)) {
      const { runId } = await makeCandidateRun(id, direction, { frameCount: 8, fps: 10 });
      await approveWalkDirection(id, { direction, runId });
    }
    const last = rest[rest.length - 1];
    const { runId: lastId } = await makeCandidateRun(id, last, { frameCount: 8, fps: 10 });
    await expect(approveWalkDirection(id, { direction: last, runId: lastId }))
      .rejects.toMatchObject({
        code: 'WALK_TARGET_MISMATCH',
        message: expect.stringContaining('south'),
      });
    // Nothing was frozen, and the drifted direction is still named.
    const { walkSet, walkTarget } = await getWalkState(id);
    expect(walkSet).toBeNull();
    expect(walkTarget.drift.map((d) => d.direction)).toContain('south');
  });

  it('does not derive the target from a direction whose packed strip is gone', async () => {
    // A stripMissing run keeps its stripPreview (only stripPath is dropped), so
    // without an explicit exclusion it could win the first-packaged slot and
    // derive the whole set's target from artwork that no longer exists.
    const id = await characterWithLockedAnchors(newId(), SPRITE_DIRECTIONS);
    const { runId } = await makeCandidateRun(id, 'south', { frameCount: 16, fps: 24 });
    await rm(join(TEST_ROOT, 'sprites', id, 'runs', runId, 'generated', `${id}-walk-south-strip.png`));
    await makeCandidateRun(id, 'east', { frameCount: 8, fps: 12 });
    const { runs, walkTarget } = await getWalkState(id);
    expect(runs.find((r) => r.direction === 'south').stripMissing).toBe(true);
    // 'east' — the live direction — sets the target, not the dead 'south'.
    expect(walkTarget).toMatchObject({ frameCount: 8, fps: 12, source: 'derived' });
    expect(walkTarget.drift).toEqual([]);
  });

  it('preserves the pinned target across unlock and reopen', async () => {
    // Both paths reseed the selection; dropping animationTargets there would
    // silently re-derive the target from whichever direction is re-approved
    // first, so this pins the preservation the reseeds depend on.
    const id = await characterWithLockedAnchors(newId(), SPRITE_DIRECTIONS);
    await setWalkTarget(id, { frameCount: 8, fps: 12 });
    for (const direction of SPRITE_DIRECTIONS) {
      const { runId } = await makeCandidateRun(id, direction);
      await approveWalkDirection(id, { direction, runId });
    }
    await unlockWalkSet(id);
    expect((await readSelection(id)).animationTargets.walk)
      .toEqual({ frameCount: 8, fps: 12, source: 'set' });
    // …and re-approving one direction then reopening it keeps the pin too.
    const { runId } = await makeCandidateRun(id, 'south');
    await approveWalkDirection(id, { direction: 'south', runId });
    await reopenWalkDirection(id, { direction: 'south' });
    expect((await readSelection(id)).animationTargets.walk)
      .toEqual({ frameCount: 8, fps: 12, source: 'set' });
  });

  it('409s a retarget on a finalized set', async () => {
    const id = await characterWithLockedAnchors(newId(), SPRITE_DIRECTIONS);
    for (const direction of SPRITE_DIRECTIONS) {
      const { runId } = await makeCandidateRun(id, direction);
      await approveWalkDirection(id, { direction, runId });
    }
    await expect(setWalkTarget(id, { frameCount: 14, fps: 8 }))
      .rejects.toMatchObject({ code: 'WALK_SET_FINAL' });
  });
});

describe('approveWalkDirection', () => {
  it('validates run existence, direction, and candidate status', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await expect(approveWalkDirection(id, { direction: 'east', runId: 'walk-east-deadbeef' }))
      .rejects.toMatchObject({ code: 'RUN_NOT_FOUND' });
    const { runId } = await makeCandidateRun(id, 'east');
    await expect(approveWalkDirection(id, { direction: 'west', runId }))
      .rejects.toMatchObject({ code: 'RUN_DIRECTION_MISMATCH' });
    const { runId: queuedId } = await startWalkGeneration(id, { direction: 'east' });
    await expect(approveWalkDirection(id, { direction: 'east', runId: queuedId }))
      .rejects.toMatchObject({ code: 'RUN_NOT_CANDIDATE' });
  });

  it('rejects a strip modified after packaging', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await makeCandidateRun(id, 'east');
    await writeFile(
      join(TEST_ROOT, 'sprites', id, 'runs', runId, 'generated', `${id}-walk-east-strip.png`),
      'tampered',
    );
    await expect(approveWalkDirection(id, { direction: 'east', runId }))
      .rejects.toMatchObject({ code: 'RUN_STRIP_INVALID' });
  });

  it('rejects a candidate rendered from a superseded anchor hash', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await makeCandidateRun(id, 'east', { anchorSha256: '0'.repeat(64) });
    await expect(approveWalkDirection(id, { direction: 'east', runId }))
      .rejects.toMatchObject({ code: 'RUN_ANCHOR_STALE' });
  });

  it('records the approval in the selection', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId, manifestRel } = await makeCandidateRun(id, 'east');
    const state = await approveWalkDirection(id, { direction: 'east', runId });
    expect(state.selection.kind).toBe('reviewed-directional-walk-selection');
    expect(state.selection.status).toBe('in-progress');
    expect(state.selection.directions.east).toMatchObject({
      status: 'approved', runId, runPath: `runs/${runId}`, runManifest: manifestRel,
    });
    expect(state.selection.directions.east.runManifestSha256).toBe(
      sha256(await readFile(join(TEST_ROOT, 'sprites', id, manifestRel))),
    );
    expect(state.walkSet).toBeNull();
  });

  // #2978: an imported run's postprocessManifest and the manifest's own
  // stripPath are both anchored at the source repo root. Resolved raw they
  // produce a doubled non-existent path, so approval 409'd RUN_MANIFEST_INVALID
  // on art that is present and intact.
  it('approves an imported run whose manifest paths are art-source/-anchored', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId, manifestRel } = await makeCandidateRun(id, 'east', { anchored: true });
    const state = await approveWalkDirection(id, { direction: 'east', runId });
    expect(state.selection.directions.east).toMatchObject({
      // The selection stores the RE-ANCHORED path — it's PortOS-owned state,
      // unlike the hash-pinned imported manifest it points at.
      status: 'approved', runId, runManifest: manifestRel,
    });
    // Pin WHICH file was hashed, not merely that something was: the whole bug is
    // that the anchored path resolved to a file that isn't there, so a shape-only
    // assertion would pass over a hash of the wrong (or a missing) manifest.
    expect(state.selection.directions.east.runManifestSha256).toBe(
      sha256(await readFile(join(TEST_ROOT, 'sprites', id, manifestRel))),
    );
  });

  it('finalizes the walk set on the 8th approval and freezes the record', async () => {
    const id = await characterWithLockedAnchors(newId(), ANCHOR_DIRECTIONS);
    let state;
    for (const direction of SPRITE_DIRECTIONS) {
      const { runId } = await makeCandidateRun(id, direction);
      state = await approveWalkDirection(id, { direction, runId });
    }
    expect(state.selection.status).toBe('complete');
    expect(state.walkSet).toMatchObject({
      kind: 'finalized-eight-direction-walk-set',
      status: 'final',
      characterId: id,
      directionOrder: SPRITE_DIRECTIONS,
      // A native walk set is NOT an import, so the client gets its Unlock button.
      imported: false,
    });
    expect(Object.keys(state.walkSet.directions)).toHaveLength(8);
    expect((await records.getRecord(id)).status).toBe('walk-complete');

    // The finalized set is immutable: no new generation, approval, or rerun.
    await expect(startWalkGeneration(id, { direction: 'east' }))
      .rejects.toMatchObject({ code: 'WALK_SET_FINAL' });
    const eastRun = state.walkSet.directions.east.runId;
    await expect(approveWalkDirection(id, { direction: 'east', runId: eastRun }))
      .rejects.toMatchObject({ code: 'WALK_SET_FINAL' });
    await expect(rerunWalkPostprocess(id, { runId: eastRun }))
      .rejects.toMatchObject({ code: 'WALK_SET_FINAL' });
  });
});

describe('unlockWalkSet', () => {
  async function finalizedCharacter() {
    const id = await characterWithLockedAnchors(newId(), ANCHOR_DIRECTIONS);
    for (const direction of SPRITE_DIRECTIONS) {
      const { runId } = await makeCandidateRun(id, direction);
      await approveWalkDirection(id, { direction, runId });
    }
    return id;
  }

  it('409s when there is no finalized walk set', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await expect(unlockWalkSet(id)).rejects.toMatchObject({ code: 'WALK_SET_NOT_FINAL' });
  });

  it('un-freezes the set, re-opens every direction, and reverts the record status', async () => {
    const id = await finalizedCharacter();
    expect((await records.getRecord(id)).status).toBe('walk-complete');

    const state = await unlockWalkSet(id);
    // The frozen set is gone and the selection is back to an editable, empty set.
    expect(state.walkSet).toBeNull();
    expect(state.selection.status).toBe('in-progress');
    expect(state.selection.directions).toEqual({});
    expect((await records.getRecord(id)).status).toBe('reference-complete');

    // Regeneration/approval is allowed again (no WALK_SET_FINAL), and the
    // already-rendered clips remain on disk to re-approve.
    const { runId } = await makeCandidateRun(id, 'east');
    const reapproved = await approveWalkDirection(id, { direction: 'east', runId });
    expect(reapproved.selection.directions.east.status).toBe('approved');
  });

  it('preserves the finalized set and status when the selection is unreadable', async () => {
    const id = await finalizedCharacter();
    const walkDir = join(TEST_ROOT, 'sprites', id, 'walk');
    const setPath = join(walkDir, `${id}-walk-set-v1.json`);
    const before = await readFile(setPath, 'utf8');
    await writeFile(join(walkDir, `${id}-walk-selection-v1.json`), '{broken');

    await expect(unlockWalkSet(id)).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });

    expect(await readFile(setPath, 'utf8')).toBe(before);
    expect((await records.getRecord(id)).status).toBe('walk-complete');
  });

  it('refuses to unlock a legacy source-pipeline import', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await mkdir(join(TEST_ROOT, 'sprites', id, 'walk'), { recursive: true });
    await writeFile(join(TEST_ROOT, 'sprites', id, 'walk', `${id}-walk-set-v1.json`), JSON.stringify({
      schemaVersion: 1,
      kind: 'finalized-eight-direction-walk-set',
      characterId: id,
      status: 'final',
      // The importer copies this source-repo-anchored, which marks it legacy.
      selectionPath: `art-source/sprites/${id}/walk/${id}-walk-selection-v1.json`,
      directions: {},
    }));
    // The client keys its Unlock affordance off this flag: a legacy import
    // must surface imported:true so the button is hidden rather than offered
    // and then 409'd.
    expect((await getWalkState(id)).walkSet.imported).toBe(true);
    await expect(unlockWalkSet(id)).rejects.toMatchObject({ code: 'LEGACY_IMPORTED_WALK_SET' });
  });
});

describe('reopenWalkDirection', () => {
  async function finalizedCharacter() {
    const id = await characterWithLockedAnchors(newId(), ANCHOR_DIRECTIONS);
    for (const direction of SPRITE_DIRECTIONS) {
      const { runId } = await makeCandidateRun(id, direction);
      await approveWalkDirection(id, { direction, runId });
    }
    return id;
  }

  it('reopens ONE approved direction, un-finalizes the set, and keeps the others', async () => {
    const id = await finalizedCharacter();
    expect((await records.getRecord(id)).status).toBe('walk-complete');

    const state = await reopenWalkDirection(id, { direction: 'east' });
    // The frozen set is gone (a set is final only when all 8 are approved)…
    expect(state.walkSet).toBeNull();
    expect((await records.getRecord(id)).status).toBe('reference-complete');
    // …east is editable again while every other direction stays approved.
    expect(state.selection.directions.east).toBeUndefined();
    expect(state.selection.directions.north.status).toBe('approved');
    expect(state.selection.status).toBe('in-progress');

    // Re-approving just east re-freezes the set with a single click.
    const { runId } = await makeCandidateRun(id, 'east');
    const reapproved = await approveWalkDirection(id, { direction: 'east', runId });
    expect(reapproved.walkSet).not.toBeNull();
    expect((await records.getRecord(id)).status).toBe('walk-complete');
  });

  it('409s a direction that is not approved', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await expect(reopenWalkDirection(id, { direction: 'east' }))
      .rejects.toMatchObject({ code: 'DIRECTION_NOT_APPROVED' });
  });

  it('refuses to reopen a legacy source-pipeline import', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await mkdir(join(TEST_ROOT, 'sprites', id, 'walk'), { recursive: true });
    await writeFile(join(TEST_ROOT, 'sprites', id, 'walk', `${id}-walk-set-v1.json`), JSON.stringify({
      schemaVersion: 1,
      kind: 'finalized-eight-direction-walk-set',
      characterId: id,
      status: 'final',
      selectionPath: `art-source/sprites/${id}/walk/${id}-walk-selection-v1.json`,
      directions: { east: { status: 'approved' } },
    }));
    await expect(reopenWalkDirection(id, { direction: 'east' }))
      .rejects.toMatchObject({ code: 'LEGACY_IMPORTED_WALK_SET' });
  });
});
