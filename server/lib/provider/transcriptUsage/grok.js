/** Parse Grok session updates and chat history for usage accounting. */

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { GROK_LONG_CONTEXT_PROMPT_TOKENS } from '../../modelPricing.js';
import { emptySpeed, emptyTotals, inWindow, num, parseJsonLines, totalTranscriptTokens, UNKNOWN_MODEL } from './core.js';

/**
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
