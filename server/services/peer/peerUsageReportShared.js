/** Resolve fleet report coverage and project per-instance usage into shared cost series. */

import { isPlainObject, POLLUTING_KEYS } from '../../lib/objects.js';
import { familyLabel } from '../../lib/provider/providerFamilies.js';
import { resolveEffectiveCategories } from '../../lib/instanceSyncCategories.js';
import { TOKEN_TIER_FIELDS } from '../../lib/usageFields.js';
import { normalizeProvider } from '../../lib/usageReport.js';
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

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function countDailyKeysByMonth(daily) {
  const counts = new Map();
  for (const key of Object.keys(daily)) {
    if (key.length >= 8 && key[7] === '-') {
      const month = key.slice(0, 7);
      counts.set(month, (counts.get(month) || 0) + 1);
    }
  }
  return counts;
}

/**
 * Pre-index one instance's daily and transcript maps by `YYYY-MM` month so
 * monthly charts can price each peer-month without rescanning full histories.
 */
export function indexHistoryByMonth({ daily = {}, monthly = {}, transcript = {}, providerClasses = undefined }) {
  const dailyByMonth = new Map();
  const dailyKeyCountsByMonth = new Map();
  for (const [day, bucket] of Object.entries(daily)) {
    if (day.length >= 8 && day[7] === '-') {
      const month = day.slice(0, 7);
      dailyKeyCountsByMonth.set(month, (dailyKeyCountsByMonth.get(month) || 0) + 1);
      if (bucket && DAY_KEY_RE.test(day)) {
        let entries = dailyByMonth.get(month);
        if (!entries) {
          entries = [];
          dailyByMonth.set(month, entries);
        }
        entries.push([day, bucket]);
      }
    }
  }
  for (const entries of dailyByMonth.values()) entries.sort(([a], [b]) => a.localeCompare(b));

  const transcriptByMonth = new Map();
  for (const [day, models] of Object.entries(transcript)) {
    if (!models || !DAY_KEY_RE.test(day)) continue;
    const month = day.slice(0, 7);
    let entries = transcriptByMonth.get(month);
    if (!entries) {
      entries = [];
      transcriptByMonth.set(month, entries);
    }
    entries.push([day, models]);
  }
  for (const entries of transcriptByMonth.values()) entries.sort(([a], [b]) => a.localeCompare(b));

  return { daily, monthly, transcript, providerClasses, dailyByMonth, dailyKeyCountsByMonth, transcriptByMonth };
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
  const dailyCountsByMonth = missingDays.size > 0 ? countDailyKeysByMonth(daily) : null;
  const monthShare = new Map();
  const monthSupplement = new Map();
  for (const [month, count] of missingDays) {
    const report = buildUsageReport({}, { monthlyActivity: { [month]: monthly[month] }, providers, providerClasses });
    // Days of the month outside the span still carry their share, so divide by
    // every rolled-up day of the month, not only the `count` in view.
    const [y, m] = month.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const rolledDays = daysInMonth - (dailyCountsByMonth.get(month) || 0);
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
 * True when any normalized provider inside `bucket` has summed `byModel`
 * counters exceeding its provider-level total in any `TOKEN_TIER_FIELDS` field
 * (or carries negative token-tier counts). `buildUsageReport` clamps
 * unattributed gaps (`Math.max(0, provider - models)`) after summing across
 * buckets, so inconsistent days must be priced individually to match per-day
 * summation.
 */
function hasOverattributedModels(bucket) {
  const byProvider = bucket?.byProvider;
  if (!isPlainObject(byProvider)) return false;
  const entries = Object.entries(byProvider);
  if (entries.length === 0) return false;

  const normalizedProviders = new Map();
  for (const [pid, pDay] of entries) {
    if (!isPlainObject(pDay)) continue;
    const { id } = normalizeProvider(pid, pDay.name);
    let acc = normalizedProviders.get(id);
    if (!acc) {
      acc = {
        provider: new Float64Array(TOKEN_TIER_FIELDS.length),
        models: new Float64Array(TOKEN_TIER_FIELDS.length),
      };
      normalizedProviders.set(id, acc);
    }
    for (let i = 0; i < TOKEN_TIER_FIELDS.length; i++) {
      const value = pDay[TOKEN_TIER_FIELDS[i]] || 0;
      if (value < 0) return true;
      acc.provider[i] += value;
    }
    if (isPlainObject(pDay.byModel)) {
      for (const mDay of Object.values(pDay.byModel)) {
        if (!isPlainObject(mDay)) continue;
        for (let i = 0; i < TOKEN_TIER_FIELDS.length; i++) {
          const value = mDay[TOKEN_TIER_FIELDS[i]] || 0;
          if (value < 0) return true;
          acc.models[i] += value;
        }
      }
    }
  }

  for (const acc of normalizedProviders.values()) {
    for (let i = 0; i < TOKEN_TIER_FIELDS.length; i++) {
      if (acc.models[i] > acc.provider[i]) return true;
    }
  }
  return false;
}

function priceActiveDailyBuckets(entries, beginDay, endDay, providers, providerClasses, labels, costs) {
  let tokens = 0;
  const batchable = [];
  for (const [day, bucket] of entries) {
    if (hasOverattributedModels(bucket)) {
      const usage = dailyUsage(
        buildUsageReport({ [day]: bucket }, { from: day, to: day, providers, providerClasses }),
        labels,
        providers,
      );
      addInto(costs, usage.costs);
      tokens += usage.tokens;
    } else {
      batchable.push([day, bucket]);
    }
  }
  if (batchable.length > 0) {
    const usage = dailyUsage(
      buildUsageReport(Object.fromEntries(batchable), { from: beginDay, to: endDay, providers, providerClasses }),
      labels,
      providers,
    );
    addInto(costs, usage.costs);
    tokens += usage.tokens;
  }
  return tokens;
}

/**
 * Aggregate one instance's usage across `[beginDay, endDay]` within `month`.
 * Active daily buckets that need no day-level Claude transcript reconciliation
 * and have consistent provider/model token totals are priced in a single
 * `buildUsageReport` call; over-attributed buckets, days carrying a transcript
 * entry, and rolled-up months containing Claude usage keep exact reconciliation.
 */
export function instanceMonthlyUsage(history, month, beginDay, endDay, daysInMonth, providers, labels) {
  const { daily, monthly, providerClasses, dailyByMonth, dailyKeyCountsByMonth, transcriptByMonth } = history;
  const monthDaily = dailyByMonth.get(month);
  const monthTranscript = transcriptByMonth.get(month);
  const monthBucket = monthly[month];
  if (!monthDaily && !monthTranscript && !monthBucket) return { costs: {}, tokens: 0 };

  const activeInSpan = monthDaily
    ? monthDaily.filter(([day]) => day >= beginDay && day <= endDay)
    : [];
  const spanDaysCount = Number(endDay.slice(8, 10)) - Number(beginDay.slice(8, 10)) + 1;
  const missingCount = spanDaysCount - activeInSpan.length;

  const costs = {};
  let tokens = 0;
  let rollupUsage = null;
  let divisor = 0;

  if (monthBucket && missingCount > 0) {
    const rollupReport = buildUsageReport({}, { monthlyActivity: { [month]: monthBucket }, providers, providerClasses });
    const rolledDays = daysInMonth - (dailyKeyCountsByMonth.get(month) || 0);
    divisor = Math.max(rolledDays, missingCount);
    rollupUsage = dailyUsage(rollupReport, labels, providers);

    // Whole-month rollup reconciliation when the rolled-up month holds Claude usage.
    if (rollupUsage.claudeTokens > 0 || rollupUsage.costs.claude > 0) {
      let extraCost = 0;
      let extraTokens = 0;
      if (monthTranscript) {
        const first = `${month}-01`;
        const last = `${month}-${String(daysInMonth).padStart(2, '0')}`;
        const ledger = monthDaily
          ? dailyUsage(
            buildUsageReport(Object.fromEntries(monthDaily), { from: first, to: last, monthlyActivity: { [month]: monthBucket }, providers, providerClasses }),
            labels,
            providers,
          )
          : rollupUsage;
        const observed = summarizeTranscriptDays(Object.fromEntries(monthTranscript), { from: first, to: last }).totals;
        extraCost = Math.max(0, (observed.rawEstimatedCost ?? observed.estimatedCost ?? 0) - (ledger.costs.claude || 0));
        extraTokens = Math.max(0, (observed.total || 0) - ledger.claudeTokens);
        if (extraCost && !labels.has('claude')) labels.set('claude', familyLabel('claude'));
      }

      addInto(costs, rollupUsage.costs, missingCount / divisor);
      tokens += rollupUsage.tokens * (missingCount / divisor);

      if (activeInSpan.length > 0) {
        tokens += priceActiveDailyBuckets(activeInSpan, beginDay, endDay, providers, providerClasses, labels, costs);
      }

      if (extraCost) costs.claude = (costs.claude || 0) + (extraCost / daysInMonth) * spanDaysCount;
      tokens += (extraTokens / daysInMonth) * spanDaysCount;
      return { costs, tokens };
    }
  }

  const transcriptInSpan = monthTranscript
    ? monthTranscript.filter(([day]) => day >= beginDay && day <= endDay)
    : [];

  if (transcriptInSpan.length === 0) {
    if (activeInSpan.length > 0) {
      tokens += priceActiveDailyBuckets(activeInSpan, beginDay, endDay, providers, providerClasses, labels, costs);
    }
    if (rollupUsage) {
      addInto(costs, rollupUsage.costs, missingCount / divisor);
      tokens += rollupUsage.tokens * (missingCount / divisor);
    }
    return { costs, tokens };
  }

  // Hybrid month: batch non-transcript active days, reconcile transcript days per day.
  const transcriptDays = new Set(transcriptInSpan.map(([day]) => day));
  const batchedActive = activeInSpan.filter(([day]) => !transcriptDays.has(day));
  if (batchedActive.length > 0) {
    tokens += priceActiveDailyBuckets(batchedActive, beginDay, endDay, providers, providerClasses, labels, costs);
  }

  let transcriptMissingCount = 0;
  for (const [day] of transcriptInSpan) {
    if (!daily[day]) transcriptMissingCount += 1;
  }
  const nonTranscriptMissingCount = missingCount - transcriptMissingCount;
  if (rollupUsage && nonTranscriptMissingCount > 0) {
    addInto(costs, rollupUsage.costs, nonTranscriptMissingCount / divisor);
    tokens += rollupUsage.tokens * (nonTranscriptMissingCount / divisor);
  }

  let shareCosts = null;
  if (rollupUsage && transcriptMissingCount > 0) {
    shareCosts = {};
    addInto(shareCosts, rollupUsage.costs, 1 / divisor);
  }

  for (const [day, models] of transcriptInSpan) {
    const usage = daily[day]
      ? dailyUsage(buildUsageReport({ [day]: daily[day] }, { from: day, to: day, providers, providerClasses }), labels, providers)
      : rollupUsage
        ? { costs: shareCosts, tokens: rollupUsage.tokens / divisor, claudeTokens: rollupUsage.claudeTokens / divisor }
        : { costs: {}, tokens: 0, claudeTokens: 0 };
    const transcriptTotals = summarizeTranscriptDays({ [day]: models }).totals;
    addInto(costs, withTranscriptClaude({ ...usage.costs }, transcriptTotals?.rawEstimatedCost ?? transcriptTotals?.estimatedCost, labels));
    tokens += usage.tokens + Math.max(0, (transcriptTotals?.total || 0) - usage.claudeTokens);
  }

  return { costs, tokens };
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
