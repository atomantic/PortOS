import { describe, it as vitestIt, expect, vi, beforeEach, afterAll } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'fs';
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

const { lockReference } = await import('./reference.js');

const { getWalkState, approveWalkDirection, rerunWalkPostprocess, unlockWalkSet, reopenWalkDirection, setWalkTarget, importedWalkDirections } = await import('./walk.js');

const { SPRITE_DIRECTIONS } = await import('./prompts.js');

let seq = 0;

const newId = () => `walker-${++seq}`;

async function characterWithLockedAnchors(id, directions = ['east']) {
  await records.createRecord({ kind: 'character', name: 'Walker' }, id);
  await lockAllAnchors(TEST_ROOT, id, { lockReference, directions, records });
  return id;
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

/**
 * #2993 — the un-finalize gate keys on EVIDENCE (is a clip on disk?), not on the
 * set's imported-looking provenance. #2984 made the importer copy each run's
 * source-video.mp4, so an imported direction with its clip present is exactly as
 * re-derivable as a native one; only a direction with nothing behind it is the
 * dead end the original blanket refusal was written for.
 */
describe('imported walk sets — evidence-based re-derive', () => {
  it('unlocks an imported set whose direction still has its clip on disk', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: {} });

    const state = await unlockWalkSet(id);
    expect(state.walkSet).toBeNull();
    expect((await records.getRecord(id)).status).toBe('reference-complete');
    // The imported run must survive losing its index entry — it lives in a
    // directory the source pipeline named freely (`run-…`, not `walk-…`), so a
    // name-prefix scan would have made it vanish exactly when it is needed.
    const run = state.runs.find((r) => r.id === runIds.east);
    expect(run.direction).toBe('east');
    expect(run.sourceVideoPath).toBe(`grok/${runIds.east}/generated/source-video.mp4`);
    expect(run.sourceClipMissing).toBeUndefined();
  });

  it('still refuses an unacknowledged unlock of an imported set with no clip behind any direction', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await importedCharacter(id, { east: { clip: false } });
    // Regenerable (east's anchor is locked), so the refusal NAMES the way past it
    // — but a caller who did not ask for that still gets refused, under the same
    // code as any other un-re-derivable import (the override rides in the message,
    // per the FORK_SYNC_REQUIRED precedent).
    await expect(unlockWalkSet(id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_IMPORTED_WALK_SET',
      message: expect.stringContaining('acknowledgeNoClips'),
    });
    // …and it does NOT advise reopening "the directions that do have clips", of
    // which there are none.
    await expect(unlockWalkSet(id)).rejects.toMatchObject({
      message: expect.not.stringContaining('one at a time'),
    });
    expect((await getWalkState(id)).walkSet).not.toBeNull();
  });

  /**
   * #3043 — re-deriving is not the only way back. A walk render is conditioned on
   * the direction's LOCKED anchor, so a clipless imported set whose anchors are
   * all locked can still be rebuilt from scratch; before this, such a set (the
   * whole phase-1 import population) had no reachable way to revise anything —
   * not one direction, and not the set's cycle target, which `requireUnfinalized`
   * refuses while the set is frozen.
   */
  it('unlocks a clipless imported set when the caller acknowledges regeneration', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await importedCharacter(id, { east: { clip: false } });

    const state = await unlockWalkSet(id, { acknowledgeNoClips: true });
    expect(state.walkSet).toBeNull();
    expect((await records.getRecord(id)).status).toBe('reference-complete');
    // …and the retarget the whole exercise exists for now succeeds.
    const retargeted = await setWalkTarget(id, { frameCount: 12, fps: 12 });
    expect(retargeted.walkTarget).toMatchObject({ frameCount: 12, fps: 12, source: 'set' });
  });

  /**
   * The importer stamps the chroma key it used on the RECORD and copies a
   * manifest that carries none, so a renderability probe reading only
   * `manifest.chromaKey` reports every fully-locked import as un-regenerable —
   * which made both the acknowledged unlock and Generate itself dead for exactly
   * the population they exist for. The fallback mirrors reference.js's own
   * manifest → record resolution order.
   */
  it('resolves the chroma key off the record when the imported manifest carries none', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await importedCharacter(id, { east: { clip: false } });
    // Drop the manifest key the native lock flow would have frozen, leaving only
    // the record-level key the importer stamps.
    const manifestPath = join(TEST_ROOT, 'sprites', id, 'reference', `${id}-reference-set-v1.json`);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    delete manifest.chromaKey;
    await writeFile(manifestPath, JSON.stringify(manifest));
    await records.updateRecord(id, { chromaKey: '#FF00FF' });

    expect((await getWalkState(id)).walkSet.unlock).toMatchObject({ acknowledgeable: true });

    // …and with NEITHER key the refusal stands: that is the real "main was never
    // locked" state, where regeneration genuinely can't be promised.
    await records.updateRecord(id, { chromaKey: null });
    expect((await getWalkState(id)).walkSet.unlock).toMatchObject({ acknowledgeable: false });
  });

  /**
   * The same missing rung, in the OTHER path that keys a matte. `packageRun` read
   * `run.chromaKey || manifest.chromaKey` — both absent on an imported run — and
   * handed `undefined` to the un-key step, which surfaced as the parser's own
   * `Invalid hex color: undefined`: a complaint about an argument, naming neither
   * the field nor the record behind it. This is the reprocess a user reaches for
   * the moment their clips ARE on disk, so it has to resolve the record rung too.
   */
  it('reprocesses an imported run using the record-level chroma key', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: {} });
    const manifestPath = join(TEST_ROOT, 'sprites', id, 'reference', `${id}-reference-set-v1.json`);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    delete manifest.chromaKey;
    await writeFile(manifestPath, JSON.stringify(manifest));
    await records.updateRecord(id, { chromaKey: '#FF00FF' });
    // Reopen so the frozen set stops refusing the re-derive.
    await reopenWalkDirection(id, { direction: 'east' });

    const run = await rerunWalkPostprocess(id, { runId: runIds.east });
    expect(run.status).toBe('candidate');
    expect(run.postprocessError).toBeUndefined();
    expect(runWalkPostprocess.mock.calls.at(-1)[0]).toMatchObject({ chromaKey: '#FF00FF' });
  });

  it('names the record when NO rung carries a chroma key, instead of failing inside the color parser', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: {} });
    const manifestPath = join(TEST_ROOT, 'sprites', id, 'reference', `${id}-reference-set-v1.json`);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    delete manifest.chromaKey;
    await writeFile(manifestPath, JSON.stringify(manifest));
    await records.updateRecord(id, { chromaKey: null });
    await reopenWalkDirection(id, { direction: 'east' });

    await expect(rerunWalkPostprocess(id, { runId: runIds.east })).rejects.toMatchObject({
      message: expect.stringContaining('No chroma key'),
    });
    expect(runWalkPostprocess).not.toHaveBeenCalled();
  });

  /**
   * The stamped read and the unlock gate must agree. `getWalkState` resolves runs
   * only for entries whose status is `approved`, while `importedWalkDirections`
   * filters on provenance alone and so includes entries in any state — so a
   * source-anchored `pending` entry is absent from the clip map the read hands
   * over. Reading absent as "proven clipless" made the read report `blocked` for
   * a set the write path unlocks plainly and for free: the client would quote
   * eight needless renders, or (with any anchor unlocked) render no unlock
   * control at all — the dead end #3043 exists to remove, through another door.
   */
  it('agrees with the unlock gate when an imported entry is not approved', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await importedCharacter(id, { east: {}, north: { status: 'pending' } });

    // north is source-anchored (so `stale` includes it) and HAS its clip on disk,
    // but is not approved — so the read never resolved a run for it.
    expect((await getWalkState(id)).walkSet.unlock).toMatchObject({ blocked: false });
    // …and the gate, which probes disk, agrees: a plain unlock succeeds.
    await expect(unlockWalkSet(id)).resolves.toMatchObject({ walkSet: null });
  });

  // The acknowledgement is an override of the CLIP requirement only — it must
  // never become a way to strand a direction that cannot be rebuilt at all.
  it('refuses an acknowledged unlock when a stranded direction has no locked anchor', async () => {
    // Only east's anchor is locked, so north can be neither re-derived (no clip)
    // nor regenerated (no anchor to condition a render on).
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await importedCharacter(id, { east: { clip: false }, north: { clip: false } });

    await expect(unlockWalkSet(id, { acknowledgeNoClips: true })).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_IMPORTED_WALK_SET',
    });
    expect((await getWalkState(id)).walkSet).not.toBeNull();
  });

  // What the two clients render their Unlock affordance from (#3043) — stamped by
  // the same resolver the gate uses, so the button offered and the 409 it might
  // hit cannot be computed from two different readings of the set.
  it('stamps the unlock block on the walk state', async () => {
    const clipless = await characterWithLockedAnchors(newId(), ['east']);
    const cliplessRunIds = await importedCharacter(clipless, { east: { clip: false } });
    const cliplessState = await getWalkState(clipless);
    expect(cliplessState.walkSet.unlock).toEqual({
      blocked: true, stranded: ['east'], acknowledgeable: true,
    });
    expect(cliplessState.runs.find((run) => run.id === cliplessRunIds.east).reopen).toEqual({
      blocked: true, stranded: ['east'], acknowledgeable: true,
    });

    const withClip = await characterWithLockedAnchors(newId(), ['east']);
    await importedCharacter(withClip, { east: {} });
    expect((await getWalkState(withClip)).walkSet.unlock).toMatchObject({ blocked: false });
  });

  // Unlock drops EVERY approval, and a source-packaged direction with no clip can
  // be neither reprocessed nor re-approved (its frames were never imported) — so a
  // partial unlock would strand it permanently. The whole-set action refuses; the
  // per-direction one, which leaves the rest frozen, still works.
  it('refuses to unlock a mixed set, naming the direction that would be stranded', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await importedCharacter(id, { east: {}, north: { clip: false } });

    await expect(unlockWalkSet(id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_IMPORTED_WALK_SET',
      message: expect.stringContaining('north would be left with no source clip'),
    });
    // …and the frozen set is untouched by the refusal.
    expect((await getWalkState(id)).walkSet).not.toBeNull();
  });

  it('reopens a clipless imported direction only after acknowledging regeneration', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east', 'north']);
    const runIds = await importedCharacter(id, { east: {}, north: { clip: false } });

    await expect(reopenWalkDirection(id, { direction: 'north' }))
      .rejects.toMatchObject({
        code: 'LEGACY_IMPORTED_WALK_SET',
        message: expect.stringContaining('acknowledgeNoClips'),
      });

    // Reopen is a narrower scope than unlock: reopening east leaves north
    // frozen, then state supplies north's same per-direction recovery block.
    const state = await reopenWalkDirection(id, { direction: 'east' });
    expect(state.walkSet).toBeNull();
    expect(state.selection.directions.east).toBeUndefined();
    expect(state.selection.directions.north.status).toBe('approved');

    // The source-packaged entry for north survives the first reopen in the
    // editable selection, so its per-direction block is still stamped from the
    // same resolver after the frozen set has gone away.
    const afterReopen = await getWalkState(id);
    expect(afterReopen.runs.find((run) => run.id === runIds.north).reopen)
      .toEqual({ blocked: true, stranded: ['north'], acknowledgeable: true });

    const acknowledged = await reopenWalkDirection(id, {
      direction: 'north', acknowledgeNoClips: true,
    });
    expect(acknowledged.selection.directions.north).toBeUndefined();
  });

  it('refuses an acknowledged reopen when its stranded direction cannot render', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    await importedCharacter(id, { east: {}, north: { clip: false } });

    await expect(reopenWalkDirection(id, {
      direction: 'north', acknowledgeNoClips: true,
    })).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_IMPORTED_WALK_SET',
    });
    expect((await getWalkState(id)).selection.directions.north.status).toBe('approved');
  });

  // The acceptance case: an imported 8-frame direction brought up to 12 with no
  // new render call — and, because the run lives under `grok/`, without the
  // regenerated frames or the rewritten record landing in a phantom `runs/` twin.
  it('re-derives a grok/-layout imported run in place at the new set target', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: {} });
    await unlockWalkSet(id);
    await setWalkTarget(id, { frameCount: 12, fps: 12 });

    runWalkPostprocess.mockClear();
    const run = await rerunWalkPostprocess(id, { runId: runIds.east });

    expect(executeTuiRun).not.toHaveBeenCalled();
    expect(runWalkPostprocess).toHaveBeenCalledWith(expect.objectContaining({
      frameCount: 12,
      runRel: `grok/${runIds.east}`,
      videoAbs: join(TEST_ROOT, 'sprites', id, 'grok', runIds.east, 'generated', 'source-video.mp4'),
    }));
    expect(run.status).toBe('candidate');
    expect(run.frameCount).toBe(12);
    // The source anchor is replaced by the record-relative form on the way back
    // to disk, in the directory the run actually came from.
    expect(run.sourceVideoPath).toBe(`grok/${runIds.east}/generated/source-video.mp4`);
    const savedAbs = join(TEST_ROOT, 'sprites', id, 'grok', runIds.east, 'animation-run.json');
    expect(JSON.parse(await readFile(savedAbs, 'utf8'))).toMatchObject({ status: 'candidate', frameCount: 12 });
    expect(existsSync(join(TEST_ROOT, 'sprites', id, 'runs'))).toBe(false);
  });

  // Source trees drift: a manifest can name `runs/<id>/…` for a clip stored under
  // `grok/<id>/…`. Both spellings denote the same file, so the reader heals the
  // path and the re-derive finds it — the importer already tolerates the same drift.
  it('resolves a clip whose declared run layout differs from where it is stored', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: { base: 'grok', declaredBase: 'runs' } });

    const { runs } = await getWalkState(id);
    expect(runs[0].sourceVideoPath).toBe(`grok/${runIds.east}/generated/source-video.mp4`);
    expect(runs[0].sourceClipMissing).toBeUndefined();
    // Drift healing is one fact about imported trees, not one fact about clips:
    // the strip is declared under the other layout too, and must resolve rather
    // than badge "strip missing" over a PNG that is present and intact.
    expect(runs[0].stripPreview.stripPath).toBe(`grok/${runIds.east}/generated/east-strip.png`);
    expect(runs[0].stripMissing).toBeUndefined();
    await expect(reopenWalkDirection(id, { direction: 'east' })).resolves.toBeTruthy();
  });

  // Zero-I/O provenance: a run whose packaged manifest is still named against the
  // source repo was packaged there, so its frames were never imported. The client
  // gates Approve on this rather than offering a button that always 409s.
  it('flags a run whose packaging is still the source pipeline\'s, and clears it on re-derive', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: {} });
    expect((await getWalkState(id)).runs[0].importedPackaging).toBe(true);

    await unlockWalkSet(id);
    await rerunWalkPostprocess(id, { runId: runIds.east });
    expect((await getWalkState(id)).runs[0].importedPackaging).toBeUndefined();
  });

  // "Declares a clip" and "has a clip" must not read the same: the flag is what
  // lets the client offer reopen/reprocess only where they can actually work.
  // The linkage to the atlas: re-deriving a direction and re-approving it
  // rewrites its entry through PortOS's own approve path, which stores
  // record-relative paths — so the direction stops being "still packaged by the
  // source pipeline" and stops blocking the compile. That is what makes an
  // imported set reachable at all: the refusal clears direction by direction as
  // the user works through them, rather than only for a brand-new character.
  it('drops a re-derived direction out of the set\'s imported provenance', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: {} });
    await unlockWalkSet(id);
    await rerunWalkPostprocess(id, { runId: runIds.east });

    const state = await approveWalkDirection(id, { direction: 'east', runId: runIds.east });
    const entry = state.selection.directions.east;
    expect(entry.runPath).toBe(`grok/${runIds.east}`);
    expect(entry.runManifest).toBe(`grok/${runIds.east}/generated/manifest.json`);
    expect(importedWalkDirections({ directions: state.selection.directions })).toEqual([]);
  });

  // The complement of the test above: re-approving an imported direction WITHOUT
  // re-deriving it would launder the provenance (approve re-anchors the path it
  // stores), leaving a set the atlas refuses with an unexplained sha mismatch.
  // Approve refuses it up front instead, naming the reprocess as the remedy.
  it('refuses to approve a run whose packaged frames were never written here', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: {} });
    const manifestAbs = join(
      TEST_ROOT, 'sprites', id, 'grok', runIds.east, 'generated', 'east-manifest.json',
    );
    const manifest = JSON.parse(await readFile(manifestAbs, 'utf8'));
    // The source pipeline's manifest lists its frames; the importer never copied
    // the images themselves (it skips frames/ to minimize cross-machine copies).
    manifest.frames = Array.from({ length: manifest.frameCount }, (_, i) => ({
      path: `art-source/sprites/${id}/grok/${runIds.east}/generated/frames/f${i}.png`,
    }));
    await writeFile(manifestAbs, JSON.stringify(manifest));
    await unlockWalkSet(id);

    await expect(approveWalkDirection(id, { direction: 'east', runId: runIds.east }))
      .rejects.toMatchObject({ status: 409, code: 'RUN_FRAMES_MISSING' });
  });

  it('flags a run whose declared clip is not on disk without dropping the path', async () => {
    const id = await characterWithLockedAnchors(newId(), ['east']);
    const runIds = await importedCharacter(id, { east: { clip: false } });

    const { runs } = await getWalkState(id);
    expect(runs[0].sourceClipMissing).toBe(true);
    expect(runs[0].sourceVideoPath).toBe(`grok/${runIds.east}/generated/source-video.mp4`);
  });
});
