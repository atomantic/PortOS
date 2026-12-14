/** Resolve fleet report coverage and project per-instance usage into shared cost series. */

import { isPlainObject, POLLUTING_KEYS } from '../../lib/objects.js';
import { familyLabel } from '../../lib/provider/providerFamilies.js';
import { resolveEffectiveCategories } from '../../lib/instanceSyncCategories.js';
import { buildUsageReport } from '../usage/usage.js';
import { isNonBlankStr } from '../../lib/textUtils.js';
import { summarizeTranscriptDays } from '../claudeCodeModelReport.js';

// The billing toggle answers a different question: API-billed peers can still
// participate in usage sync. Only an explicitly disabled peer or its effective
// usage category removes the expectation of a fresh report. A forwarded digest
// with no local peer configuration remains an expected source.
export async function usageParticipation() {
  const { loadData } = await import('../instanceIdentity.js');
  const configured = (await loadData()).peers || [];
  const participating = configured.filter((peer) => peer.enabled !== false && resolveEffectiveCategories(peer).usage);
  const notParticipating = configured.filter((peer) => peer.enabled === false || !resolveEffectiveCategories(peer).usage);
  // A newly added peer can have no ID until its first probe. Never let one
  // such opt-out suppress a different unprobed peer or a forwarded snapshot.
  // Several configured routes can also name one instance: any active route
  // means that instance is expected to report.
  const activeIds = new Set(participating.map((peer) => peer.instanceId).filter(isNonBlankStr));
  const optedOut = new Set(notParticipating.map((peer) => peer.instanceId).filter((id) => isNonBlankStr(id) && !activeIds.has(id)));
  return { participating, notParticipating, optedOut };
}

export const peerLabel = (peer) => peer.name || peer.host || peer.instanceId || 'Unnamed instance';

export function distinctPeerInstances(peers) {
  const seen = new Set();
  return peers.filter((peer) => {
    if (!isNonBlankStr(peer.instanceId)) return true;
    if (seen.has(peer.instanceId)) return false;
    seen.add(peer.instanceId);
    return true;
  });
}

// Diagnostics use the exact per-origin report rows, never another machine's config.
export function classificationGapsFor(source, report) {
  return report.providers.filter((row) => row.classificationKnown === false
    && (row.observations?.from || row.observations?.hasUndatedUsage)).map((row) => ({
    instanceId: source.instanceId, instanceName: source.name || source.instanceId,
    self: source.isSelf, capturedAt: source.capturedAt || null,
    providerId: row.id, providerName: row.name,
    models: row.models.map((model) => model.model).sort(),
    tokens: reportTokens(row), sessions: row.sessions,
    ...row.observations,
    reason: row.id === 'legacy' ? 'legacy-unattributed'
      : source.providerClasses == null ? 'classification-not-reported' : 'provider-not-configured',
  }));
}

export const DAY_MS = 86_400_000;
export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
export const dayMs = (day) => Date.parse(`${day}T00:00:00Z`);

// Stacked groups beyond this many fold into "Other" so the legend stays short.
const MAX_COST_GROUPS = 5;
const OTHER_GROUP = 'other';

/**
 * A report's cost split by plan: a provider row belongs to its subscription
 * family when it has one (a peer's provider may not be configured here, so the
 * id is tried too), else it stands alone under its own name.
 */
function reportFamily(row) {
  return row.classificationKnown === false ? null : row.family;
}

function costByGroup(report, labels, providers) {
  const out = {};
  for (const row of report.providers) {
    const cost = row.rawEstimatedCost ?? row.estimatedCost;
    if (!(cost > 0)) continue;
    const family = reportFamily(row, providers);
    const key = family || `provider:${row.id}`;
    if (!labels.has(key)) labels.set(key, family ? familyLabel(family) : row.name || row.id);
    out[key] = (out[key] || 0) + cost;
  }
  return out;
}

export const addInto = (target, source, scale = 1) => {
  if (!isPlainObject(source)) return;
  for (const [key, cost] of Object.entries(source)) {
    if (POLLUTING_KEYS.has(key)) continue;
    target[key] = (Object.hasOwn(target, key) && typeof target[key] === 'number' ? target[key] : 0) + cost * scale;
  }
};

const reportTokens = (row) => row.tokensIn + row.tokensOut + row.cacheReadTokens + row.cacheWriteTokens;

function dailyUsage(report, labels, providers) {
  return {
    costs: costByGroup(report, labels, providers),
    tokens: reportTokens(report.totals),
    claudeTokens: report.providers.reduce((sum, row) => sum + (reportFamily(row, providers) === 'claude' ? reportTokens(row) : 0), 0),
  };
}

/**
 * Estimated API cost per day for one instance over `span`, split by plan, each
 * day priced on its own through the same `buildUsageReport` as the cost report
 * so the series and the headline agree.
 *
 * Old days survive only as month buckets (a peer's digest rolls up after 120
 * days, this machine's history after 400), so a month bucket's cost is spread
 * evenly over that month's days that no longer have a day bucket. The month's
 * total is exact; its shape within the month is not.
 *
 * Claude Code use outside PortOS also comes from the instance's transcript
 * history (see `withTranscriptClaude`).
 */
