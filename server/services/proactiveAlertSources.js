/**
 * Non-product proactive alert sources.
 *
 * These checks are shared by the legacy proactive-alert projection and the
 * Review Queue's health producer. Product-engagement recommendations stay in
 * portosProductMetrics.js as a leaf source so the queue never imports an
 * aggregate that also consumes the queue's product actions.
 */

import { getHealthAlertResolutions, healthAlertEvidence, recordHealthAlertResolution } from './healthAlertResolutions.js';
import { getGoals } from './identity.js';
import { getPerformanceSummary } from './taskLearning.js';
import { listProcesses } from './pm2.js';
import { annotateExpectedExit } from './appProcessStatus.js';
import { getCareSummary } from './tribe.js';
import { findUnansweredTribeThreads } from './tribeOutreach.js';
import { getNativeWatchHealth, nativeFileNotificationsUnavailable, nativeWatchRepairHint } from './nativeWatchHealth.js';
import { readGoalEvidence } from './goalEvidence.js';
import { formatBytes } from '../lib/fileCore.js';
import { fileDescriptorPressureMessage } from '../lib/fileDescriptorPressure.js';
import { getFileDescriptorPressure } from './fileDescriptorPressure.js';
import { GOAL_FEATURE_AREAS, goalEvidenceText } from '../lib/goalFeatureMap.js';
import { goalStall } from '../lib/goalTimeline.js';
import { pluralize } from '../lib/textUtils.js';
import { threadRefUrl } from '../lib/threadRefKinds.js';

const GOAL_STALL_ID = 'goal_stall:all';

/**
 * Condition + explicit resource identity, never presentation text or
 * position. Encode each segment separately so a resource containing ':'
 * cannot collide. Missing resource identity is a failed source read, not
 * permission to mint a positional ID or claim the queue is empty.
 */
function alertId(condition, resource) {
  const valid = typeof resource === 'string' ? resource.trim().length > 0
    : Number.isSafeInteger(resource) && resource >= 0;
  if (!valid) throw new Error('Alert resource identity is unavailable');
  return `${condition}:${encodeURIComponent(resource)}`;
}

/**
 * What the alert says: news to report when PortOS recorded work for a goal since its last update, and the plain
 * date for the goals without any. Goals share one read per area, so an area's highest count covers them all.
 */
function describeStalledGoals(stalled, evidence) {
  const hasNews = ({ goal }) => evidence[goal.id]?.areas.some(({ count }) => count !== null);
  const news = stalled.filter(hasNews);
  const quiet = stalled.filter(item => !hasNews(item));
  const areas = new Map();
  for (const row of Object.values(evidence).flatMap(({ areas: rows }) => rows)) {
    if (!areas.has(row.area) || row.count > areas.get(row.area).count) areas.set(row.area, row);
  }
  const counted = [...areas.values()].filter(({ count }) => count !== null);
  const uncounted = [...areas.values()].filter(({ count }) => count === null);

  const title = news.length ? `Any news on ${news.length === 1 ? `“${news[0].goal.title}”` : `${news.length} goals`}?`
    : quiet.length === 1 ? `Goal stalled: ${quiet[0].goal.title}` : `${quiet.length} goals stalled`;
  const sentences = [];
  if (news.length) {
    const since = news.some(({ goal }) => evidence[goal.id].sinceCheckIn) ? 'your last update' : `you set ${news.length === 1 ? 'it' : 'them'}`;
    sentences.push(`${counted.map(goalEvidenceText).join(', ')} since ${since}`);
  }
  if (stalled.length === 1 && quiet.length) {
    sentences.push(`No update in ${quiet[0].daysSince} days`);
  } else if (quiet.length) {
    const latest = quiet.map(({ lastUpdate }) => lastUpdate).reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
    const who = news.length ? pluralize(quiet.length, 'other goal has', 'other goals have') : `${quiet.length} goals have`;
    sentences.push(`${who} had no update since ${latest.slice(0, 10)}`);
  }
  if (uncounted.length) sentences.push(`Could not count ${uncounted.map(({ area }) => GOAL_FEATURE_AREAS[area].label).join(', ')}`);
  return { title, detail: sentences.join('. ') };
}

