/** Aggregate federated usage, activity, and monthly costs for a selected period. */

import { isPlainObject } from '../../lib/objects.js';
import { roundCents } from '../../lib/subscriptionSavings.js';
import { buildUsageReport, getUsage, providerVolumeSinceBlock } from '../usage/usage.js';
import { isNonBlankStr } from '../../lib/textUtils.js';
import { readLocalTranscriptUsage } from '../claudeCodeTranscriptUsage.js';
import { getProviderBillingClasses } from '../provider/providerBillingClasses.js';
import { withNativeUsage } from '../nativeUsageHistory.js';
import { summarizeRenderReceipts } from '../imageRenderUsage.js';
import { todayInTimezone } from '../../lib/timezone.js';
import { getUserTimezone } from '../userTimezone.js';
import { sanitizeBlocks } from './peerUsageSanitize.js';
import { entriesWithSelf, readSelfIdentity, readStableImageProjection } from './peerUsageSync.js';
import {
  DAY_MS, addInto, classificationGapsFor, dayMs, distinctPeerInstances, earliestDay,
  indexHistoryByMonth, instanceMonthlyUsage, peerLabel, stackCosts, usageParticipation, utcDay,
} from './peerUsageReportShared.js';

/**
 * Keep only month buckets the window covers END TO END. `buildUsageReport`
 * includes an overlapping month whole, so a month the range only clips would
 * contribute days outside it. Unbounded on a side means that side covers
 * everything, so a bucket is dropped only where the given bound cuts into it.
 */
function dropPartiallyCoveredMonths(monthlyActivity, from, to) {
  if (!isPlainObject(monthlyActivity)) return {};
  if (!from && !to) return monthlyActivity;
  const out = {};
  for (const [month, bucket] of Object.entries(monthlyActivity)) {
    // A month is fully covered when the window starts on or before its 1st and
    // ends on or after its last day.
    if (from && from > month + '-01') continue;
    if (to) {
      const [y, m] = month.split('-').map(Number);
      const lastDay = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
      if (to < lastDay) continue;
    }
    out[month] = bucket;
  }
  return out;
}

function sumFleetTotals(rows) {
  // Derived from the report's own totals rather than a second hardcoded field
  // list, so a field added to `buildUsageReport` can't silently sum to zero here.
  const totals = rows.reduce((acc, r) => {
    for (const [field, value] of Object.entries(r.totals || {})) {
      if (typeof value === 'number') acc[field] = (acc[field] || 0) + value;
    }
    return acc;
  }, {});
  totals.estimatedCost = roundCents(totals.rawEstimatedCost ?? totals.estimatedCost ?? 0);
  totals.costIncomplete = rows.some((row) => row.totals?.costIncomplete);
  return totals;
}

// Daily histograms were added after the original lifetime-only counter. Keep
// the available observations and explicitly flag days that predate them.
function fleetHourlyActivity(sources, { from, to }) {
  const hourly = Array(24).fill(0);
  let incomplete = false;
  const representedSessions = (bucket) => Math.max(bucket.sessions || 0, Object.values(bucket.byProvider || {}).reduce((sum, provider) => sum + (provider.sessions || 0), 0));
  for (const { activity } of sources) {
    if (!from && !to) {
      const values = Array.isArray(activity.hourlyActivity) ? activity.hourlyActivity : [];
      for (let hour = 0; hour < 24; hour++) hourly[hour] += values[hour] || 0;
      const bucketSessions = [...Object.values(activity.dailyActivity || {}), ...Object.values(activity.monthlyActivity || {})]
        .reduce((sum, bucket) => sum + representedSessions(bucket), 0);
      if (values.reduce((sum, n) => sum + (n || 0), 0) < Math.max(activity.totalSessions || 0, bucketSessions)) incomplete = true;
      continue;
    }
    for (const [day, bucket] of Object.entries(activity.dailyActivity || {})) {
      if ((from && day < from) || (to && day > to)) continue;
      const values = Array.isArray(bucket.hourlyActivity) ? bucket.hourlyActivity : [];
      for (let hour = 0; hour < 24; hour++) hourly[hour] += values[hour] || 0;
      if (values.reduce((sum, n) => sum + (n || 0), 0) < representedSessions(bucket)) incomplete = true;
    }
    for (const [month, bucket] of Object.entries(activity.monthlyActivity || {})) {
      if ((!from || month >= from.slice(0, 7)) && (!to || month <= to.slice(0, 7)) && representedSessions(bucket) > 0) incomplete = true;
    }
  }
  return { hourly, incomplete };
}

