/**
 * Parsers for the per-message token counts the coding CLIs already write to disk.
 *
 * PortOS's own accounting (`services/usage/usage.js`) can only *estimate* tokens — output from captured
 * stdout (a repainted screen for TUI providers) and input from the initial prompt length, which misses
 * the per-turn context replay and prompt-cache traffic that dominate real API cost. These files are
 * ground truth, cost 0 tokens to read, and are written by the CLI itself:
 *
 *   Claude Code — ~/.claude/projects/<cwd-slug>/<session>.jsonl
 *     One JSON object per line. Assistant lines carry
 *     `message.usage = { input_tokens, cache_creation_input_tokens,
 *     cache_read_input_tokens, output_tokens }` plus `message.model`; most
 *     lines also carry `cwd`, `sessionId`, and `timestamp`.
 *
 *   Codex — ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl
 *     Line 1 is a `session_meta` payload with `id`/`cwd`/`cli_version`. Later
 *     `event_msg`/`token_count` lines carry a CUMULATIVE `total_token_usage`
 *     plus the per-turn `last_token_usage`.
 *
 *   Kimi Code — ~/.kimi-code/sessions/wd_.../session_.../agents/<id>/wire.jsonl
 *     Indexed by the global ~/.kimi-code/session_index.jsonl. `usage.record`
 *     lines carry real per-call billed usage as a discrete delta — see the
 *     section below for the full shape and how it was confirmed.
 *
 * Both formats have a de-duplication hazard that makes naive summing wrong by
 * a large factor, documented at each parser. Both parsers are pure (text in,
 * totals out), tolerant of truncated trailing lines (a session still being
 * written), and ignore unknown fields so a CLI update can't break them.
 */

import { createReadStream } from 'fs';
import { createInterface } from 'readline';
import { GROK_LONG_CONTEXT_PROMPT_TOKENS } from '../modelPricing.js';

/**
 * Slugify a working directory the way Claude Code names its project folder:
 * every `/` and `.` becomes `-`. An absolute POSIX path therefore keeps its
 * leading `-` (`/Users/x/repo` → `-Users-x-repo`), which is what the CLI does.
 * @param {string} cwd
 * @returns {string}
 */
export function claudeProjectSlug(cwd) {
  return String(cwd || '').replace(/[/.]/g, '-');
}

/**
 * Parse newline-delimited JSON, skipping blank lines and any line that doesn't
 * parse. A partially-flushed final line is the common case for a session still
 * being appended to, so an unparseable line is normal input, not an error.
 * Already-parsed entries pass straight through, so a caller that windows one
 * file several times parses it once.
 * @param {string|object[]} text
 * @returns {object[]}
 */
export function parseJsonLines(text) {
  if (Array.isArray(text)) return text;
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // A truncated mid-write line is expected — skip it rather than throw.
    // (JSON.parse has no non-throwing form, so this try/catch is the parse.)
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {
      continue;
    }
  }
  return out;
}

const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/**
 * `byModel` key for a billable message whose line names no model. Callers price
 * from `byModel`, so these tokens need a bucket of their own or they vanish from
 * the recorded total; a caller that sees this key prices it at the provider's
 * default rate (`resolveModelRates(providerId, null)`).
 */
export const UNKNOWN_MODEL = '(unknown model)';

/**
 * Stable identity for an assistant line that carries NO `message.id` and no
 * `uuid`. Derived from the fields that describe the billable event — its
 * timestamp, request id, model, and token counts — so the key survives any
 * reordering of the file. A POSITIONAL key does not: prepending or inserting a
 * line shifts every index after it, the shifted key reads as unclaimed, and the
 * cross-run double-bill reopens (measured: 100 billed for 70 after a prepend).
 */
function contentKey(entry, usage) {
  return [
    entry.timestamp || '',
    entry.requestId || '',
    entry.message?.model || '',
    num(usage.input_tokens),
    num(usage.output_tokens),
    num(usage.cache_read_input_tokens),
    num(usage.cache_creation_input_tokens)
  ].join('|');
}

const emptyTotals = () => ({
  messages: 0,
  tokensIn: 0,
  tokensOut: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0
});

/** ISO timestamp → epoch ms, or null when absent/unparseable. */
const toEpoch = (value) => {
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
};

/**
 * True when `ts` falls inside `[from, to]`. A null bound is open.
 *
 * A message with NO readable timestamp is EXCLUDED whenever a bound is supplied.
 * Counting it would be worse than dropping it: a bounded window means the caller
 * is attributing one run's share of a possibly long-lived session, and a
 * timestamp-less line can't be placed in any run — so accepting it hands the same
 * tokens to every run that ever reads this file, turning one unparseable line
 * into permanent double-billing on every completion. With no bounds at all
 * (a whole-file read) there is nothing to double-count against, so it's kept.
 */
const inWindow = (ts, from, to) => {
  if (ts == null) return from == null && to == null;
  if (from != null && ts < from) return false;
  if (to != null && ts > to) return false;
  return true;
};

/**
 * Incremental fold behind `parseClaudeTranscript` and `parseClaudeTranscriptLines`:
 * `add(entry)` per parsed line, `finish()` for the result. Keeping one fold is what
 * keeps the counted keys identical between the string and streaming callers.
 * `onCount(key)` fires synchronously as each key is counted.
 * See `parseClaudeTranscript` for the dedupe contract.
 */