/**
 * One alert for every stalled goal, since goals tracked together tend to cross
 * the limit together. A goal that was already stalled when the user marked the
 * alert resolved stays quiet until it moves and stalls again. So does one
 * resolved under its own id, from before the goals shared an alert.
 */
async function checkGoalStalls(resolutions) {
  const goalsData = await getGoals().catch(() => null);
  if (!goalsData?.goals?.length) return [];

  const now = Date.now();
  const resolvedMs = (id) => Date.parse(resolutions.get(id)?.at ?? 0);
  const sharedMs = resolvedMs(GOAL_STALL_ID);
  const stalled = [];

  for (const goal of goalsData.goals) {
    if (goal.status !== 'active' || goal.parentId) continue;

    const { lastUpdate, stalledAt } = goalStall(goal);
    if (stalledAt === null || stalledAt > now) continue;
    if (stalledAt <= Math.max(sharedMs, resolvedMs(`goal_stall:${encodeURIComponent(goal.id)}`))) continue;
    stalled.push({ goal, lastUpdate, daysSince: Math.floor((now - Date.parse(lastUpdate)) / 86400000) });
  }
  if (!stalled.length) return [];

  stalled.sort((a, b) => String(a.goal.id).localeCompare(String(b.goal.id)));
  const evidence = await readGoalEvidence(stalled.map(({ goal }) => goal));
  const longest = Math.max(...stalled.map(item => item.daysSince));
  return [{
    id: GOAL_STALL_ID,
    type: 'goal_stall',
    severity: longest >= 30 ? 'high' : 'medium',
    ...describeStalledGoals(stalled, evidence),
    link: stalled.length === 1 ? threadRefUrl('goal', stalled[0].goal.id) : '/goals',
    metadata: { goalIds: stalled.map(item => item.goal.id), daysSince: longest },
    // Constant, so a snooze holds while the list of stalled goals changes.
    evidence: 'goal_stall',
  }];
}

/**
 * A low lifetime rate is historical context, not a current anomaly. The
 * performance summary only selects `windowed` after enough recent runs, so
 * thin samples do not create noisy alerts.
 */
function hasCurrentPerformanceEvidence(item) {
  return item?.rateSource === 'windowed';
}

/** Detect recently active task types with poor success rates. */
async function checkSuccessRates(perf) {
  if (!perf) return [];

  return (perf.needsAttention || [])
    .filter(hasCurrentPerformanceEvidence)
    .map(item => ({
      id: alertId('success_drop', item.taskType),
      type: 'success_drop',
      // Outcome history is advice, not evidence of a current service failure.
      // Scheduling uses its own failure ledger, not this learning percentage.
      severity: 'medium',
      title: `Low success rate: ${item.taskType}`,
      detail: `${item.successRate}% success across the last ${item.windowedCompleted} runs. Review run outcomes for blockers; this history does not pause scheduling.`,
      link: '/cos/learning',
      timestamp: item.lastCompleted || null,
      metadata: {
        taskType: item.taskType,
        successRate: item.successRate,
        completed: item.completed,
        rateSource: item.rateSource,
        windowedCompleted: item.windowedCompleted,
      },
    }));
}

