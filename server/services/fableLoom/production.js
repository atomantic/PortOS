/**
 * FableLoom production batch service.
 *
 * Planning is deterministic and side-effect free. A batch run is explicitly
 * started by the user, then advances its dependency graph through the shared
 * media queue. The run registry is intentionally process-local: media jobs
 * remain the durable work records, while this small state machine provides the
 * episode-level grouping, dependency barriers, cancellation, and resume UX.
 */

import { fableLoomRunEvents } from './runEvents.js';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { IMAGE_GEN_MODE } from '../imageGen/modes.js';
import { VIDEO_GEN_MODE } from '../videoGen/modes.js';
import { cancelJob, checkRemoteRequestAgain, enqueueJob, mediaJobEvents } from '../mediaJobQueue/index.js';
import { nowIso } from '../../lib/primitives/nowIso.js';
import {
  collectableClipJobId,
  effectiveParameters,
  finishedRendersSaved,
  liveProductionJobs,
  normalizedRenderOptions,
  enrichConditioning,
} from './productionConditioning.js';
import { prepareJob } from './productionJobBuilders.js';
import { planEpisodeProduction } from './productionPreflight.js';

export { planEpisodeProduction, reviewEpisodeContinuity } from './productionPreflight.js';

const BATCH_RUN_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const MAX_CONCURRENT_RUNS = 20;
const _batchRuns = new Map();
const _runRuntime = new Map();
const _jobToAsset = new Map();

const TERMINAL_JOB_EVENTS = Object.freeze(['completed', 'failed', 'canceled']);
const ACTIVE_ASSET_STATUSES = new Set(['preparing', 'queued', 'running']);

const errorMessage = (error) => error?.message || String(error);
const isTerminalRun = (run) => ['completed', 'canceled', 'failed'].includes(run?.status);

function updateSummary(run) {
  const summary = {
    total: run.assets.length,
    pending: 0,
    preparing: 0,
    queued: 0,
    running: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
    blocked: 0,
    canceled: 0,
  };
  for (const asset of run.assets) {
    if (summary[asset.status] !== undefined) summary[asset.status] += 1;
  }
  run.summary = summary;
}

function touchRun(run) {
  run.updatedAt = nowIso();
  updateSummary(run);
  run.revision = (run.revision || 0) + 1;
  fableLoomRunEvents.emit('production', structuredClone(run));
}

function cleanStaleRuns() {
  const cutoff = Date.now() - BATCH_RUN_MAX_AGE_MS;
  for (const [runId, run] of _batchRuns.entries()) {
    if (!isTerminalRun(run)) continue;
    const updatedAt = Date.parse(run.updatedAt || run.createdAt || '');
    if (Number.isFinite(updatedAt) && updatedAt < cutoff) {
      _batchRuns.delete(runId);
      _runRuntime.delete(runId);
      for (const [jobId, mapping] of _jobToAsset.entries()) {
        if (mapping.runId === runId) _jobToAsset.delete(jobId);
      }
    }
  }
}

function selectAssets(plan, { assetTypes = null, nodeIds = null } = {}) {
  const typeFilter = Array.isArray(assetTypes) && assetTypes.length > 0 ? new Set(assetTypes) : null;
  const nodeFilter = Array.isArray(nodeIds) && nodeIds.length > 0 ? new Set(nodeIds) : null;
  const byId = new Map(plan.plannedAssets.map((asset) => [asset.id, asset]));
  const selected = new Set(plan.plannedAssets
    .filter((asset) => (!typeFilter || typeFilter.has(asset.type))
      && (!nodeFilter || nodeFilter.has(asset.nodeId)))
    .map((asset) => asset.id));

  // A filtered batch must carry the full dependency closure. Selecting only
  // video stills must not enqueue a clip before its scene still exists.
  const visit = (assetId) => {
    const asset = byId.get(assetId);
    if (!asset || selected.has(assetId)) return;
    selected.add(assetId);
    for (const dependencyId of asset.dependencies || []) visit(dependencyId);
  };
  for (const assetId of [...selected]) {
    for (const dependencyId of byId.get(assetId)?.dependencies || []) visit(dependencyId);
  }
  return plan.plannedAssets.filter((asset) => selected.has(asset.id));
}