export function createClaudeTranscriptFold({ from = null, to = null, exclude = null, onCount = null } = {}) {
  const totals = emptyTotals();
  const seen = new Set();
  const modelCounts = new Map();
  // Per-model token buckets, so a session that switched models mid-run
  // (`/model`, or a fallback) can be priced at each model's own rate instead of
  // billing the whole aggregate at whichever model happened to run most.
  const byModel = new Map();
  let sessionId = null;
  let cwd = null;
  let firstTs = null;
  let lastTs = null;

  // Occurrence counter per content key, so two genuinely distinct lines with
  // identical content still get distinct keys (see `dedupeKey` below).
  const contentSeen = new Map();

  const add = (entry) => {
    if (!sessionId && typeof entry.sessionId === 'string') sessionId = entry.sessionId;
    if (!cwd && typeof entry.cwd === 'string') cwd = entry.cwd;

    const usage = entry.type === 'assistant' ? entry.message?.usage : null;
    if (!usage || typeof usage !== 'object') return;

    const ts = toEpoch(entry.timestamp);
    if (!inWindow(ts, from, to)) return;

    // One response spans multiple lines with identical usage — count it once.
    //
    // EVERY counted line needs a key, including one carrying neither
    // `message.id` nor `uuid`: a keyless line is invisible to the cross-run claim
    // ledger, so two overlapping runs each bill it (measured: 100 billed for 50
    // reported). The fallback is derived from the line's CONTENT, not its
    // position: a positional key shifts if anything is ever prepended or
    // inserted, which re-opens the double-bill (measured: 100 billed for 70 after
    // a prepend). Content is stable under any reordering, and the `@` prefix
    // can't collide with a real id. The trailing `#<occurrence>` is only a
    // tiebreaker so two genuinely distinct lines with identical content don't
    // collapse into one — it is not part of the identity.
    let dedupeKey = entry.message?.id || entry.uuid;
    if (!dedupeKey) {
      const content = contentKey(entry, usage);
      // Nth occurrence of this exact content within this file — deterministic and
      // unaffected by lines added elsewhere.
      const occurrence = contentSeen.get(content) ?? 0;
      contentSeen.set(content, occurrence + 1);
      dedupeKey = `@${content}#${occurrence}`;
    }
    if (seen.has(dedupeKey)) return;
    // Already billed to another run whose window also covers this message —
    // skip it so overlapping runs can't each claim the same tokens.
    if (exclude?.has(dedupeKey)) return;
    seen.add(dedupeKey);
    // Lets a streaming caller claim the key in the same synchronous step as the
    // `exclude` check, so a concurrent read cannot slip between them.
    onCount?.(dedupeKey);

    totals.messages += 1;
    totals.tokensIn += num(usage.input_tokens);
    totals.tokensOut += num(usage.output_tokens);
    totals.cacheReadTokens += num(usage.cache_read_input_tokens);
    totals.cacheWriteTokens += num(usage.cache_creation_input_tokens);

    const model = typeof entry.message?.model === 'string' ? entry.message.model : null;
    if (model) modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
    // Bucket EVERY billable message, including one whose line carries no
    // `message.model` — callers price from `byModel`, so leaving an unnamed
    // message out of it would silently drop its tokens from the recorded total
    // (measured: 500 output tokens lost on a two-message fixture). The
    // UNKNOWN_MODEL key keeps them attributable at the provider's default rate.
    const bucketKey = model ?? UNKNOWN_MODEL;
    if (!byModel.has(bucketKey)) byModel.set(bucketKey, emptyTotals());
    const bucket = byModel.get(bucketKey);
    bucket.messages += 1;
    bucket.tokensIn += num(usage.input_tokens);
    bucket.tokensOut += num(usage.output_tokens);
    bucket.cacheReadTokens += num(usage.cache_read_input_tokens);
    bucket.cacheWriteTokens += num(usage.cache_creation_input_tokens);

    if (typeof entry.timestamp === 'string' && entry.timestamp) {
      if (!firstTs || entry.timestamp < firstTs) firstTs = entry.timestamp;
      if (!lastTs || entry.timestamp > lastTs) lastTs = entry.timestamp;
    }
  };

  const finish = () => {
    // A session can switch models mid-run (/model, or a fallback). Report every
    // model seen, plus the most-used one as the single `model` attribution — and
    // `byModel`, so a caller can price each model's own tokens at its own rate
    // rather than billing the whole aggregate at the majority model.
    const models = [...modelCounts.keys()];
    const model = models.length
      ? [...modelCounts.entries()].sort((a, b) => b[1] - a[1])[0][0]
      : null;

    return {
      sessionId,
      cwd,
      model,
      models,
      byModel: Object.fromEntries(byModel),
      // The message keys this call counted — the caller claims them so a later,
      // overlapping run can pass them back as `exclude` instead of re-billing.
      countedKeys: [...seen],
      ...totals,
      firstTs,
      lastTs
    };
  };

  return { add, finish };
}

