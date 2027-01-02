/**
 * Director reviews of Film and Music Video projects: queue the reviewing or acting agent, take its report, and apply accepted edits.
 *
 * Request review queues one Chief of Staff task on the provider, model and
 * effort the director picked (the global default model). A `review` run reads
 * the project and posts findings to `/report`; the director accepts a finding
 * (PortOS applies its edit), dismisses it, or approves an agent for a set of
 * findings, which queues an `action` run scoped to them. An `action` run
 * started directly works on the whole project. Both may file PortOS issues.
 * A session the director is already in can file findings without a run
 * (`/suggestions`).
 *
 * Every run is started by the director's click (AI Provider Usage Policy):
 * nothing here runs at boot. The boot listener only settles runs whose agent
 * finished or failed without reporting.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { PORTOS_APP_ID } from '../../lib/appIdentity.js';
import { PROVIDER_TYPES } from '../../lib/aiToolkit/constants.js';
import { isQueuedContinuation } from '../../lib/agent/agentOutcome.js';
import {
  addSessionReview, attachReviewTask, decidableFinding, markReviewRunning, recordReviewReport, requestReviewStop,
  reviewForTask, setFindingStatus, settleReview, startReviewOnList,
} from '../../lib/projectReview/projectReviewRecords.js';
import { isDirectEdit, reviewTarget } from './projectReviewTargets.js';
import { buildDirectorReviewPrompt } from './projectReviewPrompts.js';
import { projectReviewEvents } from './projectReviewEvents.js';

export const deps = {
  getProviderById: async (id) => (await import('../provider/providers.js')).getProviderById(id),
  getActiveProvider: async () => (await import('../provider/providers.js')).getActiveProvider(),
  addTask: async (...args) => (await import('../cos/cosTaskStore.js')).addTask(...args),
  getTaskById: async (...args) => (await import('../cos/cosTaskViews.js')).getTaskById(...args),
  deleteTask: async (...args) => (await import('../cos/cosTaskStore.js')).deleteTask(...args),
  killAgent: async (...args) => (await import('../agent/agentOrchestrator.js')).killAgent(...args),
};

const announce = (kind, targetId, reviewId) => projectReviewEvents.emit('changed', { kind, targetId, reviewId });

/** The project's runs, newest first, with its name. */
export async function listDirectorReviews(kind, targetId) {
  const { name, reviews } = await reviewTarget(kind).load(targetId);
  return { kind, targetId, name, reviews: Array.isArray(reviews) ? reviews : [] };
}

// The agent needs its harness (tools, shell, the PortOS API), so a bare API
// completion cannot run a review.
async function resolveAgentProvider({ providerId, model, effort }) {
  const provider = providerId ? await deps.getProviderById(providerId) : await deps.getActiveProvider();
  if (!provider) {
    throw new ServerError(providerId ? `Provider '${providerId}' is not configured` : 'No default provider is set. Pick one in the model chip.', { status: 400, code: 'NO_PROVIDER' });
  }
  if (provider.enabled === false) throw new ServerError(`Provider '${provider.name || provider.id}' is turned off`, { status: 409, code: 'PROVIDER_DISABLED' });
  if (provider.type === PROVIDER_TYPES.API) {
    throw new ServerError(`'${provider.name || provider.id}' is a direct API model with no tools, so it cannot open the project's media or call PortOS. Pick an agent such as Claude Code, Codex, Gemini or Grok.`, { status: 422, code: 'DIRECTOR_REVIEW_NEEDS_AGENT' });
  }
  return { providerId: provider.id, model: model || '', effort: effort || '' };
}

