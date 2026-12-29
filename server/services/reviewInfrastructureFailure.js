/**
 * Infrastructure failures are operator work, never a reason to send public
 * content to another provider. Only server-owned failure codes cross into the
 * investigation queue; no PR text, model output, or transport errors do.
 */
import { createMutex } from '../lib/asyncMutex.js';
import { NOTIFICATION_TYPES } from '../lib/notificationTypes.js';
import { investigationFingerprint } from '../lib/investigationTasks.js';
import { WORKSPACES } from '../lib/ui/copyGlossary.js';

const DIAGNOSES = Object.freeze({
  'public-review-provider-pin-unavailable': 'The selected PR review provider is missing, disabled, or cannot enforce a tool-free review.',
  'public-review-provider-unavailable': 'The selected PR review provider is unavailable.',
  'public-review-no-eligible-provider': 'No enabled provider can enforce the requested PR review mode.',
  'public-review-model-pin-unavailable': 'The selected PR review model is unavailable on its configured provider.',
  'public-review-provider-unsupported': 'The selected provider cannot enforce a tool-free PR review.',
  'public-review-model-required': 'The local PR review stage has no selected model.',
  'public-review-runtime-unsupported': 'The selected local runtime cannot run this PR review stage.',
  'public-review-model-catalog-unavailable': 'The local model catalog could not be read.',
  'public-review-model-not-installed': 'The selected local review model is missing from the runtime model listing.',
  'public-review-model-unsupported': 'The selected local model could not be validated for PR review.',
  'security-guard-input-failed': 'The local abuse classifier could not receive its input.',
  'security-guard-not-ready': 'The local abuse classifier is not ready.',
  'security-guard-process-failed': 'The local abuse classifier process failed.',
  'security-guard-timeout': 'The local abuse classifier timed out.',
  'security-guard-verdict-invalid': 'The local abuse classifier returned an invalid verdict.',
});

const withIncidentLock = createMutex();
const INCIDENT_FIELD = 'reviewInfrastructureIncident';
const OPEN_STATUSES = new Set(['pending', 'in_progress', 'challenged', 'blocked']);
const { AGENT_WARNING: WARNING_TYPE } = NOTIFICATION_TYPES;
const REVIEW_INFRASTRUCTURE_TASK = /^[^:]+:review-infrastructure:/;

export function reportReviewInfrastructureFailure({ code, task } = {}) {
  if (typeof code !== 'string' || !Object.hasOwn(DIAGNOSES, code)) return Promise.resolve(null);
  return withIncidentLock(() => reportFailure(code, task?.metadata?.app || null));
}

async function reportFailure(code, appId) {
  const { fileInvestigationTask, readAllTasksFlat, investigationCircuitOpen } = await import('./investigationTaskProducer.js');
  const { addNotification, exists, PRIORITY_LEVELS } = await import('./notifications.js');
  const fingerprint = investigationFingerprint({ category: code, kind: 'review-infrastructure', scope: appId });
  const backlog = await readAllTasksFlat().catch(() => null);
  let investigation = backlog?.find(candidate =>
    OPEN_STATUSES.has(candidate.status)
    && candidate.metadata?.investigationFingerprint === fingerprint) || null;
  if (backlog && !investigation && !investigationCircuitOpen()) {
    // No affectedTasks: repairing infrastructure must not automatically replay
    // stale contributor evidence. Retry PR review through a fresh security scan.
    const filed = await fileInvestigationTask({
      fingerprint,
      priority: 'HIGH',
      description: `[Auto] Investigate PR review infrastructure [${fingerprint}]

${DIAGNOSES[code]}

Inspect the installed Abuse Guard and PR review stage settings, provider routing, runtime readiness and model availability. Reproduce with a trusted synthetic canary, repair the cause, and verify the configured local route. Do not fetch contributor content or read the failed review transcript. Do not replace the selected route with a subscription provider, disable screening, or loosen tool restrictions. Do not install or remove models. Do not change any stage's provider or model. Report the setting that needs changing, along with the diagnosis and validation. After repair, PR review must be retried through a fresh security scan.`,
    }).catch(() => null);
    investigation = filed?.task || null;
  }
  const incident = investigation?.id || fingerprint;
  if (!await exists(WARNING_TYPE, INCIDENT_FIELD, incident)) {
    await addNotification({
      type: WARNING_TYPE,
      priority: PRIORITY_LEVELS.HIGH,
      title: 'PR review infrastructure needs attention',
      description: `${DIAGNOSES[code]} Review stopped without provider fallback. ${investigation ? `An investigation is queued in ${WORKSPACES.chiefOfStaff.label}.` : `The investigation could not be queued; check the ${WORKSPACES.chiefOfStaff.label} queue and retry.`}`,
      link: '/cos',
      metadata: { [INCIDENT_FIELD]: incident, failureCode: code, appId },
    });
  }
  return investigation;
}

const hasIncident = notification => typeof notification.metadata?.[INCIDENT_FIELD] === 'string';

async function getIncidents(store) {
  return (await store.getNotifications({ type: WARNING_TYPE })).filter(hasIncident);
}

function legacyAppId(notification, investigation) {
  const prefix = `${notification.metadata.failureCode}:review-infrastructure:`;
  const fingerprint = investigation?.metadata?.investigationFingerprint;
  if (typeof fingerprint !== 'string' || !fingerprint.startsWith(prefix)) return null;
  const scope = fingerprint.slice(prefix.length);
  return scope === 'none' ? null : scope || null;
}