function assetState(asset) {
  const alreadyRendered = asset.status === 'already_rendered';
  const skipped = asset.status === 'skipped' || asset.awaitsApproval;
  return {
    id: asset.id,
    nodeId: asset.nodeId,
    nodeTitle: asset.nodeTitle,
    type: asset.type,
    role: asset.role || null,
    transitionId: asset.transitionId || null,
    characterId: asset.characterId || null,
    intent: asset.intent || null,
    depth: asset.depth,
    stageIndex: asset.stageIndex,
    prompt: asset.prompt || '',
    promptAdditions: asset.promptAdditions || [],
    temporalSourceNodeId: asset.temporalSourceNodeId || null,
    dependencies: Array.isArray(asset.dependencies) ? [...asset.dependencies] : [],
    existingAssetId: asset.existingAssetId || null,
    readiness: asset.readiness || { ready: false, reasons: [] },
    skipReason: asset.skipReason || (asset.awaitsApproval ? asset.readiness.reasons[0] : null),
    formatMismatch: asset.formatMismatch || null,
    status: alreadyRendered ? 'completed' : skipped ? 'skipped' : 'pending',
    jobId: null,
    provider: null,
    modelId: null,
    modelRevision: null,
    result: alreadyRendered && asset.existingAssetId
      ? { filename: basename(asset.existingAssetId), existing: true }
      : null,
    visualConditioning: null,
    effectiveParameters: null,
    error: null,
  };
}

/** Request cancellation, retaining ownership of jobs that can still finish. */
async function cancelActiveBatchJobs(run, { error = 'Canceled by the user.' } = {}) {
  const active = run.assets.filter((asset) => asset.jobId && ['queued', 'running'].includes(asset.status));
  const results = await Promise.allSettled(active.map((asset) => cancelJob(asset.jobId)));
  results.forEach((result, index) => {
    const asset = active[index];
    if (result.status === 'rejected') {
      console.error(`❌ FableLoom could not cancel media job ${asset.jobId}: ${errorMessage(result.reason)}`);
    } else if (result.value.status === 'canceled') {
      _jobToAsset.delete(asset.jobId);
      asset.status = 'canceled';
      asset.error = error;
    } else if (result.value.code === 'NOT_FOUND') {
      _jobToAsset.delete(asset.jobId);
      asset.status = 'failed';
      asset.error = result.value.error;
    }
  });
}

async function failRun(run, error) {
  if (isTerminalRun(run)) return;
  run.status = 'failed';
  run.error = errorMessage(error);
  for (const asset of run.assets) {
    if (asset.status === 'pending' || asset.status === 'preparing') {
      asset.status = 'blocked';
      asset.error = 'Batch stopped before this dependency stage could run.';
    }
  }
  await cancelActiveBatchJobs(run, { error: 'Canceled after another asset in the batch failed.' });
  touchRun(run);
}

function scheduleRun(runId, operation) {
  const runtime = _runRuntime.get(runId);
  if (!runtime) return Promise.resolve(null);
  const next = runtime.tail.then(operation);
  const handled = next.catch(async (error) => {
    const run = _batchRuns.get(runId);
    console.error(`❌ FableLoom production batch ${runId.slice(0, 16)} failed: ${errorMessage(error)}`);
    if (run) await failRun(run, error);
    return null;
  });
  runtime.tail = handled;
  return handled;
}

// Asked only while nothing is rendering and every earlier stage is over, so a
// dependency without a result will never get one.
const unfinishedDependency = (run, asset) => asset.dependencies.find((dependencyId) => (
  !['completed', 'skipped'].includes(run.assets.find(({ id }) => id === dependencyId)?.status)
));

