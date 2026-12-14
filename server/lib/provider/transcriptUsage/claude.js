/** Parse Claude Code session transcripts and deduplicate per-message usage. */

import { emptyTotals, foldJsonLines, inWindow, num, parseJsonLines, toEpoch, UNKNOWN_MODEL } from './core.js';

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
