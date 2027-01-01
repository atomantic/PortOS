/** Report rolling fleet costs, Claude Code model usage, and peer quota readings. */

import { roundCents } from '../../lib/subscriptionSavings.js';
import { buildUsageReport, getUsage } from '../usage/usage.js';
import { readLocalTranscriptUsage } from '../claudeCodeTranscriptUsage.js';
import { summarizeTranscriptDays, mergeModelRows } from '../claudeCodeModelReport.js';
import { getProviderBillingClasses } from '../provider/providerBillingClasses.js';
import { todayInTimezone } from '../../lib/timezone.js';
import { getUserTimezone } from '../userTimezone.js';
import { nativeUsageSignature, withNativeUsage } from '../nativeUsageHistory.js';
import { entriesWithSelf, readStoredPeerEntries } from './peerUsageSync.js';
import {
  DAY_MS, addInto, classificationGapsFor, dayMs, distinctPeerInstances, earliestDay,
  instanceDailyUsage, peerLabel, stackCosts, usageParticipation, utcDay,
} from './peerUsageReportShared.js';

export const ROLLING_COST_WINDOW_DAYS = 30;
// Points shown per range. `all` starts at the earliest day any instance has.
export const ROLLING_COST_RANGES = { '1m': 30, '3m': 90, '6m': 182, '1y': 365, all: null };

async function usageHistorySources(providers = []) {
  const { self, peers } = await entriesWithSelf();
  const local = withNativeUsage(getUsage(), providers);
  // An unreadable transcript store charts PortOS runs only rather than failing.
  const localTranscript = await readLocalTranscriptUsage().catch(() => null);
  // This machine always reads its live maps; with no minted identity yet it
  // still has its own history to chart.
  return [
    {
      id: self?.instanceId ?? 'local',
      instanceId: self?.instanceId ?? 'local', name: self?.name || 'This machine', isSelf: true,
      capturedAt: local?.lastUpdated || self?.capturedAt || null,
      stamp: [local?.lastUpdated, localTranscript?.updatedAt, nativeUsageSignature()],
      daily: local?.dailyActivity,
      monthly: local?.monthlyActivity,
      transcript: localTranscript?.days,
      providerClasses: await getProviderBillingClasses(providers),
    },
    ...peers.map((e) => ({
      id: e.instanceId,
      instanceId: e.instanceId, name: e.name || e.instanceId, isSelf: false, capturedAt: e.capturedAt,
      stamp: e.capturedAt,
      daily: e.usage.dailyActivity,
      monthly: e.usage.monthlyActivity,
      transcript: e.claudeCode?.days,
      providerClasses: e.providerClasses,
    })),
  ];
}

let rollingMemo = null;

/**
 * Rolling 30-day estimated API cost summed across EVERY known instance, one
 * point per local day over `range` (see ROLLING_COST_RANGES). API-billed
 * instances count here: this is total spend at API rates, not the
 * subscription-covered subset the Across Instances total reports. Peers are as
 * fresh as their last sync.
 */
export async function getFleetRollingCost({ providers = [], range = '3m', now = new Date() } = {}) {
  const sources = await usageHistorySources(providers);

  const todayMs = dayMs(todayInTimezone(await getUserTimezone(), now));
  const rangeId = Object.hasOwn(ROLLING_COST_RANGES, range) ? range : '3m';
  const fixed = ROLLING_COST_RANGES[rangeId];
  const first = earliestDay(sources);
  const allPoints = first ? Math.floor((todayMs - dayMs(first)) / DAY_MS) + 1 : 2;
  const pointCount = Math.max(2, fixed ?? allPoints);
  const spanLength = pointCount + ROLLING_COST_WINDOW_DAYS - 1;
  const span = Array.from({ length: spanLength }, (_, i) => utcDay(todayMs - (spanLength - 1 - i) * DAY_MS));

  const participation = await usageParticipation();
  const key = JSON.stringify([participation.participating, [...participation.optedOut], rangeId, span[0], span.at(-1), sources.map((s) => [s.id, s.stamp, s.isSelf ? s.providerClasses : null])]);
  if (rollingMemo?.key === key) return rollingMemo.value;

  const labels = new Map();
  const perDay = span.map(() => ({}));
  for (const source of sources) {
    instanceDailyUsage(source, span, providers, labels).forEach(({ costs }, i) => addInto(perDay[i], costs));
  }

  // Per-day cost in series order, then a trailing-window sum per slot.
  const { series, values: daily } = stackCosts(perDay, labels);
  const running = new Array(series.length).fill(0);
  const points = [];
  for (let i = 0; i < span.length; i++) {
    daily[i].forEach((cost, j) => { running[j] += cost; });
    if (i >= ROLLING_COST_WINDOW_DAYS) daily[i - ROLLING_COST_WINDOW_DAYS].forEach((cost, j) => { running[j] -= cost; });
    if (i < ROLLING_COST_WINDOW_DAYS - 1) continue;
    // Clamp: the add/subtract walk can leave float dust just below zero.
    const values = running.map((v) => Math.max(0, roundCents(v)));
    points.push({ date: span[i], cost: roundCents(values.reduce((sum, v) => sum + v, 0)), values });
  }
  const diagnosticRange = { from: span[0], to: span.at(-1) };
  const reports = sources.map((source) => {
    // Rolling charts use a month bucket only on days without a daily bucket.
    // Report the observed bucket in full, rather than inventing exact run dates.
    const contributingMonths = new Set(span.filter((day) => !source.daily?.[day]).map((day) => day.slice(0, 7)));
    const monthlyActivity = Object.fromEntries(Object.entries(source.monthly || {}).filter(([month]) => contributingMonths.has(month)));
    return buildUsageReport(source.daily || {}, {
      ...diagnosticRange, providers, monthlyActivity, providerClasses: source.providerClasses,
      includeObservations: true,
    });
  });
  const pricingIncomplete = reports.some((report) => report.totals.costIncomplete);
  const { participating, optedOut } = participation;
  const known = new Set(sources.map((source) => source.instanceId));
  const expected = sources.filter((source) => !source.isSelf && !optedOut.has(source.instanceId));
  const coverage = {
    range: diagnosticRange, pricingIncomplete,
    classificationGaps: sources.flatMap((source, index) => classificationGapsFor(source, reports[index])),
    missingInstances: distinctPeerInstances(participating.filter((peer) => !known.has(peer.instanceId))).map(peerLabel),
    transcriptUnreported: expected.filter((source) => !source.transcript).map((source) => source.name),
    classificationUnreported: expected.filter((source) => !source.providerClasses).map((source) => source.name),
  };
  const value = { range: rangeId, windowDays: ROLLING_COST_WINDOW_DAYS, instanceCount: sources.length, series, points, pricingIncomplete, coverage };
  rollingMemo = { key, value };
  return value;
}