/**
 * Parse a Claude Code session transcript.
 *
 * **De-duplication is load-bearing.** One API response is written to the
 * transcript as SEVERAL lines that share the same `message.id`, `requestId`,
 * and an identical `message.usage` — the CLI re-emits the assistant record as
 * it streams/annotates content blocks. On a measured session, 1,734 assistant
 * lines represented only 740 distinct responses, so summing per line inflates
 * every token count (and therefore the cost) by ~2.3×. We count each
 * `message.id` exactly once. Lines with no id fall back to their own `uuid`
 * so they still count once rather than being dropped.
 *
 * Sub-agent (`isSidechain`) messages ARE counted: their tokens are billed to
 * the same account, and PortOS records one run per parent invocation.
 *
 * @param {string} jsonlText raw file contents (may end mid-line)
 * @param {{ from?: number|null, to?: number|null, exclude?: Set<string>|null }} [opts]
 *   `from`/`to` are epoch-ms bounds; assistant messages outside the window are
 *   excluded (used to attribute a long-lived CLI session to one PortOS run).
 *   `exclude` is a set of message keys already billed to another run — those are
 *   skipped, and the keys this call DID count come back as `countedKeys` so the
 *   caller can claim them. Without this, two runs whose windows overlap both
 *   fold the same messages and the cost doubles.
 * @returns {{ sessionId: string|null, cwd: string|null, model: string|null,
 *   models: string[], byModel: object, messages: number, tokensIn: number,
 *   tokensOut: number, cacheReadTokens: number, cacheWriteTokens: number,
 *   countedKeys: string[], firstTs: string|null, lastTs: string|null }}
 */
export function parseClaudeTranscript(jsonlText, opts = {}) {
  const fold = createClaudeTranscriptFold(opts);
  for (const entry of parseJsonLines(jsonlText)) fold.add(entry);
  return fold.finish();
}

/**
 * Parse a transcript line by line from any async-iterable of lines, so a large
 * session never exists as one string plus an array of every parsed object.
 * Shares the fold with `parseClaudeTranscript`: dedupe keys, window and
 * `exclude` behavior are identical.
 */
export async function parseClaudeTranscriptLines(lines, opts = {}) {
  return foldJsonLines(lines, createClaudeTranscriptFold(opts));
}

/** Streaming twin of `parseJsonLines`: feed each parsed object to `fold`, then finish it. */
async function foldJsonLines(lines, fold) {
  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') fold.add(parsed);
    } catch {
      continue;
    }
  }
  return fold.finish();
}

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

