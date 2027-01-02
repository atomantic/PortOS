/**
 * Keep a track's lyric sheet and its timed lines together (#28357). Pure.
 *
 * `carryHandWork` gives a re-alignment the line starts and word times a person set.
 * `correctSheetLine` writes a line corrected in the timed list back into the sheet.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { alignSheetToCues } from '../../lib/lyricMarkers.js';
import { isHandTimedLine, isManualWord } from '../../lib/musicVideo/musicVideoManualWords.js';
import { LYRICS_MAX } from '../../lib/trackLimits.js';
import { lyricTokens, parseLyricCues } from '../musicVideo/timedText.js';

const lineKey = (cue) => lyricTokens(cue?.text).map((token) => token.key).join(' ');
const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

/** The take that plays `audioFilename`, so a long job stays on it when another take becomes active. */
export const takeIdOf = (track, audioFilename) => track.renders?.findLast((render) => render.audioFilename === audioFilename)?.id;

/** The stored line index for each sheet line with the same words, or -1. */
function pairSameText(sheetCues, storedCues) {
  const sheetKeys = sheetCues.map(lineKey);
  const storedKeys = storedCues.map(lineKey);
  return alignSheetToCues(sheetKeys, storedKeys).toCue
    .map((index, line) => (index >= 0 && sheetKeys[line] === storedKeys[index] ? index : -1));
}

/**
 * Sheet lines ready to align: a line whose words did not change keeps its stored id, the word
 * times set by hand, and its start when a person set it. Everything else aligns fresh.
 */
export function carryHandWork(sheetCues, storedCues) {
  if (!Array.isArray(storedCues) || storedCues.length === 0) return sheetCues;
  const pairs = pairSameText(sheetCues, storedCues);
  return sheetCues.map((cue, line) => {
    const stored = storedCues[pairs[line]];
    if (!stored) return cue;
    const next = { ...cue, ...(stored.id ? { id: stored.id } : {}) };
    if (stored.words?.some(isManualWord)) next.words = stored.words;
    if (stored.startSet === true && typeof stored.startSec === 'number') {
      next.startSet = true;
      next.startSec = stored.startSec;
      if (!(next.endSec > next.startSec)) next.endSec = null;
    }
    // The aligner keeps a fully hand-timed line whole, so it needs the line's own times.
    return isHandTimedLine(next) ? { ...next, startSec: stored.startSec, endSec: stored.endSec } : next;
  });
}

const TAG = String.raw`\[[^\]\n]*\]|<[^>\n]*>|\{[^}\n]*\}`;
const TAGS = new RegExp(TAG, 'g');
const escaped = (word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every sheet text where one occurrence of the line `from` reads `to`; tags inside the line stay. */
function* rewrites(sheet, from, to) {
  const before = from.split(' ');
  const after = to.split(' ');
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  const last = before.length - tail;
  const words = after.slice(head, after.length - tail).join(' ');
  // The gaps are captured so each word's offset is known.
  const line = new RegExp(`(?<![\\p{L}\\p{N}])${before.map(escaped).join(`((?:\\s|${TAG})+)`)}(?![\\p{L}\\p{N}])`, 'gu');
  for (let match = line.exec(sheet); match; match = line.exec(sheet)) {
    const starts = [match.index];
    before.forEach((word, index) => starts.push(starts[index] + word.length + (match[index + 1]?.length ?? 0)));
    const left = sheet.slice(0, starts[head]);
    if (head === last) {
      const right = sheet.slice(starts[head]);
      yield head === before.length ? `${left} ${words}${right}` : `${left}${words} ${right}`;
    } else {
      const end = starts[last - 1] + before[last - 1].length;
      const kept = (sheet.slice(starts[head], end).match(TAGS) ?? []).map((tag) => `${tag} `).join('');
      const right = sheet.slice(end);
      if (words) yield `${left}${kept}${words}${right}`;
      else yield tail ? `${left}${kept}${right.trimStart()}` : `${`${left}${kept}`.trimEnd()}${right}`;
    }
    line.lastIndex = match.index + 1;
  }
}

/**
 * The sheet with the line behind `cues[index]` reading `text`. Headers, blank lines, singer names,
 * stage directions and every other line stay as they are. A sheet that no longer holds the line's
 * old text was rewritten since the alignment, so it is returned unchanged, and so is a timed sheet
 * (LRC, SRT) where one text serves several lines. Refuses text a plain sheet would read as
 * something other than this one sung line.
 */
export function correctSheetLine(sheet, cues, index, text) {
  const parsed = parseLyricCues(sheet);
  const line = pairSameText(parsed.cues, cues).indexOf(index);
  if (line < 0) return sheet;
  const from = oneLine(parsed.cues[line].text);
  const to = oneLine(text);
  if (from === to) return sheet;
  const shape = ({ format, cues: lines, markers }, change = (value) => value) => JSON.stringify([
    format, markers, lines.map((cue, at) => ({ ...cue, text: change(oneLine(cue.text), at) })),
  ]);
  const wanted = shape(parsed, (value, at) => (at === line ? to : value));
  for (const candidate of rewrites(sheet, from, to)) {
    if (shape(parseLyricCues(candidate)) !== wanted) continue;
    if (candidate.length <= LYRICS_MAX) return candidate;
    break;
  }
  if (parsed.format !== 'text') return sheet;
  throw new ServerError('The song\'s lyrics cannot hold that text as one sung line. Change the line in the song\'s lyrics, then align again.',
    { status: 422, code: 'LYRIC_LINE_NOT_WRITABLE' });
}
