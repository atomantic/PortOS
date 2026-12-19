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

const { lockReference, loadManifest } = await import('./reference.js');

const { getWalkState, approveWalkDirection, invalidateWalkDirectionForAnchorRevision, unlockDirectionalAnchor, unlockMainReference, unlockTurnaroundReference } = await import('./walk.js');

const { SPRITE_DIRECTIONS, ANCHOR_DIRECTIONS } = await import('./prompts.js');

const { deriveTrackFields } = await import('./animationTracks.js');

const {
  __resetAnimationTrackStore, animationTrackStorePath, animationTrackSeedPath,
} = await import('./animationTrackStore.js');

const { approveTrackRun, getTrackState } = await import('./animationTrackWorkflow.js');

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

describe('invalidateWalkDirectionForAnchorRevision', () => {
  it('invalidates the dependent walk before reopening the anchor for regeneration', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const { runId } = await makeCandidateRun(id, 'east');
    await approveWalkDirection(id, { direction: 'east', runId });

    const result = await unlockDirectionalAnchor(id, { direction: 'east' });
    const state = await getWalkState(id);
    expect(result.walkInvalidated).toBe(true);
    expect(result.manifest.anchors.find((anchor) => anchor.direction === 'east')).toMatchObject({
      status: 'pending',
    });
    expect(state.selection.directions.east).toBeUndefined();
    expect(state.runs.find((run) => run.id === runId)).toMatchObject({
      status: 'superseded-anchor',
      supersededReason: 'directional-anchor-revised',
    });
  });

  it('un-finalizes the set, drops only the stale approval, and preserves every rendered run', async () => {
    const id = await characterWithLockedAnchors(newId(), ANCHOR_DIRECTIONS);
    const runIds = {};
    for (const direction of SPRITE_DIRECTIONS) {
      const { runId } = await makeCandidateRun(id, direction);
      runIds[direction] = runId;
      await approveWalkDirection(id, { direction, runId });
    }

    const invalidated = await invalidateWalkDirectionForAnchorRevision(id, { direction: 'east' });
    const state = await getWalkState(id);
    expect(invalidated).toBe(true);
    expect(state.walkSet).toBeNull();
    expect(state.selection.status).toBe('in-progress');
    expect(state.selection.directions.east).toBeUndefined();
    expect(state.selection.directions.north.status).toBe('approved');
    expect(state.runs.find((run) => run.id === runIds.east)).toMatchObject({
      status: 'superseded-anchor',
      supersededReason: 'directional-anchor-revised',
    });
    await expect(approveWalkDirection(id, { direction: 'east', runId: runIds.east }))
      .rejects.toMatchObject({ code: 'RUN_NOT_CANDIDATE' });
    expect((await records.getRecord(id)).status).toBe('reference');
  });

  it('is a no-op when the direction has no approved walk', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await expect(invalidateWalkDirectionForAnchorRevision(id, { direction: 'east' })).resolves.toBe(false);
  });

  it('reopens the turnaround only after invalidating every dependent approval', async () => {
    const id = await characterWithLockedAnchors(newId(), ANCHOR_DIRECTIONS);
    const runIds = {};
    for (const direction of SPRITE_DIRECTIONS) {
      const { runId } = await makeCandidateRun(id, direction);
      runIds[direction] = runId;
      await approveWalkDirection(id, { direction, runId });
    }

    const result = await unlockTurnaroundReference(id);
    const state = await getWalkState(id);
    expect(result.walkInvalidatedDirections).toEqual(SPRITE_DIRECTIONS);
    expect(result.manifest).toMatchObject({
      status: 'needs-turnaround',
      turnaround: { locked: false, path: null },
      mainReference: { locked: false, path: null },
    });
    expect(result.manifest.anchors.every((anchor) => anchor.status === 'pending')).toBe(true);
    expect(state.walkSet).toBeNull();
    expect(state.selection.directions).toEqual({});
    for (const runId of Object.values(runIds)) {
      expect(state.runs.find((run) => run.id === runId)).toMatchObject({
        status: 'superseded-anchor',
        supersededReason: 'directional-anchor-revised',
      });
    }
    expect((await records.getRecord(id)).status).toBe('reference');
  });

  it('invalidates only south before reopening the main reference', async () => {
    const id = await characterWithLockedAnchors(newId(), ['south', 'east']);
    const south = await makeCandidateRun(id, 'south');
    const east = await makeCandidateRun(id, 'east');
    await approveWalkDirection(id, { direction: 'south', runId: south.runId });
    await approveWalkDirection(id, { direction: 'east', runId: east.runId });

    const result = await unlockMainReference(id);
    const state = await getWalkState(id);
    expect(result.walkInvalidated).toBe(true);
    expect(result.manifest.turnaround.locked).toBe(true);
    expect(result.manifest.mainReference).toMatchObject({ locked: false, path: null });
    expect(result.manifest.anchors.find((anchor) => anchor.direction === 'south')).toMatchObject({ status: 'pending' });
    expect(result.manifest.anchors.find((anchor) => anchor.direction === 'east')).toMatchObject({ status: 'locked' });
    expect(state.selection.directions.south).toBeUndefined();
    expect(state.selection.directions.east.status).toBe('approved');
  });

  describe('main-seeded track invalidation', () => {
    const IDLE_LOOP_TRACK = {
      id: 'idle-loop',
      label: 'Idle loop',
      directional: false,
      kinds: ['character'],
      minFrameCount: 4,
      maxFrameCount: 12,
      defaultFrameCount: 6,
      minFps: 4,
      maxFps: 12,
      defaultFps: 6,
      ...deriveTrackFields('idle-loop'),
      standaloneContract: false,
      promptTemplate: 'Subtle idle breathing loop',
    };

    async function withIdleLoopTrack(fn) {
      const storePath = animationTrackStorePath();
      const seed = JSON.parse(await readFile(animationTrackSeedPath(), 'utf8'));
      await mkdir(join(TEST_ROOT, 'sprites'), { recursive: true });
      await writeFile(storePath, JSON.stringify({
        schemaVersion: 1,
        tracks: [...seed.tracks, IDLE_LOOP_TRACK],
      }));
      __resetAnimationTrackStore();
      try {
        return await fn();
      } finally {
        await rm(storePath, { force: true });
        __resetAnimationTrackStore();
      }
    }

    async function approveIdleLoop(recordId) {
      const runId = `idle-loop-${(seq++).toString(16).padStart(8, '0')}`;
      const runRel = `runs/${runId}`;
      const runAbs = join(TEST_ROOT, 'sprites', recordId, runRel);
      const framesAbs = join(runAbs, 'frames');
      await mkdir(framesAbs, { recursive: true });
      const manifest = await loadManifest(recordId);
      const frames = [];
      for (let i = 0; i < 6; i++) {
        const frameRel = `${runRel}/frames/frame-${i}.png`;
        const bytes = Buffer.from(`idle-frame-${i}`);
        await writeFile(join(TEST_ROOT, 'sprites', recordId, frameRel), bytes);
        frames.push({ outputIndex: i, phase: `idle-loop-${i}`, path: frameRel, sha256: sha256(bytes) });
      }
      const postprocessRel = `${runRel}/manifest.json`;
      await writeFile(join(TEST_ROOT, 'sprites', recordId, postprocessRel), JSON.stringify({
        schemaVersion: 1,
        track: 'idle-loop',
        characterId: recordId,
        direction: 'south',
        frameCount: 6,
        frameRate: 6,
        anchorSha256: manifest.mainReference.sha256,
        frames,
      }));
      await writeFile(join(runAbs, 'animation-run.json'), JSON.stringify({
        schemaVersion: 1,
        track: 'idle-loop',
        id: runId,
        characterId: recordId,
        direction: 'south',
        status: 'candidate',
        frameCount: 6,
        fps: 6,
        anchorPath: manifest.mainReference.path,
        anchorSha256: manifest.mainReference.sha256,
        postprocessManifest: postprocessRel,
        createdAt: new Date().toISOString(),
      }));
      await approveTrackRun('idle-loop', recordId, { runId });
      return runId;
    }

    it('invalidates a finalized main-seeded idle-loop track on unlockMainReference', async () => {
      await withIdleLoopTrack(async () => {
        const id = await characterWithLockedAnchors(newId(), ['south', 'east']);
        const runId = await approveIdleLoop(id);
        expect((await getTrackState('idle-loop', id)).set?.status).toBe('final');

        const result = await unlockMainReference(id);
        const state = await getTrackState('idle-loop', id);
        expect(result.tracksInvalidated['idle-loop']).toBe(true);
        expect(state.set).toBeNull();
        expect(state.selection.directions.south).toBeUndefined();
        expect(state.runs.find((run) => run.id === runId)).toMatchObject({
          status: 'superseded-anchor',
          supersededReason: 'directional-anchor-revised',
        });
      });
    });

    it('invalidates a finalized main-seeded idle-loop track on unlockTurnaroundReference', async () => {
      await withIdleLoopTrack(async () => {
        const id = await characterWithLockedAnchors(newId(), ['south', 'east']);
        const runId = await approveIdleLoop(id);

        const result = await unlockTurnaroundReference(id);
        const state = await getTrackState('idle-loop', id);
        expect(result.tracksInvalidatedDirections['idle-loop']).toEqual(['south']);
        expect(state.set).toBeNull();
        expect(state.selection.directions.south).toBeUndefined();
        expect(state.runs.find((run) => run.id === runId)).toMatchObject({
          status: 'superseded-anchor',
          supersededReason: 'directional-anchor-revised',
        });
      });
    });

    it('does not invalidate a main-seeded track on a non-south unlockDirectionalAnchor', async () => {
      await withIdleLoopTrack(async () => {
        const id = await characterWithLockedAnchors(newId(), ['south', 'east']);
        const runId = await approveIdleLoop(id);

        const result = await unlockDirectionalAnchor(id, { direction: 'east' });
        const state = await getTrackState('idle-loop', id);
        expect(result.tracksInvalidated['idle-loop']).toBeUndefined();
        expect(state.set?.status).toBe('final');
        expect(state.selection.directions.south?.status).toBe('approved');
        expect(state.runs.find((run) => run.id === runId)?.status).toBe('candidate');
      });
    });
  });
});