function emptySpeed() {
  return {
    fastTokensIn: 0,
    fastTokensOut: 0,
    fastCacheReadTokens: 0,
    fastCacheWriteTokens: 0,
    ultrafastTokensIn: 0,
    ultrafastTokensOut: 0,
    ultrafastCacheReadTokens: 0,
    ultrafastCacheWriteTokens: 0,
  };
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
function splitCodexSpeed(snapshots, billed, frontierIndex) {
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
      const bucket = coveredDays.get(day) || emptySpeed();
      addSpeed(bucket, snap.tier, under);
      coveredDays.set(day, bucket);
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
 * Grok 4.7 Fast, the only Grok text model with a published 2× schedule.
 * `[fast=true]` (not false), `-build-fast` on a grok-4.7 base, and
 * `grok-4.7-high-fast` / `grok-4.7-fast`. `grok-code-fast-1` and
 * `grok-build-0.1` are different products and stay standard.
 */
function isGrok47FastModel(model) {
  const id = String(model || '').trim();
  const setting = /^(.*)\[fast=(true|false)\]$/.exec(id);
  if (setting) {
    const base = setting[1];
    return setting[2] === 'true' && (base === 'grok-4.7' || base.startsWith('grok-4.7-'));
  }
  if (id.endsWith('-build-fast')) {
    const base = id.slice(0, -'-build-fast'.length);
    return base === 'grok-4.7' || base.startsWith('grok-4.7-');
  }
  return /^(?:grok-4\.7)(?:-.+)?-fast$/.test(id);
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
 * day, for a historical repair; it is not part of the billable delta.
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
 * @param {{ from?: number|null, to?: number|null, billedBaseline?: object|null, includeCoveredSpeed?: boolean }} [window]
 * @returns {{ sessionId: string|null, cwd: string|null, model: string|null,
 *   models: string[], messages: number, tokensIn: number, tokensOut: number,
 *   cacheReadTokens: number, cacheWriteTokens: number,
 *   firstTs: string|null, lastTs: string|null }}
 */
export function parseCodexRollout(jsonlText, { from = null, to = null, billedBaseline = null, includeCoveredSpeed = false } = {}) {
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
  const split = useFrontier ? splitCodexSpeed(snapshots, billedBaseline, frontierIndex) : null;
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
    // Codex reports one model per rollout (no mid-session switch in the format),
    // so the whole delta is that model's — mirrored into `byModel` for shape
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
    result.coveredSpeedDays = split
      ? [...split.coveredDays.entries()].map(([day, bucket]) => ({ day, ...bucket }))
      : [];
    result.frontierTs = coveredIndex >= 0 ? snapshots[coveredIndex].timestamp : null;
  }
  return result;
}

/**
 * Sum of every billable token bucket — the "did we measure anything" test used
 * by the reconciler to decide between a measured record and the estimate.
 * @param {{ tokensIn?: number, tokensOut?: number, cacheReadTokens?: number, cacheWriteTokens?: number }} totals
 * @returns {number}
 */
export function totalTranscriptTokens(totals) {
  return num(totals?.tokensIn) + num(totals?.tokensOut)
    + num(totals?.cacheReadTokens) + num(totals?.cacheWriteTokens);
}

/**
 * ---------------------------------------------------------------------------
 * Grok
 * ---------------------------------------------------------------------------
 *
 * `~/.grok/sessions/<encodeURIComponent(cwd)>/<session-id>/`
 *
 *   summary.json      — `info.id`, `info.cwd`, `created_at`, `updated_at`,
 *                       `last_active_at`, `current_model_id`, `num_messages`.
 *   updates.jsonl     — the ACP-style event stream. One JSON envelope per line
 *                       (`timestamp` in epoch SECONDS, `params._meta.agentTimestampMs`
 *                       in ms). A `params.update.sessionUpdate === 'turn_completed'`
 *                       line carries the real billed counts in `usage`.
 *   chat_history.jsonl — role-tagged messages with NO timestamps; the fallback
 *                       when a run was killed before any turn completed.
 *
 * **Two traps, both load-bearing:**
 *
 * 1. Streaming chunks carry `_meta.totalTokens`, which is CONTEXT-WINDOW
 *    OCCUPANCY (it jumps when a tool result is appended and falls after a
 *    compaction). It is not billed and is never read here.
 * 2. `turn_completed.usage` has been observed in BOTH shapes across grok
 *    versions: per-prompt on this install (measured: 44 of 46 multi-turn
 *    sessions are non-monotonic in `totalTokens`, so each block describes only
 *    its own prompt), and cumulative-for-the-session in the shape #5831 was
 *    filed against. Summing a cumulative stream inflates by its turn count, so
 *    `parseGrokTurns` detects the shape (see `looksCumulative`) and converts a
 *    cumulative stream to per-prompt deltas before summing. One code path,
 *    both formats, no double-count either way.
 *
 * `inputTokens` INCLUDES `cachedReadTokens` and `outputTokens` INCLUDES
 * `reasoningTokens` — verified over 373 real turns (0 counterexamples, and
 * `totalTokens === inputTokens + outputTokens` in every one). So the cached
 * portion is split out to be priced at the cache-read tier, and reasoning is
 * NOT added on top of output; doing either would over-bill.
 */

/** Grok's per-cwd session folder is `encodeURIComponent(cwd)`. */
export function decodeGrokSessionDir(dirName) {
  // A folder name that isn't valid percent-encoding isn't one of grok's —
  // decodeURIComponent has no non-throwing form, so this catch IS the test.
  try {
    return decodeURIComponent(String(dirName || ''));
  } catch {
    return null;
  }
}

/**
 * Epoch-ms for an updates.jsonl envelope. `params._meta.agentTimestampMs` is
 * already ms; the envelope's own `timestamp` is epoch SECONDS (a 10-digit
 * value), which would land in 1970 if read as ms.
 */
export function grokEventMs(line) {
  const meta = line?.params?._meta;
  if (typeof meta?.agentTimestampMs === 'number' && Number.isFinite(meta.agentTimestampMs)) {
    return meta.agentTimestampMs;
  }
  const ts = line?.timestamp;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null;
  return ts < 1e11 ? Math.round(ts * 1000) : ts;
}

const grokTotals = () => ({
  ...emptyTotals(),
  longTokensIn: 0,
  longTokensOut: 0,
  longCacheReadTokens: 0,
  longCacheWriteTokens: 0,
  ...emptySpeed(),
});

/**
 * The billable buckets of one grok `usage` block, cache tiers split out.
 * `long*` is a subset of those buckets, set only when this request's own
 * prompt (`inputTokens`, which already includes the cache read) reaches
 * xAI's 200k doubling threshold. `fast*` is the same subset again when the
 * turn's model is Grok 4.7 Fast. Neither is a second copy of the tokens.
 */
const grokBuckets = (usage, fast = false) => {
  const buckets = {
    messages: 1,
    // `inputTokens` includes the cached read — split so each tier prices at its
    // own rate instead of billing cache reads as fresh input.
    tokensIn: Math.max(0, num(usage?.inputTokens) - num(usage?.cachedReadTokens)),
    // `reasoningTokens` is a SUBSET of `outputTokens`, not an addition.
    tokensOut: num(usage?.outputTokens),
    cacheReadTokens: num(usage?.cachedReadTokens),
    cacheWriteTokens: num(usage?.cacheCreationTokens),
    longTokensIn: 0,
    longTokensOut: 0,
    longCacheReadTokens: 0,
    longCacheWriteTokens: 0,
    ...emptySpeed(),
  };
  if (num(usage?.inputTokens) >= GROK_LONG_CONTEXT_PROMPT_TOKENS) {
    buckets.longTokensIn = buckets.tokensIn;
    buckets.longTokensOut = buckets.tokensOut;
    buckets.longCacheReadTokens = buckets.cacheReadTokens;
    buckets.longCacheWriteTokens = buckets.cacheWriteTokens;
  }
  if (fast) {
    buckets.fastTokensIn = buckets.tokensIn;
    buckets.fastTokensOut = buckets.tokensOut;
    buckets.fastCacheReadTokens = buckets.cacheReadTokens;
    buckets.fastCacheWriteTokens = buckets.cacheWriteTokens;
  }
  return buckets;
};

/**
 * True when every consecutive pair of turns is non-decreasing in all three
 * independently-moving fields — the signature of a cumulative stream.
 *
 * Requires at least three turns: two per-prompt turns are non-decreasing by
 * coincidence often enough to matter, three are not (0 of 39 real sessions with
 * >=3 turns are monotonic in all three fields, while a cumulative stream is
 * monotonic in all of them by construction).
 */
function looksCumulative(usages) {
  if (usages.length < 3) return false;
  const fields = ['inputTokens', 'outputTokens', 'cachedReadTokens'];
  return fields.every((field) => usages.every((usage, i) => (
    i === 0 || num(usages[i - 1][field]) <= num(usage[field])
  )));
}

/**
 * Parse a grok session's `updates.jsonl` into billed totals.
 *
 * @param {string} jsonlText raw file contents (may end mid-line)
 * @param {{ from?: number|null, to?: number|null, exclude?: {has:(k:string)=>boolean}|null }} [opts]
 *   `from`/`to` are epoch-ms bounds; `exclude` holds prompt keys already billed
 *   to another run (the same claim mechanism the Claude parser uses).
 * @returns {{ sessionId: string|null, model: string|null, models: string[],
 *   byModel: object, messages: number, tokensIn: number, tokensOut: number,
 *   cacheReadTokens: number, cacheWriteTokens: number, countedKeys: string[],
 *   turns: number }} `turns` is the number of `turn_completed` events SEEN
 *   (before windowing) — the sentinel that separates "this session recorded no
 *   billed turn, fall back to chat_history" from "it did, and this window's
 *   share of it is legitimately zero".
 */
export function parseGrokTurns(jsonlText, opts = {}) {
  const { turns, sessionId } = extractGrokTurns(parseJsonLines(jsonlText));
  return billGrokTurns(applyGrokDeltas(turns), sessionId, opts);
}

/**
 * Stream a grok `updates.jsonl` and keep only its `turn_completed` lines,
 * skipping the (vastly more numerous) streaming-delta lines before JSON.parse
 * so neither the file text nor the parsed deltas are ever held in memory.
 * Resolves to `{ turns, sessionId }` with each turn's `billed` share applied,
 * or null when the file cannot be read.
 */
export async function readGrokTurnsFromFile(path) {
  const lines = [];
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  const failed = await (async () => {
    for await (const line of rl) {
      if (!line.includes('"turn_completed"')) continue;
      lines.push(line);
    }
    return false;
  })().catch(() => true);
  if (failed) return null;
  const kept = parseJsonLines(lines.join('\n'));
  const { turns, sessionId } = extractGrokTurns(kept);
  return { turns: applyGrokDeltas(turns), sessionId };
}

/**
 * One pass over a session's turns: bucket by UTC day (`dayOf(ms)`, ≥ `floorMs`)
 * and bill each day's turns, returning `[day, { byModel }]` pairs.
 */
export function billGrokTurnsByDay(turns, dayOfMs, floorMs = null) {
  const groups = new Map();
  for (const turn of turns) {
    if (!Number.isFinite(turn.ms) || (floorMs != null && turn.ms < floorMs)) continue;
    const day = dayOfMs(turn.ms);
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(turn);
  }
  return [...groups].map(([day, group]) => [day, billGrokTurns(group, null)]);
}

/** Pull the `turn_completed` events (file order) out of parsed jsonl lines. */
function extractGrokTurns(lines) {
  const turns = [];
  let sessionId = null;
  for (const line of lines) {
    const update = line?.params?.update;
    if (!update || typeof update !== 'object') continue;
    if (typeof line.params?.sessionId === 'string') sessionId ??= line.params.sessionId;
    if (update.sessionUpdate !== 'turn_completed') continue;
    const usage = update.usage;
    if (!usage || typeof usage !== 'object') continue;
    turns.push({
      // `prompt_id` is unique per turn on every observed session; the ordinal
      // fallback keeps a turn that lacks one claimable rather than unbillable.
      key: typeof update.prompt_id === 'string' && update.prompt_id ? update.prompt_id : `#${turns.length}`,
      ms: grokEventMs(line),
      usage
    });
  }
  return { turns, sessionId };
}

/**
 * Resolve each turn to its own share: a cumulative snapshot describes the
 * session so far, so its share is the delta against the previous snapshot
 * (turn 0 baselines at zero); a per-prompt block already IS its own share.
 * The cumulative test is a property of the whole sequence, so it runs once.
 */
function applyGrokDeltas(turns) {
  const cumulative = looksCumulative(turns.map((turn) => turn.usage));
  return turns.map((turn, index) => {
    const previous = cumulative && index > 0 ? turns[index - 1].usage : null;
    if (!previous) return { ...turn, billed: turn.usage };
    return { ...turn, billed: Object.fromEntries(Object.keys(turn.usage)
      .filter((field) => typeof turn.usage[field] === 'number')
      .map((field) => [field, Math.max(0, turn.usage[field] - num(previous[field]))])) };
  });
}

export function billGrokTurns(turns, sessionId, { from = null, to = null, exclude = null } = {}) {
  const totals = grokTotals();
  const byModel = new Map();
  const counted = [];
  const longTurns = [];
  const fastTurns = [];

  for (const turn of turns) {
    const usage = turn.billed;

    // A turn with no readable timestamp can't be placed in a run's window —
    // excluded whenever a bound is supplied, for the same reason the Claude
    // parser drops a timestamp-less message: accepting it hands the same tokens
    // to every run that ever reads this file.
    if (!inWindow(turn.ms, from, to)) continue;
    if (exclude?.has(turn.key)) continue;

    // `modelUsage` names the model(s) the turn actually called. In cumulative
    // mode its per-model figures are cumulative too, so bucket the DELTA'd
    // aggregate under the named model rather than re-reading the raw block.
    // A turn that called several models is attributed to the first: grok bills
    // one turn as a unit, and splitting the delta across models would need
    // per-model deltas the cumulative shape doesn't reliably provide.
    // A Grok 4.7 Fast id is folded onto `grok-4.7` so the published card prices
    // it; an unmarked `grok-4.7-build` stays its own key.
    const rawModel = Object.keys(turn.usage.modelUsage || {})[0] ?? UNKNOWN_MODEL;
    const fast = isGrok47FastModel(rawModel);
    const bucketKey = fast ? 'grok-4.7' : rawModel;
    const buckets = grokBuckets(usage, fast);
    if (totalTranscriptTokens(buckets) === 0) continue;
    counted.push(turn.key);
    if (!byModel.has(bucketKey)) byModel.set(bucketKey, grokTotals());
    const bucket = byModel.get(bucketKey);
    for (const field of Object.keys(bucket)) bucket[field] += buckets[field] || 0;
    for (const field of Object.keys(totals)) totals[field] += buckets[field] || 0;
    if (buckets.longTokensIn || buckets.longTokensOut || buckets.longCacheReadTokens || buckets.longCacheWriteTokens) {
      longTurns.push({
        key: turn.key,
        ms: turn.ms,
        sessionId,
        model: bucketKey,
        promptTokens: num(usage.inputTokens),
        tokensIn: buckets.tokensIn,
        tokensOut: buckets.tokensOut,
        cacheReadTokens: buckets.cacheReadTokens,
        cacheWriteTokens: buckets.cacheWriteTokens,
      });
    }
    if (buckets.fastTokensIn || buckets.fastTokensOut || buckets.fastCacheReadTokens || buckets.fastCacheWriteTokens) {
      fastTurns.push({
        key: turn.key,
        ms: turn.ms,
        sessionId,
        model: bucketKey,
        tokensIn: buckets.fastTokensIn,
        tokensOut: buckets.fastTokensOut,
        cacheReadTokens: buckets.fastCacheReadTokens,
        cacheWriteTokens: buckets.fastCacheWriteTokens,
      });
    }
  }

  const models = [...byModel.keys()].filter((model) => model !== UNKNOWN_MODEL);
  return {
    sessionId,
    model: models[0] ?? null,
    models,
    byModel: Object.fromEntries(byModel),
    ...totals,
    countedKeys: counted,
    turns: turns.length,
    longTurns,
    fastTurns,
  };
}

/** Flatten grok's `content`, which is either a string or `[{ type, text }]`. */
function grokText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
}

/**
 * Chars-in / chars-out for a grok session with no completed turn — a run that
 * was killed or interrupted before `turn_completed` was written. There are no
 * timestamps in this file, so it is billed whole-session or not at all; the
 * caller windows it by `summary.json` and claims the session id so two
 * overlapping runs can't both take it.
 *
 * `user` and `tool_result` are what the model READ; `assistant` and the
 * `reasoning` summaries are what it WROTE. `encrypted_content` on a reasoning
 * entry is an opaque blob, not text, and is excluded — its length says nothing
 * about the token count it stands for.
 *
 * @returns {{ model: string|null, charsIn: number, charsOut: number, messages: number }}
 */
export function parseGrokChatHistory(jsonlText) {
  let charsIn = 0;
  let charsOut = 0;
  let messages = 0;
  let model = null;

  for (const entry of parseJsonLines(jsonlText)) {
    switch (entry.type) {
      case 'user':
      case 'tool_result':
        charsIn += grokText(entry.content).length;
        break;
      case 'assistant': {
        charsOut += grokText(entry.content).length;
        for (const call of entry.tool_calls || []) {
          charsOut += typeof call?.arguments === 'string' ? call.arguments.length : 0;
        }
        if (typeof entry.model_id === 'string' && entry.model_id) model = entry.model_id;
        messages += 1;
        break;
      }
      case 'reasoning':
        charsOut += grokText(entry.summary).length;
        break;
      default:
        break;
    }
  }

  return { model, charsIn, charsOut, messages };
}

/** Chars one agy step contributes: its content, plus thinking and tool-call args for a model turn. */
function agyStepChars(entry) {
  let chars = typeof entry.content === 'string' ? entry.content.length : 0;
  if (entry.type === 'PLANNER_RESPONSE') {
    chars += typeof entry.thinking === 'string' ? entry.thinking.length : 0;
    for (const call of entry.tool_calls || []) {
      chars += typeof call?.args === 'object' ? JSON.stringify(call.args).length : 0;
    }
  }
  return chars;
}

/**
 * ---------------------------------------------------------------------------
 * Antigravity (`agy`)
 * ---------------------------------------------------------------------------
 *
 * `~/.gemini/antigravity-cli/`
 *
 *   history.jsonl — `{ timestamp (epoch ms), workspace, conversationId? }`.
 *                   Only the lines carrying a `conversationId` name a run.
 *   brain/<conversationId>/.system_generated/logs/transcript.jsonl — the steps.
 *
 * The transcript carries NO token fields at all, so these rows are honest
 * chars/4 ESTIMATES and must never be presented as measured. `PLANNER_RESPONSE`
 * is the model speaking (content + thinking + tool-call arguments → output);
 * every other step type is text handed TO the model — a user turn, a system
 * message, or a tool result such as `VIEW_FILE`/`GREP_SEARCH` (→ input). Note
 * those tool-result steps carry `source: 'MODEL'` even though the text is the
 * tool's, which is why the split keys off `type`, not `source`.
 *
 * **Context replay.** An agent loop re-sends the whole conversation on every
 * model call, so counting each step's text once (the original estimate) missed
 * the bulk of the real bill. Each `PLANNER_RESPONSE` is one model call whose
 * prompt is everything before it, so `contextChars` sums, over every in-window
 * call, the chars that preceded it (prompt-cache reads; only the delta since the
 * previous call is fresh input, which is what `charsIn` holds). The running
 * context includes steps BEFORE the window, so a later run in a long
 * conversation still pays for the history it replays. The hidden system prompt
 * and tool schemas are not in the transcript, so this remains a floor, and
 * callers keep the row an `estimate`.
 *
 * @param {string} jsonlText raw file contents (may end mid-line)
 * @param {{ from?: number|null, to?: number|null, exclude?: {has:(k:string)=>boolean}|null }} [opts]
 * @returns {{ charsIn: number, charsOut: number, contextChars: number, messages: number,
 *   countedKeys: string[], steps: number }} `steps` is the number of steps SEEN
 *   before windowing — the sentinel separating "unreadable/empty transcript"
 *   from "read, and this window's share is zero".
 */
export function parseAgyTranscript(jsonlText, opts = {}) {
  const fold = createAgyTranscriptFold(opts);
  for (const entry of parseJsonLines(jsonlText)) fold.add(entry);
  return fold.finish();
}

/** `parseAgyTranscript` over an async-iterable of lines; see `parseClaudeTranscriptLines`. */
export async function parseAgyTranscriptLines(lines, opts = {}) {
  return foldJsonLines(lines, createAgyTranscriptFold(opts));
}

/**
 * Incremental fold behind `parseAgyTranscript` and `parseAgyTranscriptLines`.
 * `onCount(key)` fires synchronously as each step is counted.
 */
export function createAgyTranscriptFold({ from = null, to = null, exclude = null, onCount = null } = {}) {
  let charsIn = 0;
  let charsOut = 0;
  let contextChars = 0;
  let messages = 0;
  let steps = 0;
  const counted = [];
  // Chars of every step so far (windowed or not): the prompt the NEXT model call replays.
  let runningContext = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let cacheReadTokens = 0;
  let hasMeasuredTokens = false;
  // Ordinal among all parsed lines, typed or not.
  let ordinal = 0;

  const add = (entry) => {
    const index = ordinal++;
    if (typeof entry.type !== 'string') return;
    steps += 1;
    const stepChars = agyStepChars(entry);
    const replayed = runningContext;
    runningContext += stepChars;
    if (!inWindow(toEpoch(entry.created_at), from, to)) return;
    // `step_index` is the CLI's own ordinal and is stable across appends; the
    // parse ordinal only fills in for a step that somehow lacks one.
    const key = Number.isFinite(entry.step_index) ? `step-${entry.step_index}` : `#${index}`;
    if (exclude?.has(key)) return;

    if (entry.type === 'PLANNER_RESPONSE') {
      charsOut += stepChars;
      contextChars += replayed;
      messages += 1;
      if (typeof entry.input_tokens === 'number' || typeof entry.output_tokens === 'number') {
        hasMeasuredTokens = true;
        tokensIn += num(entry.input_tokens);
        tokensOut += num(entry.output_tokens);
        cacheReadTokens += num(entry.cache_read_tokens);
      }
    } else {
      charsIn += stepChars;
    }
    counted.push(key);
    onCount?.(key);
  };

  const finish = () => ({
    charsIn,
    charsOut,
    contextChars,
    messages,
    countedKeys: counted,
    steps,
    tokensIn,
    tokensOut,
    cacheReadTokens,
    cacheWriteTokens: 0,
    measured: hasMeasuredTokens,
  });

  return { add, finish };
}

/**
 * The conversations `agy` recorded, from `~/.gemini/antigravity-cli/history.jsonl`.
 * Only lines carrying a `conversationId` name a brain transcript; the rest are
 * slash-command echoes. `timestamp` is epoch ms.
 *
 * @param {string} jsonlText
 * @returns {Array<{ conversationId: string, workspace: string|null, timestamp: number|null }>}
 */
export function parseAgyHistory(jsonlText) {
  const seen = new Set();
  const out = [];
  for (const entry of parseJsonLines(jsonlText)) {
    const id = entry?.conversationId;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      conversationId: id,
      workspace: typeof entry.workspace === 'string' ? entry.workspace : null,
      timestamp: typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : null
    });
  }
  return out;
}