/** Check for failed processes requiring intervention. */
async function checkSystemHealth() {
  const alerts = [];

  // Memory/CPU occupancy is telemetry; a finite kernel file table can
  // actually refuse new files and sockets before a process manager recovers.
  const descriptors = await getFileDescriptorPressure();
  const descriptorMessage = fileDescriptorPressureMessage(descriptors);
  if (descriptorMessage) alerts.push({
    id: alertId('file_descriptor_pressure', 'host'),
    type: 'file_descriptor_pressure',
    severity: descriptors.severity === 'critical' ? 'critical' : 'medium',
    title: 'Host file descriptor pressure',
    detail: descriptorMessage,
    link: '/system-resources/overview',
    evidence: { severity: descriptors.severity, reason: descriptors.reason, episodeAt: descriptors.episodeAt },
    investigationUnavailable: 'Review the count-only descriptor history; this monitor never stops or restarts processes.',
    metadata: { severity: descriptors.severity, used: descriptors.used, limit: descriptors.limit },
  });

  // PM2 process errors. Processes whose exit is expected (a desktop app the
  // user quit) are excluded: that is a normal end to a session, and alerting
  // on it would report every play session as a failure. See issue #2991.
  const processes = await listProcesses().catch(() => []);
  const alertable = (await annotateExpectedExit(processes)).filter(p => !p.expectedExit);
  for (const process of alertable) {
    const { restartEvidence } = process;
    if (process.status === 'errored' || restartEvidence?.kind === 'errored') {
      alerts.push({
        id: alertId('process_errored', process.pm_id),
        type: 'process_error',
        severity: 'high',
        title: `Errored process: ${process.name}`,
        detail: 'Review the process logs and restart it after addressing the failure',
        link: '/apps',
        metadata: { processId: process.pm_id, processName: process.name, errored: 1, total: alertable.length },
        evidence: { processId: process.pm_id, status: process.status, restarts: process.restarts || 0, ...restartEvidence },
      });
    }
    if (restartEvidence?.kind === 'crashLoop') {
      alerts.push({
        id: alertId('process_crash_loop', process.pm_id),
        type: 'process_error',
        severity: 'high',
        title: `Process in crash loop: ${process.name}`,
        detail: 'Repeated short-lived runs — review the process logs',
        link: '/apps',
        metadata: { processId: process.pm_id, processName: process.name, unstableRestarts: process.unstableRestarts, names: [process.name] },
        evidence: { processId: process.pm_id, unstableRestarts: process.unstableRestarts, restarts: process.restarts || 0, ...restartEvidence },
      });
    }
  }

  return alerts;
}

/**
 * The host stopped delivering native file-change notifications. Nothing else
 * surfaces this: watchers open without error and stay silent, so file-driven
 * features stall and watcher tests fail on every branch until the OS service
 * is restarted, which needs the user (root).
 */
function checkNativeFileNotifications(health = getNativeWatchHealth()) {
  if (!nativeFileNotificationsUnavailable(health)) return [];
  const { daemon } = health;
  const daemonNote = daemon
    ? ` The file-event daemon is using ${Math.round(daemon.cpuPercent)}% CPU and ${formatBytes(daemon.rssBytes)} of memory.`
    : '';
  return [{
    id: alertId('native_file_notifications', 'host'),
    type: 'host_file_notifications',
    severity: 'high',
    title: 'File-change notifications stopped on this machine',
    detail: `File watchers and watcher tests get no events, so agent work that depends on them stalls.${daemonNote} ${nativeWatchRepairHint()}`,
    link: '/system-resources/overview',
    // The repair is a root-owned service restart, which an agent cannot do.
    investigationUnavailable: 'The repair needs an administrator on this machine, so no agent task is offered. Mark resolved once events return; the alert also clears by itself.',
    // Keyed on the outage start, not on daemon readings that change every check:
    // a dismissal holds for this outage and a later outage alerts again.
    evidence: { since: health.changedAt },
    metadata: { since: health.changedAt, checkedAt: health.checkedAt, daemon },
  }];
}

/** Detect Tribe relationships overdue for contact. */
async function checkTribeCadence() {
  const summary = await getCareSummary(3).catch(() => null);
  if (!summary || summary.overdueCount === 0) return [];

  const names = summary.overdue.map((person) => person.name).filter(Boolean).join(', ');
  const overflow = summary.overdueCount > summary.overdue.length ? ', …' : '';
  return [{
    id: alertId('tribe_cadence', 'all'),
    type: 'tribe_cadence',
    severity: summary.overdueCount >= 3 ? 'high' : 'medium',
    title: `${summary.overdueCount} ${summary.overdueCount === 1 ? 'person is' : 'people are'} overdue for contact`,
    detail: names ? `Reach out to ${names}${overflow}` : 'Overdue check-ins in your Tribe',
    link: '/tribe',
    metadata: { overdueCount: summary.overdueCount, peopleCount: summary.peopleCount },
    evidence: { overdueCount: summary.overdueCount, people: summary.overdue.map(person => ({ id: person.id, lastContact: person.lastContact })) },
  }];
}

