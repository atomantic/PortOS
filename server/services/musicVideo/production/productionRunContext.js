/** Shared dependencies, project mutations and background work tracking for Music Video production. */

import { ServerError } from '../../../lib/errorHandler.js';
import { mutateProjectRecord as mutateRecord } from '../projects/projects.js';
import { musicVideoEvents } from '../events.js';
import { isFreeProvider } from '../../../lib/modelPricing.js';
import { isAuthoringOneShotProvider, isToolFreeOneShotProvider } from '../../../lib/provider/providerVendors.js';
import { codeFirstProductionAssets } from '../../../lib/musicVideo/musicVideoMediumPlan.js';
import { isSelfDrawnLayer } from '../../../lib/musicVideo/musicVideoLayers.js';
import { pilotClass } from './productionPilot.js';
import { PRODUCTION_PROCESS_ID as PROCESS_ID, presentProductionRun } from '../processPins.js';
import { findProductionRun, haltProduction } from './productionRun.js';
import { chooseProductionRoute, loadPoolEnv } from './productionPool.js';

export const mutateProjectRecord = (id, transform) => mutateRecord(id, transform, { source: 'production-run' });

// Refusals that mean "this run cannot continue as configured" — never retried.
export const LIMIT_CODES = new Set(['PRODUCTION_SPEND_LIMIT', 'PRODUCTION_BUDGET_EXHAUSTED', 'PRODUCTION_REVIEW_LIMIT']);

// Every fire-and-forget continuation (a background advance, an event's
// follow-up, arming the queue listener), so a caller can wait for the
// service to go quiet instead of guessing with timer ticks (#10629).
const background = new Set();
export function track(promise) {
  background.add(promise);
  promise.finally(() => background.delete(promise)).catch(() => {});
  return promise;
}
export const short = (id) => String(id || '').slice(5, 13);
// Best effort: the revision may have closed meanwhile.
export const releaseSection = (projectId, revisionId, sceneId) => deps.releaseRevisionSection(projectId, revisionId, sceneId).catch(() => {});

// Test seam: the heavy collaborators (live settings/catalogs, the queue, the
// generation lanes) are swappable so orchestration is testable with injected
// queue events. Production code never calls the setter.
/** First enabled tool-free one-shot provider for production review when no reviewer was pinned. */
export async function findFallbackReviewer() {
  const { listSelectableProviders } = await import('../../provider/providers.js');
  const providers = await listSelectableProviders();
  const match = providers.find((p) => p?.enabled !== false && !p?.executionSourceProviderId && isToolFreeOneShotProvider(p));
  return match ? { providerId: match.id, model: match.defaultModel || null } : null;
}

/** Validate the same tool-free reviewer transport production will use. */
export async function assertReviewerEligible(input) {
  const { resolveProviderAndModel } = await import('../../promptRunner.js');
  const { provider, selectedModel } = await resolveProviderAndModel(input || {});
  if (!provider) throw new ServerError('No enabled AI provider is available for production review; select a tool-free reviewer provider', { status: 422, code: 'PRODUCTION_REVIEWER_UNAVAILABLE' });
  if (!isToolFreeOneShotProvider(provider)) {
    const label = provider.name || provider.id;
    const message = input?.providerId
      ? `Production reviewer "${label}" is not tool-free; select a tool-free reviewer provider and model`
      : `Active provider "${label}" is not tool-free and cannot be used as the default production reviewer; select a tool-free reviewer provider and model`;
    throw new ServerError(message, { status: 422, code: 'PRODUCTION_REVIEWER_UNAVAILABLE' });
  }
  if (input?.model && selectedModel !== input.model) throw new ServerError('The selected production reviewer is unavailable', { status: 409, code: 'PRODUCTION_REVIEWER_UNAVAILABLE' });
}

const defaults = {
  loadEnv: loadPoolEnv,
  resolvePlateReviewer: async (reviewer) => (await import('../plateReview.js')).resolvePlateReviewer(reviewer),
  reviewPlate: async (args) => (await import('../plateReview.js')).reviewPlate(args),
  reviewPlateStrip: async (args) => (await import('../plateReview.js')).reviewPlateStrip(args),
  chooseRoute: chooseProductionRoute,
  dispatch: async (args) => (await import('./productionDispatch.js')).dispatchProductionStep(args),
  resolveClipFile: async (assetId) => (await import('../render/finalRenderFile.js')).resolveRenderVideoFile(assetId),
  queue: async () => import('../../mediaJobQueue/index.js'),
  planProject: async (...args) => (await import('../planner.js')).planProject(...args),
  startCastAndSets: async (...args) => (await import('../cast/castAndSetsService.js')).startCastAndSets(...args),
  autoReview: async () => import('./autoReviewService.js'),
  documents: async () => import('../composition/documentGeneration.js'),
  render: async () => import('../render/render.js'),
  resolveAuthoring: async (input) => {
    if (!input?.providerId || !input?.model) throw new ServerError('Select a code-authoring provider and model', { status: 422, code: 'PRODUCTION_AUTHORING_REQUIRED' });
    const { resolveProviderAndModel } = await import('../../promptRunner.js');
    const { provider, selectedModel } = await resolveProviderAndModel(input);
    if (!selectedModel || selectedModel !== input.model) throw new ServerError('The selected code-authoring provider/model is unavailable', { status: 409, code: 'PRODUCTION_AUTHORING_UNAVAILABLE' });
    if (!isAuthoringOneShotProvider(provider)) throw new ServerError('Choose an API, a tool-free headless CLI, or a read-only-sandboxed codex CLI for code authoring', { status: 422, code: 'PRODUCTION_AUTHORING_UNAVAILABLE' });
    return { providerId: provider.id, model: selectedModel, ...(input.effort ? { effort: input.effort } : {}), costUsd: isFreeProvider(provider) ? 0 : null };
  },
  assertReviewerEligible,
  releaseRevisionSection: async (...args) => (await import('../revisionService.js')).releaseRevisionSection(...args),
};
export let deps = { ...defaults };
export function __setProductionDepsForTests(overrides) { deps = { ...defaults, ...overrides }; }

