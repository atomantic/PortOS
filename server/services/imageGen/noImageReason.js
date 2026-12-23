/**
 * Image Gen — shared "the CLI exited without writing an image" narrator. The model's own
 * words (declines, tool-failure notes) beat a fixed guess, with a provider hint as
 * fallback; one pipeline keeps the two cloud-CLI narrations from drifting.
 */

import { stripAnsi } from '../../lib/ansiStrip.js';

// Structural noise every CLI emits: dashed rules and bare token counts.
const isStructuralNoise = (line) => /^-{2,}$/.test(line) || /^[\d,]+$/.test(line);

// How many trailing narration lines to quote, and the cap on the quote.
const NARRATION_LINES = 4;
const NARRATION_MAX_CHARS = 600;

/**
 * @param {string} stdoutTail  rolling tail of the child's stdout
 * @param {object} opts
 * @param {string} opts.hint       fallback message when nothing usable was said
 * @param {(line: string) => boolean} [opts.dropLine]  extra per-provider filter
 * @param {(said: string) => string} opts.describe     phrase the quoted output
 */
export function buildNoImageReason(stdoutTail = '', { hint, dropLine, describe }) {
  const clean = stripAnsi(String(stdoutTail)).trim();
  const lines = clean.split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !isStructuralNoise(l) && !(dropLine?.(l)));
  return describeNarration(lines.slice(-NARRATION_LINES).join(' '), { hint, describe });
}

// Quote the end of the narration, starting at a whole sentence when the cap cuts
// into one, so the error never opens mid-word.
function describeNarration(joined, { hint, describe }) {
  let said = joined.slice(-NARRATION_MAX_CHARS);
  if (said.length < joined.length) {
    const start = said.search(/[.!?]\s+\S/);
    if (start >= 0) said = said.slice(start + 1).trim();
  }
  return said ? describe(said) : hint;
}

// Frames that decode but have no content (#4173): the verdict is a `reason` from
// `lib/image/imageFrameStats.js`, not stdout.
const DEGENERATE_FRAME_DETAIL = {
  'solid-fill': 'it is a single flat color',
  'fully-transparent': 'it is fully transparent',
  'near-empty': 'it has almost no detail',
};

export function describeDegenerateFrame(reason) {
  const detail = DEGENERATE_FRAME_DETAIL[reason];
  return detail
    ? `The backend wrote an image with no content — ${detail}. Nothing was saved; try again or switch models.`
    : 'The backend wrote an image with no content. Nothing was saved; try again or switch models.';
}
