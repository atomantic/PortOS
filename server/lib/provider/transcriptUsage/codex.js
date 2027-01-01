/** Parse Codex rollout transcripts and attribute cumulative token counts to service tiers. */

import { emptySpeed, emptyTotals, inWindow, num, parseJsonLines, toEpoch, UNKNOWN_MODEL } from './core.js';

const SPEED_TOKEN_FIELDS = ['messages', 'tokensIn', 'tokensOut', 'cacheReadTokens', 'cacheWriteTokens'];

/**
 * Codex `service_tier` as a billing class. `priority` was renamed Fast on
 * 2026-07-30; both are Fast. `ultra` / `ultrafast` are Ultrafast. Anything
 * else (default, flex, missing, unknown) stays standard — an unknown tier
 * must not grow a premium.
 * @param {unknown} value
 * @returns {'fast'|'ultrafast'|'standard'}
 */
export function codexServiceTier(value) {
  const tier = String(value || '').trim().toLowerCase();
  if (tier === 'priority' || tier === 'fast') return 'fast';
  if (tier === 'ultrafast' || tier === 'ultra') return 'ultrafast';
  return 'standard';
}

/** Billable buckets of one cumulative Codex total, cache tiers split out. */
function codexUsageFromTotal(total) {
  const cachedIn = num(total?.cached_input_tokens);
  const cacheWrite = num(total?.cache_write_input_tokens);
  const totalIn = num(total?.input_tokens);
  return {
    tokensIn: Math.max(0, totalIn - cachedIn - cacheWrite),
    tokensOut: num(total?.output_tokens),
    cacheReadTokens: cachedIn,
    cacheWriteTokens: cacheWrite,
  };
}

/**
 * Incremental buckets between two cumulative totals. Each counter is clamped
 * at zero on its own, matching the endpoint delta this parser has always used,
 * so a backwards counter cannot mint tokens.
 */
function codexDelta(later, earlier) {
  const delta = (key) => Math.max(0, num(later?.[key]) - num(earlier?.[key]));
  const cachedIn = delta('cached_input_tokens');
  const cacheWrite = delta('cache_write_input_tokens');
  const totalIn = delta('input_tokens');
  return {
    tokensIn: Math.max(0, totalIn - cachedIn - cacheWrite),
    tokensOut: delta('output_tokens'),
    cacheReadTokens: cachedIn,
    cacheWriteTokens: cacheWrite,
  };
}

function addSpeed(target, tier, delta) {
  if (tier !== 'fast' && tier !== 'ultrafast') return;
  target[`${tier}TokensIn`] += delta.tokensIn || 0;
  target[`${tier}TokensOut`] += delta.tokensOut || 0;
  target[`${tier}CacheReadTokens`] += delta.cacheReadTokens || 0;
  target[`${tier}CacheWriteTokens`] += delta.cacheWriteTokens || 0;
}

function codexWentBackwards(later, earlier) {
  if (!earlier) return false;
  return ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens']
    .some((key) => num(later?.[key]) < num(earlier?.[key]));
}

/**
 * Attribute each monotonic increment to the tier in effect at that snapshot.
 * A cumulative reset (a fork's total dropping) cannot be split that way, so
 * the whole endpoint delta is charged to the last snapshot's tier instead.
 */
function attributeCodexSpeed(snapshots, baselineTotal) {
  const speed = emptySpeed();
  if (!snapshots.length) return speed;
  let previous = baselineTotal;
  let monotonic = true;
  for (const snap of snapshots) {
    if (codexWentBackwards(snap.total, previous)) monotonic = false;
    addSpeed(speed, snap.tier, codexDelta(snap.total, previous));
    previous = snap.total;
  }
  if (!monotonic) {
    const cleared = emptySpeed();
    addSpeed(cleared, snapshots.at(-1).tier, codexDelta(snapshots.at(-1).total, baselineTotal));
    return cleared;
  }
  return speed;
}

function codexSnapshotCovered(usage, messages, billed) {
  if (!billed || typeof billed !== 'object') return false;
  const values = { messages, ...usage };
  let constrained = false;
  for (const field of SPEED_TOKEN_FIELDS) {
    if (typeof billed[field] !== 'number') continue;
    constrained = true;
    if ((values[field] || 0) > billed[field]) return false;
  }
  return constrained;
}