/** Resolves once no background work is in flight, including work started while it ran. */
export async function __settleProductionForTests() {
  while (background.size) await Promise.allSettled([...background]);
}

export async function liveJobs() {
  const { listJobs } = await deps.queue();
  return [...listJobs({ kind: 'image' }), ...listJobs({ kind: 'video' })];
}

/** The run as reported to the director: `interrupted` when a restart unpinned it. */
export const present = (run, project) => {
  const counted = run.steps.filter((s) => s.status !== 'refused');
  const reserved = counted.filter((s) => s.status === 'reserved');
  const spent = counted.filter((s) => s.status !== 'reserved');
  const assets = project && codeFirstProductionAssets(project);
  return { ...presentProductionRun(run, project),
    accounting: {
      plannedGenerations: assets ? assets.steps.filter((s) => ['generate-image', 'generate-video'].includes(s.action)).length
        : (project?.scenes || []).reduce((n, scene) => n + (!isSelfDrawnLayer(scene.visualLayer) && !scene.referenceImageId && (!scene.videoHistoryId || pilotClass(scene, project) === 'still') ? 1 : 0) + (!scene.videoHistoryId && pilotClass(scene, project) !== 'still' && !isSelfDrawnLayer(scene.visualLayer) ? 1 : 0), 0),
      reservedUsd: reserved.reduce((n, s) => n + (s.costUsd || 0), 0),
      spentUsd: spent.reduce((n, s) => n + (s.costUsd || 0), 0),
      unpriced: counted.some((s) => s.costUsd == null),
      reviews: counted.filter((s) => s.kind === 'review').length,
    },
  };
};
export const response = (project, run) => {
  const shown = present(run, project);
  return { run: shown, project: { ...project, productionRuns: project.productionRuns.map((r) => r.id === run.id ? shown : r) } };
};

export function publish(projectId, project, run, action) {
  const shown = present(run, project);
  musicVideoEvents.emit('production', { projectId, runId: run.id, run: shown, action,
    project: { ...project, productionRuns: project.productionRuns.map((r) => r.id === run.id ? shown : r) } });
}

export async function halt(projectId, runId, { status, reason, error = null, code = null }) {
  const out = await mutateProjectRecord(projectId, (current) => {
    const run = findProductionRun(current, runId);
    return run.status === 'running' ? haltProduction(current, runId, { status, reason, error, code }) : { project: current, run };
  });
  const log = status === 'failed' ? console.error : status === 'completed' ? console.log : console.warn;
  log(`${status === 'completed' ? '✅' : status === 'failed' ? '❌' : '⏸️'} Music Video production ${short(runId)} ${status}${reason ? `: ${reason}` : ''}`);
  return out;
}

/** Cancel this run's queued (and optionally running) jobs. Evidence (records, takes, steps) is kept. */
export async function cancelOwnedJobs(runId, { includeRunning = false, jobIds = null } = {}) {
  const { cancelJob } = await deps.queue();
  const owned = (await liveJobs()).filter((job) => job.params?.musicVideo?.productionRunId === runId
    && (job.status === 'queued' || (includeRunning && job.status === 'running'))
    && (!jobIds || jobIds.includes(job.id)));
  for (const job of owned) {
    await cancelJob(job.id).catch((err) => console.error(`❌ Music Video production ${short(runId)} could not cancel job ${job.id.slice(0, 8)}: ${err.message}`));
  }
  if (owned.length) console.log(`🛑 Music Video production ${short(runId)} cancelled ${owned.length} job(s)`);
  return owned.map((j) => j.id);
}

export const runningHere = (run) => run?.status === 'running' && run.processId === PROCESS_ID;

/** The auto-review runs a production run owns: its draft review and its pilots' reviews. */
export const ownedReviewIds = (run) => new Set([run.reviewRunId, ...(run.pilot?.scenes || []).map((p) => p.reviewRunId)]);

// 404/409 = the review is gone or already closed; anything else leaves it running, so say so.
export function logReviewStopFailure(verb, projectId, reviewId, err) {
  if (err?.status === 404 || err?.status === 409) return;
  console.error(`❌ Music video production could not ${verb} auto-review ${reviewId} (project ${projectId}): ${err?.message || err}`);
}

/** Pause every review the run owns that is still running; a Resume resumes them with the run. */
export async function stopOwnedReviews(projectId, project, run) {
  const owned = ownedReviewIds(run);
  for (const review of (project.autoReviews || []).filter((r) => owned.has(r.id) && r.status === 'running')) {
    const { stopAutoReview } = await deps.autoReview();
    await stopAutoReview(projectId, review.id).catch((err) => logReviewStopFailure('stop', projectId, review.id, err));
  }
}
