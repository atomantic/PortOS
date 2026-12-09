/**
 * Watch a PTY's output for a harness that has stopped at a question only a person can answer (a permission dialog, a selection menu or a yes/no prompt).
 *
 * Display only: the verdict tells Live activity and the Shell page that a
 * session wants a person, so they can open it. It never answers, declines or
 * times anything out. A prompt counts only when the last burst of output before
 * `quietMs` of silence shows it and no clear-screen or erase-line repaint has
 * wiped it since, so a dialog that streams past, or one the spawner answers on
 * sight, never flags. Any later output clears it.
 */

import { createStreamingAnsiStripper } from '../ansiStrip.js';
import { TUI_TOOL_PERMISSION_PROMPT_PATTERN } from '../tuiSignalGates.js';

export const INPUT_PROMPT_QUIET_MS = 3000;
// The current screen, roughly: a dialog and its option list fit well inside this.
const SCREEN_TAIL_CHARS = 2000;

// A sequence that wipes what was painted before it: erase display (`ESC[J`, `ESC[2J`…), erase
// whole line (`ESC[2K`, how Ink-style TUIs clear the previous frame) or full reset (`ESC c`).
// Text before the last one in a chunk is no longer on screen.
const REPAINT_PATTERN = /\x1b\[[0-3]?J|\x1b\[2K|\x1bc/g;

/** The index just past the last repaint sequence in a raw chunk, or -1. */
function lastRepaintEnd(raw) {
  let end = -1;
  REPAINT_PATTERN.lastIndex = 0;
  for (let match = REPAINT_PATTERN.exec(raw); match; match = REPAINT_PATTERN.exec(raw)) end = match.index + match[0].length;
  return end;
}

// Text harness dialogs paint while they wait for a key. Stripped screens can lose the spaces
// between cursor-positioned glyphs, hence `\s*`.
const INPUT_PROMPT_PATTERNS = [
  TUI_TOOL_PERMISSION_PROMPT_PATTERN,
  /do\s*you\s*want\s*to\s*(?:make|create|allow|run|trust|overwrite|delete|apply)\b[^?\n]{0,200}\?/i,
  /would\s*you\s*like\s*to\s*(?:run|make|apply|allow|proceed|continue)\b[^?\n]{0,200}\?/i,
  /enter\s*to\s*(?:select|confirm)/i,
  /press\s*enter\s*to\s*continue/i,
  /[[(]\s*y\s*\/\s*n\s*[\])]/i,
];

/** True when the tail of an ANSI-stripped screen shows a dialog waiting for a key. */
export function screenAwaitsInput(strippedTail) {
  if (typeof strippedTail !== 'string' || !strippedTail) return false;
  const tail = strippedTail.slice(-SCREEN_TAIL_CHARS);
  return INPUT_PROMPT_PATTERNS.some((pattern) => pattern.test(tail));
}

/**
 * Feed every raw PTY chunk to `observe`. `onChange(awaiting)` fires on each flip of the verdict;
 * `awaiting()` reads it. `dispose()` cancels the pending quiet check.
 * @param {{ quietMs?: number, onChange?: (awaiting: boolean) => void }} [options]
 */
export function createInputPromptWatcher({ quietMs = INPUT_PROMPT_QUIET_MS, onChange } = {}) {
  const strip = createStreamingAnsiStripper();
  let tail = '';
  let awaiting = false;
  let timer = null;
  const set = (next) => {
    if (next === awaiting) return;
    awaiting = next;
    try { onChange?.(next); } catch (err) { console.error(`❌ input prompt watcher hook failed: ${err.message}`); }
  };
  return {
    observe(chunk) {
      const raw = String(chunk ?? '');
      const repaint = lastRepaintEnd(raw);
      // The stripper carries escape fragments across chunks, so the wiped part still passes through it.
      if (repaint >= 0) { strip(raw.slice(0, repaint)); tail = ''; }
      const text = strip(repaint >= 0 ? raw.slice(repaint) : raw);
      if (!text && repaint < 0) return;
      tail = (tail + text).slice(-SCREEN_TAIL_CHARS);
      set(false);
      clearTimeout(timer);
      // Judge the burst that ended in silence, then start the next one empty: an answered dialog
      // stays in the byte stream, and must not flag again once the work after it goes quiet.
      timer = setTimeout(() => { timer = null; const burst = tail; tail = ''; set(screenAwaitsInput(burst)); }, quietMs);
      timer.unref?.();
    },
    awaiting: () => awaiting,
    dispose() { clearTimeout(timer); timer = null; },
  };
}