export function clearReviewInfrastructureIncidents(family, appId = null) {
  return withIncidentLock(async () => {
    const store = await import('./notifications.js');
    for (const notification of await getIncidents(store)) {
      const metadata = notification.metadata;
      if (typeof metadata.failureCode !== 'string' || !metadata.failureCode.startsWith(`${family}-`)) continue;
      // Older task-backed notifications can recover their scope from the original investigation.
      const incidentApp = Object.hasOwn(metadata, 'appId') ? metadata.appId
        : legacyAppId(notification, await readInvestigation(metadata[INCIDENT_FIELD]));
      if (incidentApp === appId) await store.removeNotification(notification.id);
    }
  });
}

async function readInvestigation(incident) {
  const { getTaskById } = await import('./cos/cosTaskViews.js');
  return getTaskById(incident);
}

async function publicReviewStagesReady(appId) {
  const [{ getTaskInterval }, { getAppById }, { ensurePrReviewerPipeline },
    { resolveAgentProviderAndModel }, { validatePublicReviewModel }, { resolveAgentProviderPin }] = await Promise.all([
    import('./taskSchedule.js'),
    import('./apps.js'),
    import('./prReviewerPipeline.js'),
    import('./agent/agentProviderResolution.js'),
    import('./modelAbuseGuard.js'),
    import('./appTaskProviderPin.js'),
  ]);
  const taskType = 'pr-reviewer';
  const [interval, app] = await Promise.all([getTaskInterval(taskType), appId ? getAppById(appId) : null]);
  if (appId && !app) return false;
  const override = app?.taskTypeOverrides?.[taskType];
  const { pipeline } = ensurePrReviewerPipeline({
    pipeline: override?.taskMetadata?.pipeline || interval.taskMetadata?.pipeline,
  });
  const stages = pipeline?.stages?.slice(1);
  if (!stages?.length) return false;

  // Reuse the actual no-tool stage resolver. It reads configured provider
  // records and cooldowns. Model validation only reads local runtime catalogs.
  const appPin = override?.providerId || override?.model
    ? await resolveAgentProviderPin({ appPin: override, readSchedulePin: () => interval, taskType, appName: app.name })
    : null;
  const pin = appPin && !appPin.skipReason ? appPin : interval;
  let provider = pin.providerId;
  let model = pin.model ?? (provider ? null : interval.model);
  for (const [index, stage] of stages.entries()) {
    if (stage.providerId) {
      provider = stage.providerId;
      // Generation resets the default model on the first stage's provider
      // override. Later stage hand-offs retain a model unless they set a pin.
      if (index === 0) model = null;
    }
    if (stage.model) model = stage.model;
    const resolved = await resolveAgentProviderAndModel({
      metadata: { analysisType: taskType, executionProfile: stage.executionProfile, provider, model },
    });
    if (!resolved.ok || !(await validatePublicReviewModel({ provider: resolved.provider, model: resolved.selectedModel })).ok) return false;
  }
  return true;
}

async function infrastructureReady(code, appId) {
  if (code.startsWith('security-guard-')) {
    const { getModelAbuseGuardStatus } = await import('./modelAbuseGuard.js');
    const status = await getModelAbuseGuardStatus();
    return status.ready === true && status.selfTestFailed === false;
  }
  return publicReviewStagesReady(appId);
}

async function investigationRunLink(investigationId) {
  const { getAgentsWithArchive } = await import('./cos/cosAgentHistory.js');
  const runs = await getAgentsWithArchive({ taskIds: [investigationId] });
  const latest = runs.toSorted((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
  return latest?.id ? `/cos/agents/${encodeURIComponent(latest.id)}` : '/cos';
}

async function reconcileIncident(store, notification, investigation, readReady) {
  if (OPEN_STATUSES.has(investigation?.status)) return;
  const { failureCode, appId = legacyAppId(notification, investigation) } = notification.metadata;
  if (await readReady(failureCode, appId)) {
    await store.removeNotification(notification.id);
    return;
  }
  const incident = notification.metadata[INCIDENT_FIELD];
  // Without a task, keep the existing message about queueing failure.
  if (incident === failureCode || incident === investigationFingerprint({
    category: failureCode, kind: 'review-infrastructure', scope: appId,
  })) return;
  const description = `${DIAGNOSES[failureCode]} Review stopped without provider fallback. The investigation finished and the problem remains.`;
  const link = await investigationRunLink(incident);
  await store.updateNotificationDetails(notification.id, { description, link });
}

export function reconcileReviewInfrastructureIncidents(investigationId) {
  return withIncidentLock(async () => {
    const store = await import('./notifications.js');
    const readiness = new Map();
    const readReady = (code, appId) => {
      const key = code.startsWith('security-guard-') ? 'guard' : `review:${appId ?? ''}`;
      if (!readiness.has(key)) readiness.set(key, infrastructureReady(code, appId));
      return readiness.get(key);
    };
    for (const notification of await getIncidents(store)) {
      const { [INCIDENT_FIELD]: incident, failureCode } = notification.metadata;
      if (investigationId && incident !== investigationId) continue;
      if (!Object.hasOwn(DIAGNOSES, failureCode)) {
        await store.removeNotification(notification.id);
        continue;
      }
      const investigation = await readInvestigation(incident);
      await reconcileIncident(store, notification, investigation, readReady);
    }
  });
}

export function reconcileCompletedReviewInvestigation({ task, previousStatus } = {}) {
  if (task?.status !== 'completed' || previousStatus === 'completed'
    || !REVIEW_INFRASTRUCTURE_TASK.test(task.metadata?.investigationFingerprint || '')) return;
  return reconcileReviewInfrastructureIncidents(task.id);
}
