/**
 * A review revision whose clip dispatch is diverted into a plate repair
 * (#20709): the real production service, auto-review service, revision service
 * and completion listeners over an in-memory project store. Only the queue, the
 * generation lanes, the plate reviewer and the draft encoder are doubles.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../../lib/mockPathsDataRoot.js';

vi.mock('../../../lib/paths.js', async (load) => makePathsProxy(await load(), { dataRoot: () => lazyTempDataRoot('portos-plate-repair-') }));

const h = vi.hoisted(() => ({ store: new Map(), jobs: [], tail: Promise.resolve(), afterWrite: null, listFault: null }));
const clone = (v) => JSON.parse(JSON.stringify(v));

vi.mock('../projects/projects.js', () => {
  const mutateProjectRecord = (id, transform) => {
    const write = h.tail.then(async () => {
      const out = transform(clone(h.store.get(id)));
      h.store.set(id, clone(out.project));
      await h.afterWrite?.(out.project);
      return out;
    });
    h.tail = write.catch(() => {});
    return write;
  };
  return {
    getProject: async (id) => (h.store.has(id) ? clone(h.store.get(id)) : null),
    mutateProjectRecord,
    appendSceneTakes: async (id, sceneId, inputs) => {
      const { appendSceneTakes } = await import('../takes.js');
      return mutateProjectRecord(id, (current) => appendSceneTakes(current, sceneId, inputs));
    },
  };
});
vi.mock('../../mediaJobQueue/index.js', async () => ({
  mediaJobEvents: new (await import('node:events')).EventEmitter(),
  listJobs: ({ kind } = {}) => {
    // One unreadable queue read: a transient fault inside a step (#23970).
    const fault = h.listFault;
    h.listFault = null;
    if (fault) throw fault;
    return h.jobs.filter((job) => !kind || job.kind === kind);
  },
  cancelJob: async () => {},
  canCheckAgain: () => false,
}));
// The encoder's contract: a draft row appears on the project; nothing encodes here.
vi.mock('../render/excerptRender.js', () => ({
  cancelExcerptRender: () => {},
  startExcerptRender: async (projectId, { startSec, endSec }) => {
    const { mutateProjectRecord } = await import('../projects/projects.js');
    await mutateProjectRecord(projectId, (current) => ({ project: { ...current, excerpts: [{ id: 'draft-1', status: 'rendering', startSec, endSec, notes: [] }] } }));
    return { excerptId: 'draft-1', jobId: 'draft-job' };
  },
}));
// A run with no pilot wave hands a filled board straight to the draft review.
vi.mock('./productionRun.js', async (load) => {
  const actual = await load();
  return { ...actual, startProductionOnProject: (...args) => {
    const out = actual.startProductionOnProject(...args);
    const run = { ...out.run, pilot: null };
    return { run, project: { ...out.project, productionRuns: [run] } };
  } };
});
vi.mock('../productionReview.js', async (load) => ({
  ...(await load()),
  assertProductionApproval: () => undefined,
  productionReadiness: () => ({ art: { approved: true }, storyboard: { approved: true }, proof: { approved: true }, basis: { proof: 'test-proof' }, readyForProduction: true }),
}));

const { musicVideoEvents } = await import('../events.js');
const { mediaJobEvents } = await import('../../mediaJobQueue/index.js');
const { registerAutoReviewCompletionListeners } = await import('./autoReviewCompletionListeners.js');
const production = await import('./productionService.js');
const autoReview = await import('./autoReviewService.js');
const { recordAttemptReview } = await import('./autoReview.js');
const { mutateProjectRecord, appendSceneTakes } = await import('../projects/projects.js');
const { captureMusicVideoEvidence } = await import('../../../lib/musicVideo/musicVideoDependencies.js');
const { plateRequirements, plateReviewEvidence } = await import('../../../lib/musicVideo/musicVideoPlateEvidence.js');
const { chooseProductionRoute } = await import('./productionPool.js');

registerAutoReviewCompletionListeners();

const PROJECT = 'mv-example';
const dispatch = vi.fn();
const reviewPlate = vi.fn();
const failingPlates = new Set();
// A route choice that throws once, mid hand-out (#23970).
let routeFault = null;
// A plate whose review parks until released, so another event can arrive mid-dispatch.
let heldPlate = null;
const holdPlate = (assetId) => {
  let release;
  heldPlate = { assetId, held: new Promise((resolve) => { release = resolve; }), release: () => release() };
};

const current = () => clone(h.store.get(PROJECT));
const productionRun = () => current().productionRuns[0];
const reviewRun = () => current().autoReviews[0];
const kinds = () => dispatch.mock.calls.map(([args]) => `${args.stepKind}:${args.scene.sceneId}`);

const tick = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const settle = async () => {
  // Each service's continuations can start the other's, so drain both until quiet.
  for (let pass = 0; pass < 6; pass += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await production.__settleProductionForTests();
    await autoReview.__testing.settleBackground();
  }
};

/** A generation job landed: its take attaches, then the queue and board events fire, as the real hook does. */
async function landJob(job) {
  job.status = 'completed';
  const { projectId, sceneId } = job.params.musicVideo;
  await appendSceneTakes(projectId, sceneId, [{ kind: job.kind, assetId: job.kind === 'image' ? `${job.id}.png` : job.id, source: 'generated', jobId: job.id }]);
  mediaJobEvents.emit('completed', job);
  musicVideoEvents.emit(job.kind === 'image' ? 'scene-image' : 'scene-video', { projectId, sceneId });
}

