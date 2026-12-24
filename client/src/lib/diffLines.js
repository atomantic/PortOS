/**
 * Line-block diff (Myers LCS over lines) — the structural layer behind the
 * hunked manuscript diffs. Pure / no React.
 *
 * `diffLineBlocks(oldText, newText)` → `{ blocks }` (`{ type: 'same', lines }` / `{ type: 'change',
 * oldLines, newLines }`) — line-level Myers LCS with common prefix/suffix trim and a 4M-cell
 * `LINE_DIFF_CELL_CAP` guard. The structural layer behind `HunkDiff` (collapse same-blocks to context,
 * word-diff each change-block).
 *
 *   diffLineBlocks(oldText, newText) → { blocks }
 *   block = { type: 'same', lines } | { type: 'change', oldLines, newLines }
 *
 * Blocks tile both texts in order: joining every same-block's `lines` plus every
 * change-block's `oldLines` with '\n' reproduces the old text verbatim (and
 * `newLines` the new). Renderers collapse the same-blocks to context and run a
 * word-level diff (`diffWords`) inside each change-block — that two-level split
 * is what keeps a several-thousand-word manuscript section diffable: the line
 * LCS is cheap (common prefix/suffix lines are trimmed first), and each
 * word-level pass only sees one small changed region.
 *
 * If even the trimmed middle exceeds the cell cap, it degrades to ONE coarse
 * change block — surrounding context is still preserved, unlike an
 * everything-changed fallback.
 */

import { lcsPairs, trimCommonEnds } from '../../../server/lib/primitives/lcs.js';

export const LINE_DIFF_CELL_CAP = 4_000_000;

export function diffLineBlocks(oldText, newText) {
  const a = (oldText || '').split('\n');
  const b = (newText || '').split('\n');

  const { pre, suf, aMid, bMid } = trimCommonEnds(a, b);

  const blocks = [];
  const pushSame = (lines) => {
    if (!lines.length) return;
    const last = blocks[blocks.length - 1];
    if (last?.type === 'same') last.lines = last.lines.concat(lines);
    else blocks.push({ type: 'same', lines });
  };
  const pushChange = (oldLines, newLines) => {
    if (!oldLines.length && !newLines.length) return;
    blocks.push({ type: 'change', oldLines, newLines });
  };

  pushSame(a.slice(0, pre));
  if (aMid.length * bMid.length > LINE_DIFF_CELL_CAP) {
    pushChange(aMid, bMid);
  } else {
    const pairs = lcsPairs(aMid, bMid);
    let pi = 0, pj = 0;
    let sameBuf = [];
    pairs.forEach(([ai, bj]) => {
      if (ai > pi || bj > pj) {
        pushSame(sameBuf);
        sameBuf = [];
        pushChange(aMid.slice(pi, ai), bMid.slice(pj, bj));
      }
      sameBuf.push(aMid[ai]);
      pi = ai + 1;
      pj = bj + 1;
    });
    pushSame(sameBuf);
    pushChange(aMid.slice(pi), bMid.slice(pj));
  }
  pushSame(suf ? a.slice(a.length - suf) : []);
  return { blocks };
}
