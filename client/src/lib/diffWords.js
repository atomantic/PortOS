/**
 * Word-level diff core (Myers LCS) — the shared computation behind both the
 * stacked `InlineDiff` and the columnar `SideBySideDiff`. Pure / no React.
 *
 * `diffWords(oldText, newText)` → `{ tooLarge, oldRuns, newRuns }` — word-level Myers LCS core
 * (tokenize on whitespace, common prefix/suffix trim, collapse to `{ text, changed }` runs, 4M-cell
 * `DIFF_CELL_CAP` guard on the trimmed middle). Shared by `InlineDiff` (stacked), `SideBySideDiff`
 * (columnar), and `HunkDiff`'s change blocks.
 *
 * `diffWords(oldText, newText)` tokenizes each side on whitespace (each word and
 * its trailing whitespace is its own token), finds the longest common
 * subsequence, and returns the two sides already collapsed into renderable runs:
 *
 *   { tooLarge, oldRuns, newRuns }
 *   run = { text, changed }   // changed=true ⇒ removed (old) / added (new)
 *
 * `tooLarge` guards the (m+1)×(n+1) DP allocation. The product — not either
 * side — is what matters; cap at 4M cells (~16MB Int32Array). Common
 * prefix/suffix tokens are trimmed before sizing the table, so a localized edit
 * inside an arbitrarily long text stays under the cap — only texts whose
 * *differing middle* exceeds ~1000×1000 words trip it. Past it, callers fall
 * back to showing both versions in full rather than risk a freeze.
 */

import { lcsPairs, trimCommonEnds } from '../../../server/lib/primitives/lcs.js';

export const DIFF_CELL_CAP = 4_000_000;

// Collapse a token list into runs, marking tokens absent from the common
// subsequence as changed and merging consecutive same-state tokens into one run.
function toRuns(words, commonSeq) {
  const runs = [];
  let buf = '';
  let bufChanged = null;
  let ci = 0;
  const flush = () => {
    if (buf) runs.push({ text: buf, changed: bufChanged });
    buf = '';
    bufChanged = null;
  };
  words.forEach((w) => {
    const common = ci < commonSeq.length && w === commonSeq[ci];
    if (common) ci++;
    const changed = !common;
    if (bufChanged !== null && bufChanged !== changed) flush();
    buf += w;
    bufChanged = changed;
  });
  flush();
  return runs;
}

// Glue an unchanged prefix/suffix run back onto a run list, merging with an
// adjacent unchanged run so consecutive same-state runs stay collapsed.
function wrapRuns(prefix, runs, suffix) {
  const out = runs.filter((r) => r.text);
  if (prefix) {
    if (out[0] && !out[0].changed) out[0] = { text: prefix + out[0].text, changed: false };
    else out.unshift({ text: prefix, changed: false });
  }
  if (suffix) {
    const last = out[out.length - 1];
    if (last && !last.changed) out[out.length - 1] = { text: last.text + suffix, changed: false };
    else out.push({ text: suffix, changed: false });
  }
  return out;
}

export function diffWords(oldText, newText) {
  const oldStr = oldText || '';
  const newStr = newText || '';
  const oldWords = oldStr.split(/(\s+)/);
  const newWords = newStr.split(/(\s+)/);

  const { pre, suf, aMid: oldMid, bMid: newMid } = trimCommonEnds(oldWords, newWords);

  if (oldMid.length * newMid.length > DIFF_CELL_CAP) {
    return {
      tooLarge: true,
      oldRuns: oldStr ? [{ text: oldStr, changed: true }] : [],
      newRuns: newStr ? [{ text: newStr, changed: true }] : [],
    };
  }

  const commonSeq = lcsPairs(oldMid, newMid).map(([i]) => oldMid[i]);
  const prefix = oldWords.slice(0, pre).join('');
  const suffix = suf ? oldWords.slice(oldWords.length - suf).join('') : '';
  return {
    tooLarge: false,
    oldRuns: wrapRuns(prefix, toRuns(oldMid, commonSeq), suffix),
    newRuns: wrapRuns(prefix, toRuns(newMid, commonSeq), suffix),
  };
}