/**
 * Detect unanswered inbound Tribe threads. Detection only — drafting a reply
 * is a separate user-action-gated step.
 */
async function checkUnansweredTribeThreads() {
  const threads = await findUnansweredTribeThreads().catch(() => []);
  if (!threads.length) return [];

  const ago = (days) => (days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`);
  return threads.map((thread) => {
    const snippet = thread.snippet ? `“${thread.snippet}”` : 'their message';
    return {
      id: alertId('tribe_unanswered', thread.conversationKey),
      type: 'tribe_unanswered',
      severity: thread.daysAgo >= 7 ? 'high' : 'medium',
      title: `Unanswered: ${thread.personName}`,
      detail: `You never replied to ${snippet} (${ago(thread.daysAgo)})`,
      link: `/tribe?tab=care&outreach=${encodeURIComponent(thread.conversationKey)}`,
      evidence: { conversationKey: thread.conversationKey, lastInboundAt: thread.lastInboundAt },
      metadata: {
        personId: thread.personId,
        source: thread.source,
        threadId: thread.threadId,
        chatGuid: thread.chatGuid,
        conversationId: thread.conversationId,
        handle: thread.handle,
        lastInboundAt: thread.lastInboundAt,
        daysAgo: thread.daysAgo,
      },
    };
  });
}

/**
 * Collect only the non-product alert sources. Product engagement is composed
 * separately by the Review Queue product producer.
 */
export async function generateNonProductAlerts() {
  const resolutions = await getHealthAlertResolutions();
  const sinceByTaskType = Object.create(null);
  let learningSince = null;
  for (const [id, resolution] of resolutions) {
    if (id.startsWith('success_drop:')) sinceByTaskType[decodeURIComponent(id.slice('success_drop:'.length))] = resolution.at;
    if (id.startsWith('learning_') && (!learningSince || resolution.at > learningSince)) learningSince = resolution.at;
  }
  const performance = await getPerformanceSummary({ sinceByTaskType, since: learningSince }).catch(() => null);
  const [goalAlerts, successAlerts, systemAlerts, tribeAlerts, unansweredAlerts] = await Promise.all([
    checkGoalStalls(resolutions),
    checkSuccessRates(performance),
    checkSystemHealth(),
    checkTribeCadence(),
    checkUnansweredTribeThreads(),
  ]);
  return [
    ...goalAlerts,
    ...successAlerts,
    ...systemAlerts,
    ...tribeAlerts,
    ...unansweredAlerts,
    ...checkNativeFileNotifications(),
  ].filter(alert => {
    // These have already excluded everything that happened before resolution.
    if (['goal_stall', 'success_drop', 'learning_health'].includes(alert.type)) return true;
    const resolved = resolutions.get(alert.id);
    return !resolved || resolved.evidence !== healthAlertEvidence(alert);
  }).map(alert => ({
    ...alert,
    // New post-correction evidence is a new occurrence, even if its rounded
    // percentage matches the old one. Local UI triage cannot hide it forever.
    occurrence: [resolutions.get(alert.id)?.at,
      ['success_drop', 'learning_health'].includes(alert.type) ? learningSince : null]
      .filter(Boolean).sort().at(-1) || null,
    revision: healthAlertEvidence(alert),
  }));
}

/** Validate against fresh source evidence before acknowledging a health issue. */
export async function resolveHealthAlert(id) {
  const alerts = await generateNonProductAlerts();
  const alert = alerts.find(candidate => candidate.id === id);
  if (!alert) return null;
  await recordHealthAlertResolution(alert);
  return { resolved: true };
}