/**
 * ---------------------------------------------------------------------------
 * Kimi Code CLI (`kimi`)
 * ---------------------------------------------------------------------------
 *
 * `~/.kimi-code/session_index.jsonl` — a single GLOBAL, append-only log of
 * every session ever created on the machine (every cwd, not just one):
 * `{ sessionId, sessionDir, workDir }`, `workDir` the exact (unslugified) cwd
 * the session started in. Unlike Claude's project-slug directory or Grok's
 * `encodeURIComponent(cwd)` folder, there is no cwd-derived directory name to
 * decode — `sessions/wd_<basename>_<hash>/` exists, but the hash suffix is
 * undocumented, so this index is the supported lookup.
 *
 * `<sessionDir>/agents/<agentId>/wire.jsonl` — one JSON record per line,
 * append-only, `type` names the record and every line carries `time` (epoch
 * ms, a NUMBER — not an ISO string like Claude's). `main` is the top-level
 * agent; a spawned subagent gets its own `agents/<subAgentId>/` directory and
 * its OWN wire.jsonl — confirmed from the CLI's own embedded context-recovery
 * documentation string: "agents/main/ is the main agent; each subagent has
 * its own agents/<agentId>/wire.jsonl. A parent's log holds only the Agent
 * tool call and the subagent's returned result — the subagent's own steps are
 * in its own file." So a session's real cost is the SUM over every agent
 * directory beneath it, not `main` alone.
 *
 * Billed usage lives in `usage.record` lines:
 *   { type: 'usage.record', agentId, model,
 *     usage: { inputOther, output, inputCacheRead, inputCacheCreation },
 *     usageScope: 'turn'|'session', time }
 * `model` and the `usage` shape were confirmed by reading the shipped CLI
 * binary's bundled source (`usageRecordSchema`, `UsageAgentModel`, and the
 * `addUsage`/`inputTotal` reducers in `packages/agent-core-v2/src/agent/usage`)
 * — no live successful call was available to verify end-to-end when this was
 * written (#6045), so this is corroborated from source, not from an observed
 * response. Each record is a DISCRETE per-call delta: `UsageAgentModel.record()`
 * ADDS every new record onto a running total rather than replacing it, so —
 * unlike Codex's cumulative rollout — there is no snapshot-vs-delta trap; every
 * in-window record is simply summed. `inputOther` is already the FRESH
 * (uncached) portion (`inputTotal(usage) = inputOther + inputCacheRead +
 * inputCacheCreation`), so it maps straight onto `tokensIn` with no
 * cache-inclusive split to undo, unlike Grok's `inputTokens`.
 *
 * No id distinguishes one `usage.record` from another, so the dedupe/claim key
 * is content-derived exactly like the Claude parser's keyless-line fallback.
 */