async function queueRun(kind, targetId, input, { sourceReviewId = null, findingIds = null } = {}) {
  const target = reviewTarget(kind);
  const pick = await resolveAgentProvider(input);
  const { name, reviews } = await target.load(targetId);
  const source = sourceReviewId ? (reviews || []).find((entry) => entry.id === sourceReviewId) : null;
  const scope = source ? source.scope : input.scope;
  if (scope && !target.code) throw new ServerError(`A ${target.label} keeps no code with its shots`, { status: 400, code: 'VALIDATION_ERROR' });
  // Refuses a scope without code before a run is started or an agent queued.
  const code = target.code ? await target.code(targetId, scope) : null;
  const { review } = await target.mutate(targetId, (list) => startReviewOnList(list, {
    mode: input.mode, ...pick, note: input.note || '', scope, sourceReviewId, findingIds,
  }));
  const findings = source ? source.findings.filter((finding) => findingIds.includes(finding.id)) : [];
  const prompt = buildDirectorReviewPrompt({ target, targetId, name, review, findings, code });
  const action = review.mode === 'action';
  const task = await deps.addTask({
    description: prompt,
    priority: 'MEDIUM',
    app: PORTOS_APP_ID,
    provider: pick.providerId,
    ...(pick.model ? { model: pick.model } : {}),
    ...(pick.effort ? { effort: pick.effort } : {}),
    // An action run may change PortOS code: isolate it in a worktree and
    // deliver it as a pull request. Its main deliverable is project edits, so
    // a clean worktree is a success too. A review edits nothing.
    useWorktree: action,
    openPR: action,
    noCodeOutput: !action,
    worktreeChangesExpected: false,
    metadata: { projectReview: { kind, targetId, reviewId: review.id, mode: review.mode } },
  }, 'user').catch((error) => ({ error: error.message }));
  if (!task?.id || task.duplicate) {
    const error = task?.error || (task?.duplicate ? 'An identical task is already queued' : 'The task could not be queued');
    await target.mutate(targetId, (list) => settleReview(list, review.id, { status: 'failed', error }));
    announce(kind, targetId, review.id);
    throw new ServerError(`Could not queue the review agent: ${error}`, { status: 503, code: 'DIRECTOR_REVIEW_QUEUE_FAILED' });
  }
  const { review: attached } = await target.mutate(targetId, (list) => attachReviewTask(list, review.id, { taskId: task.id, prompt }));
  console.log(`🎬 Director ${review.mode} ${review.id.slice(0, 12)} queued as task ${task.id} on ${pick.providerId} (${kind})`);
  announce(kind, targetId, review.id);
  return attached;
}

/** Start a review or action run on the whole project. */
export function startDirectorReview(kind, targetId, input) {
  return queueRun(kind, targetId, input);
}

/** Approve an agent for chosen findings: an action run scoped to them. */
export function applyFindingsWithAgent(kind, targetId, reviewId, input) {
  return queueRun(kind, targetId, { ...input, mode: 'action' }, { sourceReviewId: reviewId, findingIds: input.findingIds });
}

const prepared = async (target, targetId, report) => (report.findings && target.prepareFindings
  ? { ...report, findings: await target.prepareFindings(targetId, report.findings) } : report);

/** The agent's report. Refused once the run settled. */
export async function submitDirectorReviewReport(kind, targetId, reviewId, report) {
  const target = reviewTarget(kind);
  const checked = await prepared(target, targetId, report);
  const { review } = await target.mutate(targetId, (list) => recordReviewReport(list, reviewId, checked));
  console.log(`📝 Director ${review.mode} ${reviewId.slice(0, 12)} reported ${review.findings.length} finding(s), ${review.changes.length} change(s)`);
  announce(kind, targetId, reviewId);
  return review;
}

/**
 * Keep suggestions from a session the director is already in, as a finished review. Queues no agent, calls no model and
 * changes nothing else in the project.
 */
export async function fileSuggestions(kind, targetId, report) {
  const target = reviewTarget(kind);
  await target.load(targetId); // Refuses a deleted film, which `mutate` would still write to.
  const checked = await prepared(target, targetId, report);
  const { review } = await target.mutate(targetId, (list) => addSessionReview(list, checked));
  console.log(`📝 Session filed ${review.findings.length} suggestion(s) as ${review.id.slice(0, 12)} (${kind})`);
  announce(kind, targetId, review.id);
  return review;
}

/**
 * Accept (apply its edit), dismiss or reopen one finding. Accepting a finding
 * without a direct edit only records the decision; the director hands it to
 * an agent to carry it out.
 */
export async function decideFinding(kind, targetId, reviewId, findingId, decision) {
  const target = reviewTarget(kind);
  if (decision === 'accept') {
    const { reviews } = await target.load(targetId);
    const { finding } = decidableFinding(Array.isArray(reviews) ? reviews : [], reviewId, findingId);
    if (finding.status !== 'open') throw new ServerError(`This finding is already ${finding.status}`, { status: 409, code: 'FINDING_NOT_OPEN' });
    if (!isDirectEdit(kind, finding.edit)) {
      throw new ServerError('This finding has no edit PortOS can apply. Hand it to an agent.', { status: 409, code: 'FINDING_NEEDS_AGENT' });
    }
    await target.applyEdit(targetId, finding.edit);
  }
  const status = decision === 'accept' ? 'applied' : decision === 'dismiss' ? 'dismissed' : 'open';
  const { review, finding } = await target.mutate(targetId, (list) => setFindingStatus(list, reviewId, findingId, status));
  announce(kind, targetId, reviewId);
  return { review, finding };
}