const CODEX_USAGE_FIELDS = ['tokensIn', 'tokensOut', 'cacheReadTokens', 'cacheWriteTokens'];

/**
 * Split cumulative increments at a billed ceiling. A numeric ceiling clips
 * that field, including when the ceiling falls between two snapshots. A
 * missing field does not clip: increments through the last fully covered
 * snapshot stay covered, and later increments stay pending. Returns null
 * when a cumulative reset makes the split ambiguous; the caller then uses
 * the endpoint fallback.
 */
function splitCodexSpeed(snapshots, billed, frontierIndex, usageDayOf) {
  const covered = emptySpeed();
  const pending = emptySpeed();
  const coveredDays = new Map();
  let previous = null;
  const seen = Object.fromEntries(CODEX_USAGE_FIELDS.map((field) => [field, 0]));
  for (let index = 0; index < snapshots.length; index += 1) {
    const snap = snapshots[index];
    if (codexWentBackwards(snap.total, previous)) return null;
    const delta = codexDelta(snap.total, previous);
    const under = {};
    const over = {};
    for (const field of CODEX_USAGE_FIELDS) {
      const amount = delta[field] || 0;
      const start = seen[field];
      const end = start + amount;
      seen[field] = end;
      if (typeof billed?.[field] === 'number') {
        const cap = billed[field];
        const underAmount = Math.max(0, Math.min(end, cap) - Math.min(start, cap));
        under[field] = underAmount;
        over[field] = amount - underAmount;
      } else if (frontierIndex >= 0 && index <= frontierIndex) {
        under[field] = amount;
        over[field] = 0;
      } else {
        under[field] = 0;
        over[field] = amount;
      }
    }
    addSpeed(covered, snap.tier, under);
    addSpeed(pending, snap.tier, over);
    const day = typeof snap.timestamp === 'string' ? snap.timestamp.slice(0, 10) : '';
    if ((snap.tier === 'fast' || snap.tier === 'ultrafast')
      && /^\d{4}-\d{2}-\d{2}$/.test(day)
      && CODEX_USAGE_FIELDS.some((field) => under[field])) {
      const usageDay = usageDayOf?.(snap.ts);
      const key = `${day}|${usageDay ?? ''}`;
      const bucket = coveredDays.get(key) || { day, ...(usageDay && { usageDay }), ...emptySpeed() };
      addSpeed(bucket, snap.tier, under);
      coveredDays.set(key, bucket);
    }
    previous = snap.total;
  }
  return { covered, pending, coveredDays };
}

function speedAfterCodexFrontier(snapshots, frontierIndex, billed) {
  if (frontierIndex >= 0) return attributeCodexSpeed(snapshots.slice(frontierIndex + 1), snapshots[frontierIndex].total);
  if (!billed) return attributeCodexSpeed(snapshots, null);
  const speed = emptySpeed();
  if (!snapshots.length) return speed;
  const first = snapshots[0];
  const floor = {
    tokensIn: billed.tokensIn || 0,
    tokensOut: billed.tokensOut || 0,
    cacheReadTokens: billed.cacheReadTokens || 0,
    cacheWriteTokens: billed.cacheWriteTokens || 0,
  };
  const uncovered = codexDelta(first.total, null);
  addSpeed(speed, first.tier, {
    tokensIn: Math.max(0, uncovered.tokensIn - floor.tokensIn),
    tokensOut: Math.max(0, uncovered.tokensOut - floor.tokensOut),
    cacheReadTokens: Math.max(0, uncovered.cacheReadTokens - floor.cacheReadTokens),
    cacheWriteTokens: Math.max(0, uncovered.cacheWriteTokens - floor.cacheWriteTokens),
  });
  const rest = attributeCodexSpeed(snapshots.slice(1), first.total);
  for (const field of Object.keys(speed)) speed[field] += rest[field] || 0;
  return speed;
}

