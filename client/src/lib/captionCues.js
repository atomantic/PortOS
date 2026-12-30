/**
 * Strict SRT / WebVTT parsing to timed plain-text cues, for searching dialogue in a source take.
 *
 * Unlike `server/lib/vttTranscript.js`, which turns a caption file into prose, this keeps every timing and repeated
 * line, and refuses a file it cannot read exactly: a skipped or guessed time would mark other frames than the spoken
 * ones. A cue is `{ start, end, text }` in seconds, in start order. Text is never markup to render.
 */

import { cleanCaptionLine } from '../../../server/lib/vttTranscript.js';

export const CAPTION_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const CAPTION_MAX_CUES = 20_000;
export const CAPTION_CUE_MAX_CHARS = 5_000;

const TIMING = {
  srt: /^(\d{1,3}):([0-5]\d):([0-5]\d)[,.](\d{3})[ \t]+-->[ \t]+(\d{1,3}):([0-5]\d):([0-5]\d)[,.](\d{3})(?:[ \t]+[^\s:]+:\S+)*$/,
  vtt: /^(?:(\d{2,3}):)?([0-5]\d):([0-5]\d)[,.](\d{3})[ \t]+-->[ \t]+(?:(\d{2,3}):)?([0-5]\d):([0-5]\d)[,.](\d{3})(?:[ \t]+[^\s:]+:\S+)*$/,
};
const VTT_METADATA = /^(NOTE|STYLE|REGION)(?:[ \t]|$)/;
// SRT files carry ASS position codes such as `{\an8}`.
const ASS_OVERRIDE = /\{\\[^{}]*\}/g;

const plainText = (lines) => cleanCaptionLine(lines.join(' ').replace(ASS_OVERRIDE, ''));
const byTime = (a, b) => a.start - b.start || a.end - b.end;
const seconds = (h, m, s, ms) => Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;

/** Runs of non-blank lines, each with the file line number it starts on. */
function blocksOf(text) {
  const blocks = [];
  let open = null;
  text.split(/\r\n?|\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line) {
      open = null;
      return;
    }
    if (!open) {
      open = { number: index + 1, lines: [] };
      blocks.push(open);
    }
    open.lines.push(line);
  });
  return blocks;
}

/** `{ cues }` from the contents of a `.srt` or `.vtt` file, or `{ error }` that says what to fix. */
export function parseCaptionFile(contents, fileName = '') {
  const format = /\.(srt|vtt)$/i.exec(fileName)?.[1].toLowerCase();
  if (!format) return { error: 'Choose a .srt or .vtt caption file.' };
  const text = String(contents ?? '').replace(/^\uFEFF/, '');
  if (!text.trim()) return { error: 'This caption file is empty.' };
  // NUL means binary or UTF-16; U+FFFD is what reading another encoding as UTF-8 leaves behind.
  if (text.includes('\u0000') || text.includes('\uFFFD')) return { error: 'This file is not UTF-8 text. Save it as UTF-8 and attach it again.' };

  const blocks = blocksOf(text);
  if (format === 'vtt') {
    const header = /^WEBVTT(?:[ \t]|$)/.test(text.split(/\r\n?|\n/, 1)[0]) ? blocks.shift() : null;
    if (!header) return { error: 'A .vtt file must start with the line WEBVTT.' };
    if (header.lines.some((line) => line.includes('-->'))) return { error: 'Add a blank line between the WEBVTT header and the first cue.' };
  }

  const cues = [];
  let count = 0;
  for (const { number, lines } of blocks) {
    const timingAt = lines[0].includes('-->') ? 0 : 1;
    if (format === 'vtt' && VTT_METADATA.test(lines[0]) && !lines[1]?.includes('-->')) continue;
    if (!lines[timingAt]?.includes('-->')) return { error: `Line ${number}: expected a cue with a "start --> end" time.` };
    const line = number + timingAt;
    const times = TIMING[format].exec(lines[timingAt]);
    if (!times) {
      const example = format === 'srt' ? '00:00:01,000 --> 00:00:02,500' : '00:01.000 --> 00:02.500';
      return { error: `Line ${line}: this time is not valid. Write it as ${example}.` };
    }
    const start = seconds(...times.slice(1, 5));
    const end = seconds(...times.slice(5, 9));
    if (end <= start) return { error: `Line ${line}: the cue must end after it starts.` };
    const body = lines.slice(timingAt + 1);
    if (body.some((part) => part.includes('-->'))) return { error: `Line ${line}: add a blank line before the next cue.` };
    // Counted before the markup is removed, which takes too long on a very long line of "<".
    if (body.join(' ').length > CAPTION_CUE_MAX_CHARS) return { error: `Line ${line}: this cue has more than ${CAPTION_CUE_MAX_CHARS} characters.` };
    count += 1;
    if (count > CAPTION_MAX_CUES) return { error: `This file has more than ${CAPTION_MAX_CUES} cues.` };
    const cueText = plainText(body);
    if (cueText) cues.push({ start, end, text: cueText });
  }
  if (cues.length === 0) return { error: 'This file has no caption text.' };
  return { cues: cues.sort(byTime) };
}

/** The usable cues among those a source already carries, under the same rules, and how many were left out. */
export function usableCaptionCues(cues) {
  if (!Array.isArray(cues)) return { cues: [], skipped: 0 };
  const usable = [];
  for (const cue of cues) {
    const { start, end } = cue ?? {};
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || typeof cue.text !== 'string' || cue.text.length > CAPTION_CUE_MAX_CHARS) continue;
    const text = plainText([cue.text]);
    if (text && usable.length < CAPTION_MAX_CUES) usable.push({ start, end, text });
  }
  return { cues: usable.sort(byTime), skipped: cues.length - usable.length };
}