/**
 * `~/.kimi-code/session_index.jsonl` → one entry per unique `sessionDir`, in
 * first-seen order. The file is append-only and can carry more than one line
 * per session (e.g. across a resume), so later duplicates are dropped rather
 * than overwriting the first `workDir` seen for that directory.
 *
 * @param {string} jsonlText raw file contents (may end mid-line)
 * @returns {Array<{ sessionId: string|null, sessionDir: string, workDir: string|null }>}
 */
export function parseKimiSessionIndex(jsonlText) {
  const seen = new Set();
  const out = [];
  for (const entry of parseJsonLines(jsonlText)) {
    const sessionDir = typeof entry.sessionDir === 'string' ? entry.sessionDir : null;
    if (!sessionDir || seen.has(sessionDir)) continue;
    seen.add(sessionDir);
    out.push({
      sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : null,
      sessionDir,
      workDir: typeof entry.workDir === 'string' ? entry.workDir : null
    });
  }
  return out;
}

/** One agent's `usage.record` buckets, cache tiers already split by the CLI. */
const kimiBuckets = (usage) => ({
  messages: 1,
  tokensIn: num(usage?.inputOther),
  tokensOut: num(usage?.output),
  cacheReadTokens: num(usage?.inputCacheRead),
  cacheWriteTokens: num(usage?.inputCacheCreation)
});