/**
 * Parse a Codex rollout transcript.
 *
 * **`total_token_usage` is cumulative, and its events repeat.** Every
 * `event_msg`/`token_count` line restates the running total for the whole
 * session, and consecutive lines commonly repeat an unchanged total. So
 * neither summing `total_token_usage` (which would multiply the session by its
 * event count) nor summing `last_token_usage` (which double-counts, because a
 * repeated event repeats its `last` block too) is correct. We take the LAST
 * total in range — the cumulative figure already is the session sum.
 *
 * Fast and Ultrafast are subsets of that delta. `thread_settings_applied`
 * (`service_tier`, or `thread_settings.service_tier` on a raw line) applies
 * to counts after it; a count that straddles a switch is attributed to the
 * tier at the count's timestamp, not split. `billedBaseline` (ignored when
 * `from` is set) makes the returned speed only the growth past that token
 * ceiling, including when the ceiling falls between two snapshots, so a
 * high-water reconcile does not re-bill speed already inside the base it
 * subtracts. `includeCoveredSpeed` reports that already-billed speed, by UTC
 * day, for a historical repair; it is not part of the billable delta. With
 * `usageDayOf(ms)` each UTC day is also split by the usage day it returns.
 *
 * `input_tokens` is the *total* input including the cached portion, so the
 * uncached input we bill at the standard rate is `input - cached`, with
 * `cached` priced at the provider's cached-input rate. A few 0.145-era CLIs
 * also wrote `cache_write_input_tokens`, another part of `input_tokens` that
 * does not overlap the cached read, so it moves to the cache-write tier
 * (absent elsewhere, so 0). `reasoning_output_tokens`
 * is a subset of `output_tokens` (already billed as output), not an addition.
 *
 * When a window is supplied and no in-range event exists but earlier events do,
 * the delta from the last pre-window total is used, so a rollout spanning two
 * PortOS runs attributes each run only its own increment.
 *
 * @param {string|object[]} jsonlText raw file contents (may end mid-line), or already-parsed records
 * @param {{ from?: number|null, to?: number|null, billedBaseline?: object|null, includeCoveredSpeed?: boolean, usageDayOf?: (ms: number) => string }} [window]
 * @returns {{ sessionId: string|null, cwd: string|null, model: string|null,
 *   models: string[], messages: number, tokensIn: number, tokensOut: number,
 *   cacheReadTokens: number, cacheWriteTokens: number,
 *   firstTs: string|null, lastTs: string|null }}
 */
