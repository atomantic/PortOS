/**
 * Phrase search over timed caption cues, across cue breaks, and the source range a match marks.
 *
 * A match is a contiguous run of words. Case, spacing, punctuation, apostrophes and accents on Latin and Greek
 * letters do not count. A pause longer than the gap cap ends a phrase, so words from separate moments never
 * join. Matches inside the same cues are one result, with `count` saying how often.
 */

import { minTrimSec } from '../../../server/lib/video/videoTimelineSourceSpans.js';

export const CAPTION_PHRASE_MAX_GAP_SEC = 1.5;
export const CAPTION_MAX_RESULTS = 100;
export const CAPTION_QUERY_MAX_WORDS = 64;

// Float slack when counting frames, as in the source monitor.
const FRAME_SLACK = 1e-6;
const APOSTROPHES = /['\u2018\u2019\u02BC\u2032\uFF07]/g;
// Soft hyphen and joiners sit inside a word.
const INVISIBLE = /\u00AD|\u200C|\u200D/g;
// Scripts written without spaces count each character as a word.
const UNSPACED = String.raw`[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]`;
const WORD = new RegExp(String.raw`(?=[\p{L}\p{N}])${UNSPACED}\p{M}*|(?:(?!${UNSPACED})[\p{L}\p{N}]\p{M}*)+`, 'gu');

export function captionWords(text) {
  const folded = String(text ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/([\p{scx=Latin}\p{scx=Greek}])[\u0300-\u036F]+/gu, '$1')
    .replace(APOSTROPHES, '')
    .replace(INVISIBLE, '')
    .normalize('NFC');
  return folded.match(WORD) ?? [];
}

/** Every word of the cues (in start order) with its cue and its run; a new run starts after a long pause. */
export function buildCaptionIndex(cues) {
  const words = [];
  let run = 0;
  let spokenUntil = null;
  cues.forEach((cue, cueIndex) => {
    const cueWords = captionWords(cue.text);
    // A cue without words, such as "♪", neither carries a phrase nor bridges a pause.
    if (cueWords.length === 0) return;
    if (spokenUntil != null && cue.start - spokenUntil > CAPTION_PHRASE_MAX_GAP_SEC) run += 1;
    spokenUntil = Math.max(spokenUntil ?? 0, cue.end);
    for (const word of cueWords) words.push({ word, cueIndex, run });
  });
  return { cues, words };
}

/**
 * `{ results, total, reason }`. A result is `{ key, startSec, endSec, cues, count }`, in the order spoken. At most
 * `CAPTION_MAX_RESULTS` are returned; `total` counts all of them.
 */
export function searchCaptions({ cues, words }, query) {
  const wanted = captionWords(query);
  if (wanted.length > CAPTION_QUERY_MAX_WORDS) {
    return { results: [], total: 0, reason: `Search for ${CAPTION_QUERY_MAX_WORDS} words or fewer. This has ${wanted.length}.` };
  }
  const results = [];
  let total = 0;
  let lastKey = null;
  let last = null;
  for (let from = 0; wanted.length > 0 && from + wanted.length <= words.length; from += 1) {
    const { run } = words[from];
    if (!wanted.every((word, offset) => words[from + offset].word === word && words[from + offset].run === run)) continue;
    const covered = [...new Set(words.slice(from, from + wanted.length).map((entry) => entry.cueIndex))];
    // Later starts never cover earlier cues, so equal spans are next to each other.
    const key = `${covered[0]}-${covered.at(-1)}`;
    if (key === lastKey) {
      if (last) last.count += 1;
      continue;
    }
    lastKey = key;
    total += 1;
    last = null;
    if (results.length === CAPTION_MAX_RESULTS) continue;
    const matched = covered.map((index) => cues[index]);
    last = { key, startSec: matched[0].start, endSec: Math.max(...matched.map((cue) => cue.end)), cues: matched, count: 1 };
    results.push(last);
  }
  return { results, total, reason: null };
}

/**
 * The source In and Out that hold a match, on whole frames (In at or before the first word, Out at or after the last),
 * as `{ inSec, outSec, clipped }`; or `{ reason }`. An unknown length is refused, as the source monitor refuses it.
 */
export function captionMarkRange({ startSec, endSec }, { durationSec, fps } = {}) {
  if (!(Number.isFinite(durationSec) && durationSec > 0)) {
    return { reason: 'The length of this source is not known. Wait for the video to load before marking a range.' };
  }
  const rate = Number.isFinite(fps) && fps > 0 ? fps : null;
  const lastOut = rate ? Math.floor(durationSec * rate + FRAME_SLACK) / rate : durationSec;
  const inSec = rate ? Math.floor(startSec * rate + FRAME_SLACK) / rate : startSec;
  const wantedOut = rate ? Math.ceil(endSec * rate - FRAME_SLACK) / rate : endSec;
  const outSec = Math.min(wantedOut, lastOut);
  if (outSec - inSec < minTrimSec(rate) - FRAME_SLACK) return { reason: 'Less than one frame of this match is inside the source.' };
  return { inSec, outSec, clipped: endSec > durationSec + FRAME_SLACK };
}
