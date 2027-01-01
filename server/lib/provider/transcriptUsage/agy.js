/** Parse Antigravity conversation history and derive usage from transcript steps. */

import { foldJsonLines, inWindow, num, parseJsonLines, toEpoch } from './core.js';

/** Chars one agy step contributes: its content, plus thinking and tool-call args for a model turn. */
function agyStepChars(entry) {
  let chars = typeof entry.content === 'string' ? entry.content.length : 0;
  if (entry.type === 'PLANNER_RESPONSE') {
    chars += typeof entry.thinking === 'string' ? entry.thinking.length : 0;
    for (const call of Array.isArray(entry.tool_calls) ? entry.tool_calls : []) {
      const args = call?.args;
      if (args !== null && typeof args === 'object') chars += JSON.stringify(args).length;
    }
  }
  return chars;
}

/**
 * `~/.gemini/antigravity-cli/`
 *
 *   history.jsonl — `{ timestamp (epoch ms), workspace, conversationId? }`.
 *                   Only the lines carrying a `conversationId` name a run.
 *   brain/<conversationId>/.system_generated/logs/transcript.jsonl — the steps.
 *
 * Newer transcripts carry token counts on `PLANNER_RESPONSE` and set `measured`;
 * older ones carry none, so their rows are chars/4 ESTIMATES and must never be
 * presented as measured. `PLANNER_RESPONSE`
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
 * the reader keeps a text-only row an `estimate`.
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