export function parseCodexRollout(jsonlText, { from = null, to = null, billedBaseline = null, includeCoveredSpeed = false, usageDayOf = null } = {}) {
  let sessionId = null;
  let cwd = null;
  let model = null;
  let messages = 0;
  let firstTs = null;
  let lastTs = null;
  let tier = 'standard';
  // The last cumulative total before the window. Speed increments inside the
  // window are measured from it; the endpoint token delta is too.
  let baseline = null;
  const snapshots = [];

  for (const entry of parseJsonLines(jsonlText)) {
    const payload = entry.payload;
    if (entry.type === 'session_meta' && payload && typeof payload === 'object') {
      if (typeof payload.id === 'string') sessionId ??= payload.id;
      if (typeof payload.cwd === 'string') cwd ??= payload.cwd;
      if (typeof payload.model === 'string') model ??= payload.model;
      continue;
    }
    // The model can also arrive on a per-turn context record.
    if (entry.type === 'turn_context' && typeof payload?.model === 'string') {
      model ??= payload.model;
    }
    if (payload?.type === 'thread_settings_applied') {
      // Applies to subsequent counts. A settings event after a count does not
      // reclassify that count, including when they share a timestamp.
      tier = codexServiceTier(payload.service_tier ?? payload.thread_settings?.service_tier);
      continue;
    }
    // Count assistant messages only inside the window, the same way the token
    // totals below are windowed. A rollout can span several PortOS runs, so
    // counting every `agent_message` in the file would hand each later run the
    // earlier runs' message counts while its tokens are correctly a delta.
    if (payload?.type === 'agent_message') {
      if (inWindow(toEpoch(entry.timestamp), from, to)) messages += 1;
      continue;
    }
    if (payload?.type !== 'token_count') continue;

    const total = payload.info?.total_token_usage;
    if (!total || typeof total !== 'object') continue;

    const ts = toEpoch(entry.timestamp);
    // A token_count line with no readable timestamp can't be placed relative
    // to the window — exclude it whenever a bound is supplied, the same way
    // `inWindow` excludes a timestamp-less message elsewhere in this file.
    // Falling through to `latest = total` here (this snapshot's old bug) would
    // fold a snapshot from outside the run's window into it regardless of
    // `from`/`to`, inflating (or double-billing, on an overlapping run) that
    // run's cumulative-usage delta.
    if (ts == null) {
      if (from != null || to != null) continue;
      snapshots.push({ total, ts: null, timestamp: null, tier, messages });
      continue;
    }
    if (from != null && ts < from) {
      baseline = total; // pre-window state — subtract it below
      continue;
    }
    if (to != null && ts > to) continue;

    snapshots.push({ total, ts, timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : null, tier, messages });
    if (typeof entry.timestamp === 'string' && entry.timestamp) {
      if (!firstTs || entry.timestamp < firstTs) firstTs = entry.timestamp;
      if (!lastTs || entry.timestamp > lastTs) lastTs = entry.timestamp;
    }
  }

  const latest = snapshots.at(-1)?.total ?? null;
  if (!latest) {
    return { sessionId, cwd, model, models: model ? [model] : [], byModel: {}, ...emptyTotals(), ...emptySpeed(), firstTs, lastTs };
  }

  // A timestamp window owns the delta. The high-water frontier applies only
  // to an absolute read, where the caller subtracts base tokens itself.
  const useFrontier = from == null && billedBaseline && typeof billedBaseline === 'object';
  let frontierIndex = -1;
  if (useFrontier) {
    snapshots.forEach((snap, index) => {
      if (codexSnapshotCovered(codexUsageFromTotal(snap.total), snap.messages, billedBaseline)) frontierIndex = index;
    });
  }
  const split = useFrontier ? splitCodexSpeed(snapshots, billedBaseline, frontierIndex, usageDayOf) : null;
  const speed = split
    ? split.pending
    : (useFrontier
      ? speedAfterCodexFrontier(snapshots, frontierIndex, billedBaseline)
      : attributeCodexSpeed(snapshots, baseline));

  const endpoint = codexDelta(latest, baseline);
  const bounded = from != null || to != null;
  const totals = {
    // Codex reports no per-message split, so an UNBOUNDED read of a rollout that
    // produced tokens counts as one exchange. A BOUNDED read must keep a genuine
    // zero: a rollout whose only `agent_message` predates this run's window has
    // an in-window token delta but no in-window message, and synthesizing one
    // there would inflate the message count of every later overlapping run.
    messages: bounded ? messages : (messages || 1),
    // `input_tokens` INCLUDES the cached portion — split it so each tier is
    // priced at its own rate instead of billing cache reads as fresh input.
    ...endpoint,
    ...speed,
  };

  const result = {
    sessionId,
    cwd,
    model,
    models: model ? [model] : [],
    // This reader bills the whole delta to the rollout's first model. The native
    // history, which the Usage page reads, splits by call when a turn_context
    // changes the model. The delta is mirrored into `byModel` for shape
    // parity with the Claude parser so callers need no per-family branch. A
    // model-less rollout (no session_meta.model, no turn_context.model) still
    // gets its own UNKNOWN_MODEL bucket rather than an empty byModel — an
    // empty map here made readMeasuredUsage's fold() drop this rollout's
    // tokens entirely whenever a run's window also picked up a NAMED-model
    // rollout: reconcileRunUsage's `perModel.length > 0` branch only bills
    // from byModel, so a model-less rollout invisible to it billed nothing.
    byModel: { [model || UNKNOWN_MODEL]: { ...totals } },
    ...totals,
    firstTs,
    lastTs,
  };
  if (includeCoveredSpeed) {
    const coveredIndex = useFrontier ? frontierIndex : snapshots.length - 1;
    result.coveredSpeed = split
      ? split.covered
      : (coveredIndex >= 0
        ? attributeCodexSpeed(snapshots.slice(0, coveredIndex + 1), null)
        : emptySpeed());
    result.coveredSpeedDays = split ? [...split.coveredDays.values()] : [];
    result.frontierTs = coveredIndex >= 0 ? snapshots[coveredIndex].timestamp : null;
  }
  return result;
}
