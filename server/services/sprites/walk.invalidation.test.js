import { TEST_ROOT, it, sha256 } from './walk.testFixtures.js';
import { describe, expect } from 'vitest';
import { join } from 'node:path';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { lockAllAnchors } from './spriteTestFixtures.js';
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