async function advanceRun(runId) {
  const run = _batchRuns.get(runId);
  if (!run || run.status !== 'in_progress' || run.cancelRequested) return run;
  if (run.assets.some((asset) => ACTIVE_ASSET_STATUSES.has(asset.status))) return run;

  const pending = run.assets.filter((asset) => asset.status === 'pending');
  if (!pending.length) {
    run.status = run.assets.some((asset) => ['failed', 'blocked', 'canceled'].includes(asset.status))
      ? 'failed'
      : 'completed';
    run.error = run.status === 'failed' ? (run.error || 'One or more production assets failed.') : null;
    touchRun(run);
    return run;
  }

  const nextStage = Math.min(...pending.map((asset) => asset.stageIndex ?? 0));
  const stageAssets = pending.filter((asset) => (asset.stageIndex ?? 0) === nextStage);
  const blocked = stageAssets.filter((asset) => unfinishedDependency(run, asset));
  if (blocked.length) {
    for (const asset of blocked) {
      asset.status = 'blocked';
      asset.error = `Dependency ${unfinishedDependency(run, asset)} did not complete.`;
    }
    run.status = 'failed';
    run.error = 'A production dependency failed; resume after repairing the failed asset.';
    touchRun(run);
    return run;
  }

  for (const asset of stageAssets) asset.status = 'preparing';
  touchRun(run);
  // What the queue already makes is waited for, not made twice. Its event finds the asset, so the batch goes on from there.
  const liveJobs = liveProductionJobs(run);
  const taken = stageAssets.filter((asset) => liveJobs.has(asset.id));
  for (const asset of taken) {
    asset.jobId = liveJobs.get(asset.id);
    asset.status = 'queued';
    _jobToAsset.set(asset.jobId, { runId, assetId: asset.id });
  }
  const prepared = await Promise.all(stageAssets.filter((asset) => !taken.includes(asset)).map(async (asset) => ({
    asset,
    job: await prepareJob(run, asset),
  })));
  if (run.cancelRequested || run.status !== 'in_progress') return run;

  for (const { asset, job } of prepared) {
    if (!job) {
      asset.status = 'skipped';
      asset.skipReason = asset.skipReason || 'No queue-backed render is required for this asset.';
      continue;
    }
    if (run.cancelRequested || run.status !== 'in_progress') break;
    const paidJobId = job.kind === 'video' && collectableClipJobId(run, asset.id, job.params);
    if (paidJobId) {
      // The batch listens first: the check can end before the queue answers.
      _jobToAsset.set(paidJobId, { runId, assetId: asset.id });
      if (await checkRemoteRequestAgain(paidJobId)) {
        asset.jobId = paidJobId;
        asset.status = 'queued';
        continue;
      }
      _jobToAsset.delete(paidJobId);
    }
    const visualConditioning = enrichConditioning(job.params.visualConditioning, job, asset);
    if (visualConditioning) job.params.visualConditioning = visualConditioning;
    const enqueued = await enqueueJob({
      kind: job.kind,
      params: job.params,
      owner: `fableloom:${run.loomId}:${run.episodeId}:${asset.id}`,
    });
    asset.jobId = enqueued.jobId;
    asset.provider = job.provider || (job.kind === 'image' ? IMAGE_GEN_MODE.LOCAL : VIDEO_GEN_MODE.LOCAL);
    asset.modelId = job.modelId || null;
    asset.modelRevision = job.modelRevision || visualConditioning?.render?.modelRevision || null;
    asset.visualConditioning = visualConditioning;
    asset.effectiveParameters = effectiveParameters(job.params);
    asset.status = 'queued';
    _jobToAsset.set(enqueued.jobId, { runId, assetId: asset.id });
    // Bulk cancellation can withdraw the job during admission, before this
    // batch owns its queue event.
    if (enqueued.status === 'canceled') {
      await handleJobTerminal('canceled', { id: enqueued.jobId });
      return run;
    }
    // The queued teardown owns this job even if cancel arrived during enqueue.
    if (run.cancelRequested) break;
  }
  touchRun(run);
  // No queue event will come for a stage that queued nothing.
  return stageAssets.some((asset) => ACTIVE_ASSET_STATUSES.has(asset.status)) ? run : advanceRun(runId);
}