const shot = (sceneId, index, extra = {}) => ({
  sceneId, label: sceneId, startSec: index * 4, endSec: index * 4 + 4, framePrompt: 'a lighthouse', prompt: 'waves roll',
  referenceImageId: `${sceneId}.png`, videoHistoryId: `clip-${sceneId}`,
  takes: [
    { takeId: `plate-${sceneId}`, kind: 'image', assetId: `${sceneId}.png`, status: 'candidate' },
    { takeId: `take-${sceneId}`, kind: 'video', assetId: `clip-${sceneId}`, status: 'candidate' },
  ],
  ...extra,
});
// An action contract puts a shot on the adjacent-plate strip.
const contract = { direction: { actionContract: { version: 1, purpose: 'A shot', actions: [{ startSec: 0, endSec: 2, subject: 'Person A', description: 'walks' }], reactions: [] } } };

/**
 * Start a production over shots that already hold media, so it hands the draft
 * straight to review, then fail that review at `flaggedAtSec` so the real
 * auto-review opens a revision and hands its sections back to production.
 */
async function reviseDraft(scenes, flaggedAtSec = [1]) {
  h.store.set(PROJECT, { id: PROJECT, name: 'Example Video', concept: { style: 'noir' }, audioAnalysis: { sections: [{ startSec: 0, endSec: scenes.length * 4, label: 'Verse' }], durationSec: scenes.length * 4 }, scenes });
  await production.startProduction(PROJECT, {
    pool: [{ kind: 'image', mode: 'local', model: 'flux2-dev' }, { kind: 'video', mode: 'local', model: 'ltx-example' }],
    limits: { maxGenerations: 20, maxReviewAttempts: 4 }, reviewer: {},
  });
  await settle();
  await mutateProjectRecord(PROJECT, (project) => {
    const excerpts = project.excerpts.map((excerpt) => ({ ...excerpt, status: 'complete', dependencies: captureMusicVideoEvidence(project),
      sections: project.scenes.map(({ sceneId, startSec, endSec }) => ({ sceneId, startSec, endSec, layer: 'footage' })) }));
    return recordAttemptReview({ ...project, excerpts }, project.autoReviews[0].id,
      { verdict: 'revise', findings: flaggedAtSec.map((atSec) => ({ atSec, check: 'composition', severity: 'blocking', note: 'The subject warps' })) });
  });
  musicVideoEvents.emit('excerpt-render', { projectId: PROJECT, excerptId: 'draft-1', status: 'complete' });
  await settle();
}

