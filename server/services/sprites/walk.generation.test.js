import { TEST_ROOT, executeTuiRun, it, prepareWalkAnchorChromaInput, probeVideoDuration, runWalkPostprocess, sha256 } from './walk.testFixtures.js';
import { on } from 'node:events';
import { spriteEvents } from './events.js';
import { describe, expect, vi } from 'vitest';
import { join } from 'node:path';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } from '../../lib/backupSnapshotBoundary.js';
import { lockAllAnchors, lockAllAnchorsReal, expectCarriesCorrection, normalizeManifestForComparison } from './spriteTestFixtures.js';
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
