/**
 * Rules for walking an ordered ladder of scheduled steps: what counts as still
 * running, which steps may be walked, and when a `claim-issue` drain is finished.
 */
import { requiresInstallWideTarget } from '../lib/taskTargetScope.js';
import { MAINTENANCE_DRAIN_TASK } from '../lib/maintenanceSequence.js';

/** A task the sequence still has to wait on. */
export const ACTIVE_TASK_STATUSES = new Set(['pending', 'in_progress', 'blocked']);

/**
 * Whether a sequence step may be walked at all: a run-once reference to an
 * app-scoped built-in task. Shared with the manual maintenance run, which
 * builds exactly these steps and must be refused the same way if it ever
 * stops doing so.
 */
export const sequenceStepShapeReason = (job) => (
  !job.runOnce || job.taskRef?.kind !== 'builtin' || !job.taskRef.appId || requiresInstallWideTarget(job.taskRef.taskType)
    ? 'sequence steps must be run-once app scheduled tasks'
    : null);

/**
 * Probe a `drain: true` claim step. Returns `{ job }` when the referenced app
 * still has claimable issues, `{ reason }` when the step must hold (the
 * detector is transient, claims are still in flight, or the reference does not
 * resolve to a perpetual `claim-issue`), or `{ drained: true }` when the backlog
 * is empty and the step counts as done.
 *
 * Shared by the quota-burn sequence and the manual maintenance run: the drain is
 * the one step whose completion is decided by a probe rather than by an agent
 * finishing, and two probes would drift on which filters they honor.
 */
export async function probeSequenceDrain(job, { catalog, ignoreTaskId = null }) {
  const { resolveScheduledStep } = await import('./scheduledStepInvoke.js');
  const resolved = await resolveScheduledStep(job, catalog);
  if (resolved.unavailable) return { reason: resolved.unavailable.reason };
  if (resolved.ref?.taskType !== MAINTENANCE_DRAIN_TASK || resolved.interval?.perpetual !== true) {
    return { reason: 'sequence drain requires perpetual claim-issue in Scheduled Tasks' };
  }
  const [{ getAppById }, { detectActionableWork }, { sanitizeTaskMetadata }] = await Promise.all([
    import('./apps.js'), import('./perpetualWork.js'), import('../lib/cos/cosTaskMetadata.js'),
  ]);
  const app = await getAppById(resolved.ref.appId);
  if (!app) return { reason: 'sequence target app is unavailable' };
  const metadata = {
    ...sanitizeTaskMetadata(resolved.interval.taskMetadata),
    ...sanitizeTaskMetadata(app.taskTypeOverrides?.[MAINTENANCE_DRAIN_TASK]?.taskMetadata),
    ...sanitizeTaskMetadata(job.overrides?.params),
  };
  const detection = await detectActionableWork(MAINTENANCE_DRAIN_TASK, app, {
    issueAuthorFilter: metadata.issueAuthorFilter || 'self',
    issueExcludeLabels: metadata.issueExcludeLabels || [],
    issueMinAgeMinutes: metadata.issueMinAgeMinutes,
    ignoreTaskId,
  });
  if (detection.transient || !detection.hasDetector) return { reason: detection.reason || 'claim probe unavailable' };
  if (detection.actionable) return { job };
  if (detection.inFlightCount > 0) return { reason: 'sequence waiting for in-flight issue claims' };
  return { drained: true };
}
