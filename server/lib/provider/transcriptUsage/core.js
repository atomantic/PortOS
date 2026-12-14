/** Shared JSONL and accounting primitives for provider transcript parsers. */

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

export const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/**
 * `byModel` key for a billable message whose line names no model. Callers price
 * from `byModel`, so these tokens need a bucket of their own or they vanish from
 * the recorded total; a caller that sees this key prices it at the provider's
 * default rate (`resolveModelRates(providerId, null)`).
 */
export const UNKNOWN_MODEL = '(unknown model)';

export const emptyTotals = () => ({
  messages: 0,
  tokensIn: 0,
  tokensOut: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0
});

export function emptySpeed() {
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

/** ISO timestamp → epoch ms, or null when absent/unparseable. */
export const toEpoch = (value) => {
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
export const inWindow = (ts, from, to) => {
  if (ts == null) return from == null && to == null;
  if (from != null && ts < from) return false;
  if (to != null && ts > to) return false;
  return true;
};

/** Streaming twin of `parseJsonLines`: feed each parsed object to `fold`, then finish it. */
export async function foldJsonLines(lines, fold) {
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