beforeEach(() => {
  h.store.clear();
  h.jobs.length = 0;
  h.afterWrite = null;
  heldPlate = null;
  failingPlates.clear();
  routeFault = null;
  h.listFault = null;
  vi.clearAllMocks();
  dispatch.mockImplementation(async ({ stepKind, tag }) => {
    const job = { id: `job-${h.jobs.length + 1}`, kind: stepKind === 'frame' ? 'image' : 'video', status: 'queued', queuedAt: new Date().toISOString(), params: { musicVideo: tag } };
    h.jobs.push(job);
    return { jobId: job.id };
  });
  reviewPlate.mockImplementation(async ({ scene, assetId, runId, beforeExecute }) => {
    await beforeExecute();
    if (heldPlate?.assetId === assetId) await heldPlate.held;
    const status = failingPlates.has(assetId) ? 'fail' : 'pass';
    return plateReviewEvidence(scene, assetId, runId, JSON.stringify({ checks: plateRequirements(scene).map(({ id }) => ({ id, status, note: 'Starting state' })) }));
  });
  production.__setProductionDepsForTests({
    dispatch, reviewPlate,
    chooseRoute: (...args) => {
      const fault = routeFault;
      routeFault = null;
      if (fault) throw fault;
      return chooseProductionRoute(...args);
    },
    reviewPlateStrip: async ({ strip, beforeExecute }) => {
      await beforeExecute();
      return { findings: strip.slice(1).map((scene) => ({ sceneId: scene.sceneId, verdict: 'pass', note: 'Matches' })), providerId: 'reviewer-example', model: 'vision-example' };
    },
    resolvePlateReviewer: async () => ({ provider: { id: 'reviewer-example', type: 'api' }, model: 'vision-example', costUsd: 0 }),
    assertReviewerEligible: async () => {},
    loadEnv: async () => ({
      settings: { imageGen: { local: { pythonPath: '/opt/example/python' } } },
      imageModels: [{ id: 'flux2-dev', runner: 'flux2' }],
      resolveVideoModel: async (id) => ({ model: { id } }),
      isVideoModeUsable: () => true,
    }),
  });
});

afterEach(async () => {
  heldPlate?.release();
  await settle();
});
afterAll(cleanupTempDataRoots);