/**
 * Cancel an open run. It goes to `stopping` first, so no second run can start
 * and its findings stay with it while an agent may still be editing. A task
 * that has not started is removed and the run closes as canceled; a running
 * agent is killed and the run closes when Chief of Staff reports it ended. A
 * second Cancel on a stopping run re-checks the task, so a run whose end was
 * missed (a restart) still closes.
 */
export async function cancelDirectorReview(kind, targetId, reviewId) {
  const target = reviewTarget(kind);
  const { review } = await target.mutate(targetId, (list) => requestReviewStop(list, reviewId));
  announce(kind, targetId, reviewId);
  // A failed lookup is unknown, not missing: stay stopping and try the known agent.
  const lookup = review.taskId
    ? await deps.getTaskById(review.taskId).then((task) => ({ task }), (error) => ({ error }))
    : { task: null };
  if (lookup.error) {
    console.log(`⚠️ Could not read director review task ${review.taskId}: ${lookup.error.message}`);
    if (review.agentId) await stopAgent(review.agentId);
    return { review };
  }
  const { task } = lookup;
  let live = task?.status === 'in_progress';
  if (task?.status === 'pending') {
    const removed = await deps.deleteTask(review.taskId, 'user').then((result) => !result?.error, () => false);
    // Not removed: it was claimed in between, so treat it as running.
    if (!removed) live = true;
  }
  if (live) {
    // No agent id yet: the spawn listener kills it when it records one.
    if (review.agentId) await stopAgent(review.agentId);
    return { review };
  }
  const { review: settled } = await target.mutate(targetId, (list) => settleReview(list, reviewId, { status: 'canceled' }));
  announce(kind, targetId, reviewId);
  return { review: settled };
}

async function stopAgent(agentId) {
  await deps.killAgent(agentId).then(
    () => console.log(`🛑 Director review agent ${agentId} stopped`),
    (error) => console.log(`⚠️ Could not stop director review agent ${agentId}: ${error.message}`),
  );
}

// ---- agent lifecycle -------------------------------------------------------

async function updateFromTask(task, transform, label) {
  const marker = task?.metadata?.projectReview;
  if (!marker?.reviewId || !marker.kind || !marker.targetId) return null;
  const target = reviewTarget(marker.kind);
  const outcome = await target.mutate(marker.targetId, (list) => {
    const review = reviewForTask(list, task.id);
    return review ? transform(list, review) : { list, review: null, changed: false };
  }).catch((error) => {
    console.error(`❌ Director review ${marker.reviewId.slice(0, 12)} ${label} update failed: ${error.message}`);
    return null;
  });
  if (outcome?.changed) announce(marker.kind, marker.targetId, marker.reviewId);
  return outcome;
}

async function taskFor(event) {
  if (event?.metadata?.projectReview) return { id: event.taskId, metadata: event.metadata };
  if (!event?.taskId) return null;
  const task = await deps.getTaskById(event.taskId).catch(() => null);
  return task?.metadata?.projectReview ? task : null;
}

/** `agent:spawned`: the run is now running. An agent that starts on a canceled run is stopped. */
export async function onReviewAgentSpawned(agent) {
  const task = await taskFor(agent);
  if (!task) return;
  const outcome = await updateFromTask(task, (list, review) => markReviewRunning(list, review.id, { agentId: agent?.id || null }), 'spawn');
  const status = outcome?.review?.status;
  if (agent?.id && (status === 'stopping' || status === 'canceled')) await stopAgent(agent.id);
}

/** `agent:completed` / `agent:error`: a run that never reported failed. */
export async function onReviewAgentFinished(agent) {
  // A relaunch requeues the same task; its continuation reports the outcome.
  if (isQueuedContinuation(agent)) return;
  const task = await taskFor(agent);
  if (!task) return;
  const reason = agent?.error || agent?.result?.error || 'The agent finished without submitting its report';
  await updateFromTask(task, (list, review) => (review.status === 'stopping'
    ? settleReview(list, review.id, { status: 'canceled' })
    : settleReview(list, review.id, { status: 'failed', error: reason, failure: 'agent' })), 'finish');
}

let listening = false;

/** Arm the agent listeners. Called once at boot; starts no agent. */
export async function startProjectReviewListener() {
  if (listening) return;
  listening = true;
  const { cosEvents } = await import('../cos/cosEvents.js');
  const guard = (handler, label) => (event) => {
    handler(event).catch((error) => console.error(`❌ Director review ${label} listener failed: ${error.message}`));
  };
  cosEvents.on('agent:spawned', guard(onReviewAgentSpawned, 'spawn'));
  cosEvents.on('agent:completed', guard(onReviewAgentFinished, 'completion'));
  cosEvents.on('agent:error', guard(onReviewAgentFinished, 'error'));
}