export function instanceDailyUsage({ daily = {}, monthly = {}, transcript = {}, providerClasses = undefined }, span, providers, labels) {
  const missingDays = new Map();
  for (const day of span) {
    const month = day.slice(0, 7);
    if (!daily[day] && monthly[month]) missingDays.set(month, (missingDays.get(month) || 0) + 1);
  }
  const monthShare = new Map();
  const monthSupplement = new Map();
  for (const [month, count] of missingDays) {
    const report = buildUsageReport({}, { monthlyActivity: { [month]: monthly[month] }, providers, providerClasses });
    // Days of the month outside the span still carry their share, so divide by
    // every rolled-up day of the month, not only the `count` in view.
    const [y, m] = month.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const rolledDays = daysInMonth - Object.keys(daily).filter((d) => d.startsWith(`${month}-`)).length;
    const divisor = Math.max(rolledDays, count);
    const usage = dailyUsage(report, labels, providers);
    const costs = {};
    addInto(costs, usage.costs, 1 / divisor);
    monthShare.set(month, { costs, tokens: usage.tokens / divisor, claudeTokens: usage.claudeTokens / divisor });
    // A rollup containing only other providers cannot overlap Claude
    // transcripts; preserve their exact day instead of spreading them.
    if (!(usage.claudeTokens > 0) && !(usage.costs.claude > 0)) continue;
    // The rollup no longer says which day contained a run. Compare its full
    // month with transcripts before spreading any excess, or a transcript on
    // one day would be added to the same rollup spread over the other days.
    const first = `${month}-01`;
    const last = utcDay(dayMs(first) + (daysInMonth - 1) * DAY_MS);
    const ledger = dailyUsage(buildUsageReport(daily, { from: first, to: last, monthlyActivity: { [month]: monthly[month] }, providers, providerClasses }), labels, providers);
    const observed = summarizeTranscriptDays(transcript, { from: first, to: last }).totals;
    const extraCost = Math.max(0, (observed.rawEstimatedCost ?? observed.estimatedCost ?? 0) - (ledger.costs.claude || 0));
    const extraTokens = Math.max(0, (observed.total || 0) - ledger.claudeTokens);
    if (extraCost && !labels.has('claude')) labels.set('claude', familyLabel('claude'));
    monthSupplement.set(month, { cost: extraCost / daysInMonth, tokens: extraTokens / daysInMonth });
  }
  return span.map((day) => {
    const usage = daily[day]
      ? dailyUsage(buildUsageReport({ [day]: daily[day] }, { from: day, to: day, providers, providerClasses }), labels, providers)
      : monthShare.get(day.slice(0, 7)) || { costs: {}, tokens: 0, claudeTokens: 0 };
    const supplement = monthSupplement.get(day.slice(0, 7));
    if (supplement) {
      const costs = { ...usage.costs };
      if (supplement.cost) costs.claude = (costs.claude || 0) + supplement.cost;
      return { costs, tokens: usage.tokens + supplement.tokens };
    }
    const transcriptTotals = transcript[day] && summarizeTranscriptDays({ [day]: transcript[day] }).totals;
    return {
      costs: withTranscriptClaude({ ...usage.costs }, transcriptTotals?.rawEstimatedCost ?? transcriptTotals?.estimatedCost, labels),
      // Transcript sessions overlap the Claude ledger; reconcile tokens by the
      // same per-day maximum as cost, retaining every other provider's tokens.
      tokens: usage.tokens + Math.max(0, (transcriptTotals?.total || 0) - usage.claudeTokens),
    };
  });
}

/**
 * The Claude Code CLI's own transcripts count every session on the machine —
 * the terminal, the desktop app's Code tab, AND the runs PortOS spawned. The
 * ledger holds PortOS runs (with native history overlaid where the store
 * covers it, see nativeUsageOverlay.js), so each can be a partial view of the
 * same spend. Day-level history uses the larger value; a rolled-up month is
 * reconciled over that whole month.
 */
function withTranscriptClaude(costs, transcriptCost, labels) {
  if ((transcriptCost || 0) > (costs.claude || 0)) {
    if (!labels.has('claude')) labels.set('claude', familyLabel('claude'));
    costs.claude = transcriptCost;
  }
  return costs;
}

export function earliestDay(sources) {
  let earliest = null;
  for (const { daily, monthly, transcript } of sources) {
    for (const day of [...Object.keys(daily || {}), ...Object.keys(transcript || {})]) if (!earliest || day < earliest) earliest = day;
    for (const month of Object.keys(monthly || {})) if (!earliest || `${month}-01` < earliest) earliest = `${month}-01`;
  }
  return earliest;
}

export function stackCosts(rows, labels) {
  const totals = {};
  for (const costs of rows) addInto(totals, costs);
  const ranked = Object.keys(totals).sort((x, y) => totals[y] - totals[x]);
  const kept = ranked.length > MAX_COST_GROUPS ? ranked.slice(0, MAX_COST_GROUPS - 1) : ranked;
  const groupOf = new Map(ranked.map((key) => [key, kept.includes(key) ? key : OTHER_GROUP]));
  const series = kept.map((key) => ({ key, label: labels.get(key) }));
  if (kept.length < ranked.length) series.push({ key: OTHER_GROUP, label: 'Other' });
  const slot = new Map(series.map((g, i) => [g.key, i]));
  const values = rows.map((costs) => {
    const row = new Array(series.length).fill(0);
    for (const [key, cost] of Object.entries(costs)) row[slot.get(groupOf.get(key))] += cost;
    return row;
  });
  return { series, values };
}