async function handleJobTerminal(event, job) {
  // Whoever reads the story or its plan after this event must find the render on its scene.
  if (event === 'completed') await finishedRendersSaved();
  const mapping = _jobToAsset.get(job?.id);
  if (!mapping) return;
  const run = _batchRuns.get(mapping.runId);
  const asset = run?.assets.find((candidate) => candidate.id === mapping.assetId);
  if (!run || !asset) {
    _jobToAsset.delete(job.id);
    return;
  }
  _jobToAsset.delete(job.id);
  if (event === 'completed') {
    asset.status = 'completed';
    asset.result = job.result || null;
    asset.error = null;
  } else if (event === 'canceled') {
    asset.status = 'canceled';
    asset.error = job.error || 'Media job canceled.';
  } else {
    asset.status = 'failed';
    asset.error = job.error || 'Media job failed.';
    run.error = run.error || asset.error;
  }
  touchRun(run);
  if (run.status === 'in_progress' && event === 'completed') await advanceRun(run.id);
  if (run.status === 'in_progress' && event === 'canceled') {
    run.cancelRequested = true;
    await stopCanceledBatch(run);
  }
  if (run.status === 'in_progress' && event === 'failed') {
    run.status = 'failed';
    for (const pendingAsset of run.assets) {
      if (pendingAsset.status === 'pending' || pendingAsset.status === 'preparing') {
        pendingAsset.status = 'blocked';
        pendingAsset.error = 'Batch stopped after a media job failed.';
      }
    }
    await cancelActiveBatchJobs(run, { error: 'Canceled after another asset in the batch failed.' });
    touchRun(run);
  }
}

for (const event of TERMINAL_JOB_EVENTS) {
  mediaJobEvents.on(event, (job) => {
    const mapping = _jobToAsset.get(job?.id);
    if (!mapping) return;
    void scheduleRun(mapping.runId, () => handleJobTerminal(event, job)).catch((error) => {
      console.error(`❌ FableLoom production media event failed: ${errorMessage(error)}`);
    });
  });
}

/** Two starts can plan the same renders before either has queued one, so a second batch for them is refused. */
function assertNoOtherRun(loomId, episodeId, wantedAssets) {
  const wanted = new Set(wantedAssets.map(({ id }) => id));
  const other = [..._batchRuns.values()].find((run) => run.status === 'in_progress'
    && run.loomId === loomId && run.episodeId === episodeId
    && run.assets.some(({ id, status }) => wanted.has(id) && (status === 'pending' || ACTIVE_ASSET_STATUSES.has(status))));
  if (other) {
    throw new ServerError('A batch is already making these images or clips. Wait for it, or cancel it first.', {
      status: 409,
      code: 'PRODUCTION_RUN_ACTIVE',
    });
  }
}

/** Start a user-triggered batch production run. */
export async function startEpisodeProductionBatch(loomId, episodeId, options = {}) {
  const { assetTypes = null, nodeIds = null } = options;
  cleanStaleRuns();
  const activeRuns = [..._batchRuns.values()].filter((run) => run.status === 'in_progress').length;
  if (activeRuns >= MAX_CONCURRENT_RUNS) {
    throw new ServerError('The maximum number of active production runs is already in progress.', {
      status: 409,
      code: 'PRODUCTION_RUN_LIMIT',
    });
  }

  const plan = await planEpisodeProduction(loomId, episodeId, normalizedRenderOptions(options));
  const render = plan.renderOptions;
  const targetAssets = selectAssets(plan, { assetTypes, nodeIds });
  const blockedAssets = targetAssets.filter((asset) => asset.status === 'blocked' && !asset.awaitsApproval);
  const planningIssues = [
    ...plan.planningIssues,
    ...(targetAssets.some(({ type, status }) => type === 'image' && status === 'ready') ? plan.imageIssues : []),
    ...(targetAssets.some(({ type }) => type.startsWith('video_')) ? plan.videoIssues : []),
  ];
  if (blockedAssets.length > 0 || planningIssues.length > 0) {
    throw new ServerError(
      `Production batch is not ready: ${planningIssues.join(' ') || 'resolve the reported asset blockers first.'}`,
      {
        status: 409,
        code: 'PRODUCTION_NOT_READY',
        context: {
          details: {
            blockedAssetCount: blockedAssets.length,
            planningIssueCount: planningIssues.length,
          },
        },
      },
    );
  }

  assertNoOtherRun(loomId, episodeId, targetAssets.filter(({ status }) => ['ready', 'queued'].includes(status)));

  const runId = `batch-${randomUUID()}`;
  const createdAt = nowIso();
  const run = {
    id: runId,
    loomId,
    episodeId,
    status: 'in_progress',
    createdAt,
    updatedAt: createdAt,
    cancelRequested: false,
    attempt: 1,
    error: null,
    render,
    plan: {
      totalNodes: plan.totalNodes,
      totalAssets: targetAssets.length,
      executionStages: plan.executionStages
        .map((stage) => ({
          ...stage,
          assetIds: stage.assetIds.filter((assetId) => targetAssets.some((asset) => asset.id === assetId)),
        }))
        .filter((stage) => stage.assetIds.length > 0),
    },
    assets: targetAssets.map(assetState),
    summary: null,
  };
  updateSummary(run);
  _batchRuns.set(runId, run);
  _runRuntime.set(runId, { tail: Promise.resolve() });
  touchRun(run);
  if (run.summary.pending === 0) {
    run.status = run.summary.failed || run.summary.blocked ? 'failed' : 'completed';
    touchRun(run);
  } else {
    void scheduleRun(runId, () => advanceRun(runId));
  }
  return run;
}