/**
 * Parse one agent's `wire.jsonl` into billed totals from its `usage.record`
 * lines. Call once per `agents/<agentId>/wire.jsonl` under a session directory
 * and fold the results — a session's total spans every agent directory it has.
 *
 * @param {string} jsonlText raw file contents (may end mid-line)
 * @param {{ from?: number|null, to?: number|null, exclude?: {has:(k:string)=>boolean}|null }} [opts]
 *   `from`/`to` are epoch-ms bounds (compared directly against each line's own
 *   numeric `time`); `exclude` holds keys already billed to another run.
 * @returns {{ model: string|null, models: string[], byModel: object,
 *   messages: number, tokensIn: number, tokensOut: number,
 *   cacheReadTokens: number, cacheWriteTokens: number, countedKeys: string[],
 *   records: number }} `records` is the number of `usage.record` lines SEEN
 *   before windowing/claiming — the sentinel that separates "this agent file
 *   never billed anything" (a session that failed or was interrupted before
 *   any call completed — correctly zero, since nothing was actually spent)
 *   from "it did, and this window's share is legitimately zero".
 */
export function parseKimiWireLog(jsonlText, { from = null, to = null, exclude = null } = {}) {
  const totals = emptyTotals();
  const byModel = new Map();
  const modelCounts = new Map();
  const counted = [];
  const contentSeen = new Map();
  let records = 0;

  for (const entry of parseJsonLines(jsonlText)) {
    if (entry.type !== 'usage.record') continue;
    records += 1;
    const usage = entry.usage;
    if (!usage || typeof usage !== 'object') continue;

    const ts = typeof entry.time === 'number' && Number.isFinite(entry.time) ? entry.time : null;
    if (!inWindow(ts, from, to)) continue;

    const model = typeof entry.model === 'string' && entry.model ? entry.model : null;
    const bucketKey = model ?? UNKNOWN_MODEL;

    // No id on a usage.record — key it by its own content, the same fallback
    // the Claude parser uses for a keyless line: stable under insertion, with
    // an occurrence tiebreaker so two genuinely identical records don't merge.
    const content = [entry.time ?? '', entry.agentId ?? '', bucketKey, num(usage.inputOther), num(usage.output), num(usage.inputCacheRead), num(usage.inputCacheCreation)].join('|');
    const occurrence = contentSeen.get(content) ?? 0;
    contentSeen.set(content, occurrence + 1);
    const key = `@${content}#${occurrence}`;
    if (exclude?.has(key)) continue;

    const buckets = kimiBuckets(usage);
    if (totalTranscriptTokens(buckets) === 0) continue;
    counted.push(key);
    for (const field of Object.keys(totals)) totals[field] += buckets[field];

    if (model) modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
    if (!byModel.has(bucketKey)) byModel.set(bucketKey, emptyTotals());
    const bucket = byModel.get(bucketKey);
    for (const field of Object.keys(bucket)) bucket[field] += buckets[field];
  }

  const models = [...modelCounts.keys()];
  const chosenModel = models.length
    ? [...modelCounts.entries()].sort((a, b) => b[1] - a[1])[0][0]
    : null;

  return {
    model: chosenModel,
    models,
    byModel: Object.fromEntries(byModel),
    ...totals,
    countedKeys: counted,
    records
  };
}