/**
 * Fleet-wide Claude Code tokens per model, priced at API rates, for a window.
 * One row per instance that has published transcript history (this machine
 * reads its live store), plus a combined per-model list. API-billed instances
 * still contribute to fleet-wide token totals. Peer rows are as fresh as their
 * last snapshot (`capturedAt`).
 */
export async function getFleetClaudeCodeModels({ from = null, to = null, apiBilledInstanceIds = [] } = {}) {
  const { self, peers } = await entriesWithSelf();
  const { optedOut } = await usageParticipation();
  const apiBilled = new Set(Array.isArray(apiBilledInstanceIds) ? apiBilledInstanceIds : []);
  const row = (e, isSelf) => {
    const { models, totals } = summarizeTranscriptDays(e.claudeCode.days, { from, to });
    return { instanceId: e.instanceId, name: e.name || e.instanceId, self: isSelf, capturedAt: e.claudeCode.updatedAt, models, totals, usesSubscriptions: !apiBilled.has(e.instanceId) };
  };
  const instances = [
    ...(self?.claudeCode ? [row(self, true)] : []),
    ...peers.filter((e) => e.claudeCode).map((e) => row(e, false)),
  ];
  const combined = mergeModelRows(instances.map((i) => i.models));
  // Peers we know of that published no history (older build, or not scanned yet)
  // — named so the UI can say why they are missing rather than dropping them.
  const pending = peers.filter((e) => !optedOut.has(e.instanceId) && !e.claudeCode).map((e) => e.name || e.instanceId);
  return { instances, pendingInstances: pending, ...combined };
}

/**
 * Every OTHER instance's last-known subscription-quota readings, for unifying
 * them with this machine's cards (`lib/fleetQuotas.js`).
 *
 * `excludeInstanceIds` drops instances the viewer marked as paying API rates
 * rather than riding their subscriptions — the same toggle the Across
 * Instances card uses. Those machines meter a different account, so folding
 * their readings into these meters would be a wrong number, not a fuller one.
 */
export async function getFleetQuotaEntries({ excludeInstanceIds = [], includeEmpty = false } = {}) {
  const peers = await readStoredPeerEntries();
  const excluded = new Set(Array.isArray(excludeInstanceIds) ? excludeInstanceIds : []);
  const { participating, optedOut } = includeEmpty ? await usageParticipation() : { participating: [], optedOut: new Set() };
  const entries = peers
    .filter((e) => !excluded.has(e.instanceId) && (includeEmpty || e.quotas?.length))
    .map(({ instanceId, name, capturedAt, quotas, quotaReported }) => ({ instanceId, name, capturedAt, quotas,
      ...(includeEmpty ? { quotaReported, usageExpected: !optedOut.has(instanceId) } : {}) }));
  if (includeEmpty) {
    const known = new Set(entries.map((entry) => entry.instanceId));
    for (const peer of distinctPeerInstances(participating)) {
      if (known.has(peer.instanceId) || excluded.has(peer.instanceId)) continue;
      entries.push({ instanceId: peer.instanceId, name: peerLabel(peer), quotas: [], quotaReported: false, usageExpected: true });
    }
  }
  return entries;
}