/**
 * Fleet-wide usage for a report window: one row per known instance plus the
 * combined totals.
 *
 * Every row goes through the SAME pure `buildUsageReport` the single-instance
 * page uses, so per-instance and fleet figures are priced identically — and
 * THIS machine's row reads the live activity maps, not its own wire digest. The
 * digest folds days past the wire-retention window into whole months, and
 * `buildUsageReport` includes a month bucket whole whenever its month overlaps
 * the window; routing our own row through it would make the "This machine" row
 * disagree with the headline directly above it on a narrow historical range.
 *
 * Peer rows are as fresh as the last sync, so `capturedAt` is surfaced for the
 * UI to age them rather than implying they are live.
 *
 * `apiBilledInstanceIds` are instances the viewer marked as paying API rates
 * rather than subscriptions. They stay in `instances` (the spend is real) with
 * `usesSubscriptions: false`, but they do not feed the combined `totals`.
 */
export async function getFleetUsage({ from = null, to = null, providers = [], apiBilledInstanceIds = [] } = {}) {
  const timezone = await getUserTimezone();
  const dayOf = (at) => todayInTimezone(timezone, new Date(at));
  const today = dayOf(Date.now());
  const { self, peers } = await entriesWithSelf();
  const localIdentity = self || await readSelfIdentity();

  // Instances the viewer marked as paying API rates (not subscriptions). They
  // stay in `instances` so the spend is still visible, but they do not feed
  // the combined total. Default ON (not in the set) — a missing id counts.
  const apiBilled = new Set(Array.isArray(apiBilledInstanceIds) ? apiBilledInstanceIds : []);
  const localTranscript = self ? self.claudeCode : await readLocalTranscriptUsage().catch(() => null);

  const localClasses = await getProviderBillingClasses(providers);
  const sources = [
    { instanceId: localIdentity?.instanceId || 'local', name: localIdentity?.name || 'This machine', capturedAt: self?.capturedAt, activity: withNativeUsage(getUsage(), providers) || {}, transcript: localTranscript?.days, providerClasses: localClasses, isSelf: true },
    ...peers.map((entry) => ({ ...entry, activity: entry.usage, transcript: entry.claudeCode?.days, providerClasses: entry.providerClasses, isSelf: false })),
  ];
  const reportSource = ({ activity, providerClasses }) => ({
    dailyActivity: activity.dailyActivity || {},
    monthlyActivity: dropPartiallyCoveredMonths(activity.monthlyActivity, from, to),
    totalTokens: from || to ? null : activity.totalTokens,
    totalSessions: from || to ? null : activity.totalSessions,
    totalMessages: from || to ? null : activity.totalMessages,
    providerClasses,
  });
  const reportFor = (entries, includeObservations = false) => {
    const [first = {}, ...additionalSources] = entries.map(reportSource);
    return buildUsageReport(first.dailyActivity || {}, {
      from,
      to,
      providers,
      monthlyActivity: first.monthlyActivity,
      totalTokens: first.totalTokens,
      totalSessions: first.totalSessions,
      totalMessages: first.totalMessages,
      providerClasses: first.providerClasses,
      additionalSources,
      includeObservations,
    });
  };
  const sourceReports = new Map(sources.map((source) => [source.instanceId, reportFor([source], true)]));
  const row = ({ instanceId, name, capturedAt, activity, isSelf }) => {
    const report = sourceReports.get(instanceId);
    return {
      instanceId,
      name: name || instanceId,
      self: isSelf,
      // The digest's stamp, not the ledger's lastUpdated: since the native
      // history became the source of truth for coding-app tokens, a peer can
      // ship fresh counts hours after its last ledger write.
      capturedAt: capturedAt || activity.lastUpdated,
      totals: report.totals,
      usesSubscriptions: !apiBilled.has(instanceId),
    };
  };

  const rows = sources.map(row);

  rows.sort((a, b) => (b.self ? 1 : 0) - (a.self ? 1 : 0) || b.totals.estimatedCost - a.totals.estimatedCost);

  const included = rows.filter((r) => r.usesSubscriptions);
  const { participating, notParticipating, optedOut } = await usageParticipation();
  const known = new Set(sources.map((source) => source.instanceId));
  const missingPeers = distinctPeerInstances(participating.filter((peer) => !known.has(peer.instanceId)));
  const missingInstances = missingPeers.map(peerLabel);
  const notSyncingInstances = distinctPeerInstances(notParticipating.filter((peer) => optedOut.has(peer.instanceId) && known.has(peer.instanceId))).map(peerLabel);
  const expectedPeers = peers.filter((peer) => !optedOut.has(peer.instanceId));
  const incompleteMonthsFor = (entries) => [...new Set(entries.flatMap(({ activity }) => {
    const months = activity.monthlyActivity || {};
    const covered = dropPartiallyCoveredMonths(months, from, to);
    return Object.keys(months).filter((month) => !covered[month]
      && (!from || month >= from.slice(0, 7)) && (!to || month <= to.slice(0, 7)));
  }))].sort();
  const incompleteMonths = incompleteMonthsFor(sources);
  const subscriptionSources = sources.filter((source) => !apiBilled.has(source.instanceId));
  const subscriptionIncomplete = missingPeers.some((peer) => !apiBilled.has(peer.instanceId))
    || incompleteMonthsFor(subscriptionSources).length > 0;
  const report = reportFor(sources);
  const hourly = fleetHourlyActivity(sources, { from, to });
  const localImage = self ? self.imageReceipts : (await readStableImageProjection().catch(() => null))?.value.imageReceipts;
  const imageSources = [localImage, ...peers.map((peer) => peer.imageReceipts)];
  const imageRenders = summarizeRenderReceipts(imageSources.flatMap((source) => (source?.receipts || []).map((receipt) => ({
    ...receipt, driverTokens: receipt.driverTotal === null ? null : { reportedTotal: receipt.driverTotal, source: 'codex-cli-footer' },
  }))), { from, to, dayOf });
  imageRenders.scope = 'federated-codex-saved-renders';
  // A missing projection from an opted-out peer is not an expected report.
  // A projection explicitly marked partial, or a conflict in retained data,
  // still describes a real gap in the historical observations we include.
  imageRenders.incomplete = !localImage?.complete
    || expectedPeers.some((peer) => !peer.imageReceipts?.complete)
    || peers.some((peer) => optedOut.has(peer.instanceId) && peer.imageReceipts && !peer.imageReceipts.complete)
    || missingInstances.length > 0 || imageRenders.conflicts;
  const localUsageData = getUsage();
  const rawLocalBlocks = Array.isArray(localUsageData?.blockEvents) ? localUsageData.blockEvents.slice(-200) : null;
  const localBlockProjection = sanitizeBlocks(rawLocalBlocks);
  const localBlocks = localBlockProjection?.map((event, index) => {
    const resetHint = rawLocalBlocks[index]?.resetHint;
    return { ...event, resetHint: isNonBlankStr(resetHint) ? resetHint.slice(0, 120) : null };
  });
  const blockSources = [{ name: localIdentity?.name || 'This instance', activity: localUsageData, events: localBlocks },
    ...peers.map((peer) => ({ name: peer.name || peer.instanceId, activity: peer.usage, events: peer.blockEvents }))];
  const blockCandidates = [];
  for (const source of blockSources) {
    for (const event of source.events || []) {
      const day = dayOf(event.at);
      if ((from && day < from) || (to && day > to)) continue;
      blockCandidates.push({ event, day, source });
    }
  }
  blockCandidates.sort((a, b) => b.event.at - a.event.at);
  const blockSourceWindows = new Map();
  const blocks = blockCandidates.slice(0, 20).map(({ event, day, source }) => {
    let window = blockSourceWindows.get(source);
    if (!window) {
      const daily = to
        ? Object.fromEntries(Object.entries(source.activity?.dailyActivity || {}).filter(([key]) => key <= to))
        : (source.activity?.dailyActivity || {});
      const monthly = dropPartiallyCoveredMonths(source.activity?.monthlyActivity, null, to);
      window = { daily, monthly };
      blockSourceWindows.set(source, window);
    }
    return {
      ...event,
      originName: source.name,
      volumeSince: providerVolumeSinceBlock(window.daily, window.monthly, event.providerId, day),
    };
  });
  const subscriptionReport = reportFor(subscriptionSources);
  const activity = fleetPeriodActivity(sources, { from, to, today });
  if (!from && !to) {
    const undated = report.totals.sessions - activity.reduce((sum, item) => sum + item.sessions, 0);
    if (undated > 0) activity.push({ date: 'undated', label: 'Undated', sessions: undated });
  }
  return {
    instances: peers.length ? rows : [],
    totals: peers.length ? sumFleetTotals(included) : null,
    report,
    subscriptionReport,
    imageRenders,
    blocks,
    firstActivityDay: earliestDay(sources.map(({ activity }) => ({ daily: activity.dailyActivity, monthly: activity.monthlyActivity }))),
    subscriptionFirstActivityDay: earliestDay(subscriptionSources
      .map(({ activity }) => ({ daily: activity.dailyActivity, monthly: activity.monthlyActivity }))),
    activity,
    last7Days: fleetPeriodActivity(sources, { from: utcDay(dayMs(today) - 6 * DAY_MS), to: today, today })
      .map((day) => ({ ...day, label: new Date(`${day.date}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }) })),
    totalToolCalls: from || to ? null : sources.reduce((sum, source) => sum + (source.activity.totalToolCalls || 0), 0),
    monthly: fleetPeriodMonthly(sources, { from, to, today }, providers),
    transcriptUpdatedAt: localTranscript?.updatedAt || null,
    hourlyActivity: hourly.hourly,
    coverage: {
      range: { from, to },
      classificationGaps: sources.flatMap((source) => classificationGapsFor(source, sourceReports.get(source.instanceId))),
      instanceCount: sources.length, missingInstances, notSyncingInstances, incompleteMonths, subscriptionIncomplete,
      pricingIncomplete: Boolean(report.totals.costIncomplete),
      hourlyIncomplete: hourly.incomplete || missingInstances.length > 0,
      classificationUnreported: peers.filter((entry) => !entry.providerClasses
        && (!optedOut.has(entry.instanceId) || sourceReports.get(entry.instanceId).totals.costIncomplete))
        .map((entry) => entry.name || entry.instanceId),
      blockEventsUnreported: [...(!localBlockProjection ? [localIdentity?.name || 'This instance'] : []),
        ...expectedPeers.filter((entry) => !entry.blockEvents).map((entry) => entry.name || entry.instanceId)],
      transcriptUnreported: expectedPeers.filter((entry) => !entry.claudeCode).map((entry) => entry.name || entry.instanceId),
    },
  };
}

function fleetPeriodMonthly(sources, { from, to, today }, providers) {
  const histories = sources.map(({ activity, transcript, providerClasses }) => indexHistoryByMonth({
    daily: activity.dailyActivity || {},
    monthly: dropPartiallyCoveredMonths(activity.monthlyActivity, from, to),
    transcript: transcript || {},
    providerClasses,
  }));
  const first = earliestDay(histories);
  if (!first) return { instanceCount: sources.length, series: [], history: [] };
  const start = from || first;
  const end = to || today;
  if (start > end) return { instanceCount: sources.length, series: [], history: [] };
  const monthNumber = (day) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
  const firstMonth = monthNumber(start);
  const lastMonth = monthNumber(end);
  // A corrupt or extreme date range must not allocate an unbounded chart.
  if (lastMonth - firstMonth > 1200) return { instanceCount: sources.length, series: [], history: [], rangeTooWide: true };
  const labels = new Map();
  const rows = [];
  for (let value = firstMonth; value <= lastMonth; value++) {
    const year = Math.floor(value / 12);
    const number = (value % 12) + 1;
    const month = `${String(year).padStart(4, '0')}-${String(number).padStart(2, '0')}`;
    const daysInMonth = new Date(Date.UTC(year, number, 0)).getUTCDate();
    const monthStart = `${month}-01`;
    const monthEnd = `${month}-${String(daysInMonth).padStart(2, '0')}`;
    const beginDay = start > monthStart ? start : monthStart;
    const endDay = end < monthEnd ? end : monthEnd;
    const costs = {};
    let tokens = 0;
    for (const history of histories) {
      const usage = instanceMonthlyUsage(history, month, beginDay, endDay, daysInMonth, providers, labels);
      addInto(costs, usage.costs);
      tokens += usage.tokens;
    }
    rows.push({ month, costs, tokens, partial: beginDay !== monthStart || endDay !== monthEnd });
  }
  const { series, values } = stackCosts(rows.map((row) => row.costs), labels);
  return {
    instanceCount: sources.length,
    series,
    history: rows.map((row, index) => ({
      month: row.month,
      estimatedCost: roundCents(values[index].reduce((sum, value) => sum + value, 0)),
      values: values[index].map(roundCents),
      tokens: Math.round(row.tokens),
      partial: row.partial,
    })),
  };
}

// Short windows show days, long windows show months. Rolled-up months clipped
// by the selected range are omitted and separately reported as incomplete.
function fleetPeriodActivity(sources, { from, to, today }) {
  const end = to || today;
  const hasMonthlyBuckets = sources.some(({ activity }) => Object.keys(dropPartiallyCoveredMonths(activity.monthlyActivity, from, to))
    .some((month) => (!from || month >= from.slice(0, 7)) && (!to || month <= to.slice(0, 7))));
  const daily = from && dayMs(end) >= dayMs(from) && dayMs(end) - dayMs(from) <= 31 * DAY_MS && !hasMonthlyBuckets;
  const sessionsIn = (bucket) => Math.max(bucket.sessions || 0,
    Object.values(bucket.byProvider || {}).reduce((sum, provider) => sum + (provider.sessions || 0), 0));
  const counts = new Map();
  const add = (key, bucket) => {
    const current = counts.get(key) || { sessions: 0, messages: 0, tokens: 0 };
    current.sessions += sessionsIn(bucket);
    current.messages += bucket.messages || 0;
    current.tokens += bucket.tokens || 0;
    counts.set(key, current);
  };
  if (daily) {
    for (let ms = dayMs(from); ms <= dayMs(end); ms += DAY_MS) counts.set(utcDay(ms), { sessions: 0, messages: 0, tokens: 0 });
  }
  for (const { activity } of sources) {
    for (const [day, bucket] of Object.entries(activity.dailyActivity || {})) {
      if ((from && day < from) || (to && day > to) || (daily && day > end)) continue;
      const key = daily ? day : day.slice(0, 7);
      add(key, bucket);
    }
    if (!daily) {
      for (const [month, bucket] of Object.entries(dropPartiallyCoveredMonths(activity.monthlyActivity, from, to))) {
        if ((from && month < from.slice(0, 7)) || (to && month > to.slice(0, 7))) continue;
        add(month, bucket);
      }
    }
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, label: daily ? date.slice(5) : date, ...count }));
}