describe('review revision diverted into a plate repair (#20709)', () => {
  it('animates the repaired plate once the repair lands inside the claim lease', async () => {
    failingPlates.add('mvs-a.png');
    await reviseDraft([shot('mvs-a', 0)]);
    expect(kinds()).toEqual(['frame:mvs-a']);

    await landJob(h.jobs[0]);
    await settle();

    expect(kinds()).toEqual(['frame:mvs-a', 'clip:mvs-a']);
    expect(dispatch.mock.calls[1][0]).toMatchObject({ scene: { referenceImageId: 'job-1.png' }, tag: { revisionId: reviewRun().attempts[0].revisionId } });
    expect(productionRun().status).toBe('running');
    expect(reviewRun().status).toBe('running');
  });

  it('animates after repairing a neighboring shot that is not part of the revision', async () => {
    failingPlates.add('mvs-b.png');
    await reviseDraft([shot('mvs-a', 0, contract), shot('mvs-b', 1, contract)]);
    expect(kinds()).toEqual(['frame:mvs-b']);

    await landJob(h.jobs[0]);
    await settle();

    expect(kinds()).toEqual(['frame:mvs-b', 'clip:mvs-a']);
    expect(productionRun().status).toBe('running');
  });

  it('halts with the reason when the repair job fails', async () => {
    failingPlates.add('mvs-a.png');
    await reviseDraft([shot('mvs-a', 0)]);

    h.jobs[0].status = 'failed';
    mediaJobEvents.emit('failed', h.jobs[0]);
    await settle();

    expect(productionRun()).toMatchObject({ status: 'blocked', stopReason: expect.stringMatching(/after one budgeted repair/) });
    expect(reviewRun().status).toBe('stopped');
    expect(kinds()).toEqual(['frame:mvs-a']);
  });

  it('keeps the run going when a repair lands while another section is still being checked', async () => {
    failingPlates.add('mvs-a.png');
    holdPlate('mvs-b.png');
    const started = reviseDraft([shot('mvs-a', 0, contract), shot('mvs-b', 1, contract)], [1, 5]);
    await vi.waitFor(() => expect(reviewPlate.mock.calls.some(([args]) => args.assetId === 'mvs-b.png')).toBe(true));
    await landJob(h.jobs[0]);
    // The repair reaches the review, which hands its section out again, while the first hand-out is parked.
    await tick();
    await autoReview.__testing.settleBackground();
    await tick();
    heldPlate.release();
    await started;
    await settle();

    expect(productionRun()).toMatchObject({ status: 'running', stopReason: null });
    expect(kinds().filter((kind) => kind.startsWith('frame'))).toEqual(['frame:mvs-a']);
    expect(kinds().filter((kind) => kind.startsWith('clip')).sort()).toEqual(['clip:mvs-a', 'clip:mvs-b']);
  });

  it('hands every unsubmitted section out again on a Resume right after a refusal', async () => {
    dispatch.mockRejectedValueOnce(new Error('The video model is unavailable'));
    await reviseDraft([shot('mvs-a', 0), shot('mvs-b', 1)], [1, 5]);
    expect(productionRun().status).toBe('blocked');

    await production.resumeProduction(PROJECT, productionRun().id);
    await settle();

    expect(kinds()).toEqual(['clip:mvs-a', 'clip:mvs-a', 'clip:mvs-b']);
  });

  // Uniquely catches a thrown hand-out leaving both runs running with their sections claimed:
  // nothing advances them again, so only a Resume could, and it would find nothing to hand out.
  it('stops both runs and releases every section when a hand-out throws, so a Resume hands them out again (#23970)', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    routeFault = new Error('route catalog unreadable');
    await reviseDraft([shot('mvs-a', 0), shot('mvs-b', 1)], [1, 5]);
    errors.mockRestore();

    expect(productionRun()).toMatchObject({ status: 'stopped', stopReason: 'A step failed: route catalog unreadable' });
    expect(reviewRun().status).toBe('stopped');
    expect(kinds()).toEqual([]);

    await production.resumeProduction(PROJECT, productionRun().id);
    await settle();

    expect(kinds()).toEqual(['clip:mvs-a', 'clip:mvs-b']);
    expect(productionRun().status).toBe('running');
  });

  // Uniquely catches a thrown advance after a failed repair skipping the review's wake-up.
  it('stops the run and still wakes its review when the advance after a failed repair throws (#23970)', async () => {
    failingPlates.add('mvs-a.png');
    await reviseDraft([shot('mvs-a', 0)]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const woken = vi.spyOn(autoReview, 'onAutoReviewPlateRepairEnded');

    h.listFault = new Error('queue unreadable');
    h.jobs[0].status = 'failed';
    mediaJobEvents.emit('failed', h.jobs[0]);
    await settle();
    errors.mockRestore();

    expect(productionRun()).toMatchObject({ status: 'stopped', stopReason: 'A step failed: queue unreadable' });
    expect(woken).toHaveBeenCalledExactlyOnceWith({ projectId: PROJECT, runId: reviewRun().id });
    expect(reviewRun().status).toBe('stopped');
  });

  it('dispatches a hand-out even when another take event arrives while it is being claimed', async () => {
    // Runs between the claim write and the pass returning, so the second event coalesces onto it.
    h.afterWrite = async (project) => {
      if (!project.revisions?.[0]?.sections[0].claimedAt) return;
      h.afterWrite = null;
      musicVideoEvents.emit('scene-video', { projectId: PROJECT, sceneId: 'mvs-a' });
      await tick();
    };
    await reviseDraft([shot('mvs-a', 0)]);

    expect(kinds()).toEqual(['clip:mvs-a']);
  });
});