/** Reattach on entry/reconnect without starting provider work. */
export function getLatestEpisodeProductionBatch(loomId, episodeId) {
  cleanStaleRuns();
  return [..._batchRuns.values()].reverse().find(run => run.loomId === loomId && run.episodeId === episodeId) || null;
}

/** Get the status of an ongoing or completed batch run. */
export function getEpisodeProductionBatch(runId) {
  if (!runId || typeof runId !== 'string') return null;
  return _batchRuns.get(runId) || null;
}

async function stopCanceledBatch(run) {
  if (run.status !== 'in_progress') return run;
  await cancelActiveBatchJobs(run);
  for (const asset of run.assets) {
    if (asset.status === 'pending' || asset.status === 'preparing') {
      asset.status = 'canceled';
      asset.error = 'Canceled before start.';
    }
  }
  run.status = 'canceled';
  touchRun(run);
  return run;
}

/** Cancel an in-flight batch run and its queued/running media jobs. */
export async function cancelEpisodeProductionBatch(runId) {
  const run = _batchRuns.get(runId);
  if (!run) throw new ServerError('Batch run not found', { status: 404, code: 'NOT_FOUND' });
  if (run.status !== 'in_progress') return run;
  // Flag synchronously so an in-flight advanceRun stops enqueueing, then run the
  // teardown on the run's queue so it waits for that enqueue step to drain.
  run.cancelRequested = true;
  const teardown = () => stopCanceledBatch(run);
  const scheduled = await scheduleRun(runId, teardown);
  return scheduled || teardown();
}

/** Resume a failed or canceled run after the user repairs its blockers. */
export function resumeEpisodeProductionBatch(runId) {
  const run = _batchRuns.get(runId);
  if (!run) throw new ServerError('Batch run not found', { status: 404, code: 'NOT_FOUND' });
  if (!['failed', 'canceled'].includes(run.status)) return run;
  if (run.assets.some((asset) => ACTIVE_ASSET_STATUSES.has(asset.status))) {
    throw new ServerError('Wait for the previous media jobs to finish or cancel them in the Render Queue (Dev Tools → System Resources → Queues), then resume the batch.', {
      status: 409,
      code: 'PRODUCTION_JOBS_SETTLING',
    });
  }
  const unfinished = run.assets.filter(({ status }) => ['failed', 'blocked', 'canceled'].includes(status));
  assertNoOtherRun(run.loomId, run.episodeId, unfinished);
  for (const asset of unfinished) {
    asset.status = 'pending';
    asset.jobId = null;
    asset.error = null;
  }
  run.status = 'in_progress';
  run.attempt = (run.attempt || 1) + 1;
  run.cancelRequested = false;
  run.error = null;
  _runRuntime.set(runId, _runRuntime.get(runId) || { tail: Promise.resolve() });
  touchRun(run);
  void scheduleRun(runId, () => advanceRun(runId));
  return run;
}

/** Test-only helper to reset in-memory batch runs. */
export function _resetProductionBatchRuns() {
  _batchRuns.clear();
  _runRuntime.clear();
  _jobToAsset.clear();
}
