/**
 * Music Video — timed lyric cues + musical-phrase annotations (#8964).
 *
 * Both lists live on the project record (`lyricCues`, `phrases`) and are
 * whole-list replaced by a project PATCH, so the director can edit, retime, or
 * delete any entry. This module owns the storage-agnostic pieces: importing
 * cue text (LRC / SRT / WebVTT / plain lines), normalizing an edited list so it
 * always persists a stable id and a sane time range, and invalidating the
 * timings when the project's audio source changes.
 *
 * Timings are alignment DERIVED from one specific audio file; the text is the
 * director's own. So an audio-source change keeps every line and label but
 * clears their times (`startSec`/`endSec` → null) and any word timings — the
 * planner then ignores them until they are re-timed against the new track,
 * instead of cutting the new song on the old song's lyric positions.
 */

import { randomUUID } from 'node:crypto';
import { trimTo } from '../../lib/textUtils.js';
import { parseLyricSheet } from '../../lib/lyricMarkers.js';
import { round3 } from '../../lib/primitives/roundNumber.js';

const MAX_CUE_TEXT = 500;
const MAX_SEC = 36000;

/**
 * Comparison key for one sung word: lower case, letters and digits only.
 * Apostrophes drop out entirely, so a sheet's curly `I’m` and a recognizer's
 * straight `I'm` compare equal, and accented letters survive (`café`).
 */
export const lyricKey = (word) => String(word || '').toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '');

/** One sung word: the director's spelling plus its comparison key. */
export function lyricTokens(text) {
  return String(text || '').split(/\s+/).filter(Boolean).map((w) => {
    const key = lyricKey(w);
    return key ? { w, key } : null;
  }).filter(Boolean);
}

function toTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_SEC
    ? round3(value)
    : null;
}

// A range with an end before its start keeps the start and drops the end —
// the start is what the planner cuts on; a missing end is derived from the next
// cue at plan time.
function normalizeRange(entry) {
  const startSec = toTime(entry?.startSec);
  const end = toTime(entry?.endSec);
  return { startSec, endSec: startSec != null && end != null && end > startSec ? end : null };
}

// Keep each entry's id (minting one for a new or duplicated entry) so a
// whole-list replace still addresses the same rows; `shape` returns the
// entry's authored fields, or null to drop it.
function normalizeList(list, prefix, shape) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    const fields = entry && typeof entry === 'object' ? shape(entry) : null;
    if (!fields) continue;
    const given = typeof entry.id === 'string' && entry.id && !seen.has(entry.id) ? entry.id : null;
    const id = given || `${prefix}-${randomUUID()}`;
    seen.add(id);
    out.push({ id, ...fields, ...normalizeRange(entry) });
  }
  return out;
}

// Word timings belong to the current spelling. A text edit drops them; a
// boundary nudge (same words, new times) keeps them. One bad entry drops the
// list rather than persisting a partial karaoke line.
function normalizeWords(text, words) {
  const tokens = lyricTokens(text);
  if (!Array.isArray(words) || words.length === 0 || words.length !== tokens.length) return null;
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const startSec = toTime(word?.startSec);
    const endSec = toTime(word?.endSec);
    const conf = ['matched', 'interpolated', 'manual'].includes(word?.conf) ? word.conf : null;
    if (!conf || startSec == null || endSec == null || endSec < startSec || word.w !== tokens[i].w) return null;
    out.push({ w: tokens[i].w, startSec, endSec, conf });
  }
  return out;
}

/** Normalize an edited cue list: keep ids, trim text, drop empty lines. Order is kept (lyric order). */
export const normalizeLyricCues = (cues) => normalizeList(cues, 'lc', (cue) => {
  const text = trimTo(cue.text, MAX_CUE_TEXT);
  if (!text) return null;
  const words = normalizeWords(text, cue.words);
  const matched = Number.isFinite(cue.matched) && cue.matched >= 0 && cue.matched <= 1
    ? { matched: cue.matched } : {};
  const silentWords = words && Array.isArray(cue.silentWords)
    ? [...new Set(cue.silentWords.filter((index) => Number.isInteger(index) && index >= 0 && index < words.length))].sort((a, b) => a - b)
    : [];
  const voice = typeof cue.voice === 'string' ? trimTo(cue.voice.replace(/\s+/g, ' ').trim(), 60) : '';
  return {
    text,
    ...(voice ? { voice } : {}),
    // Track cues only: a person set this start, so a new alignment keeps it. A project's cues never carry it.
    ...(cue.startSet === true && toTime(cue.startSec) != null ? { startSet: true } : {}),
    ...(words ? { words, ...(cue.suspect === true ? { suspect: true } : {}), ...(cue.unconfirmed === true ? { unconfirmed: true } : {}), ...(silentWords.length ? { silentWords } : {}) } : {}),
    ...matched,
  };
});

const finiteSec = (n) => typeof n === 'number' && Number.isFinite(n);
const timedWords = (cue) => {
  const words = Array.isArray(cue?.words) ? cue.words : [];
  return words.length && words.every((w) => finiteSec(w?.startSec) && finiteSec(w?.endSec) && w.endSec > w.startSec) ? words : null;
};

/**
 * The time a lyric line really spans: its own window widened to cover its
 * word timings, or null when it has neither a window nor timed words. A line's
 * window often comes from the song's line timestamps while its words come from
 * forced alignment on the vocal, so a word can start or end a little outside
 * it. The lyric renderer times each line from its words, so this is the span
 * the viewer sees.
 */
function lyricCueSpan(cue) {
  const words = timedWords(cue);
  const own = finiteSec(cue?.startSec) && finiteSec(cue?.endSec) && cue.endSec > cue.startSec ? cue : null;
  if (!words) return own ? { startSec: own.startSec, endSec: own.endSec } : null;
  const first = words[0].startSec;
  const last = Math.max(...words.map((w) => w.endSec));
  return { startSec: Math.min(own?.startSec ?? first, first), endSec: Math.max(own?.endSec ?? last, last) };
}

// A playable line can widen to fit forced-aligned words, but every word must fit the master.
export function hasPlayableLyricWordTimings(cue, durationSec) {
  const words = timedWords(cue);
  if (!words || !finiteSec(durationSec) || words.some((word) => word.startSec < 0 || word.endSec > durationSec)) return false;
  const { startSec, endSec } = lyricCueSpan(cue);
  return startSec >= 0 && endSec <= durationSec;
}

/** Normalize an edited phrase list: keep ids, trim label/intent. */
export const normalizePhrases = (phrases) => normalizeList(phrases, 'mp', (phrase) => ({
  label: trimTo(phrase.label, 120),
  intent: trimTo(phrase.intent, 2000),
}));

/** Clear the audio-derived timings on every cue/phrase, keeping the authored text. */
export function invalidateTimedText(project) {
  const clearTimes = (list) => (Array.isArray(list) ? list.map((e) => ({ ...e, startSec: null, endSec: null })) : list);
  // `words` is derived from the same audio as the line times. Drop the key so
  // a later sync does not treat stale karaoke timings as still current.
  const clearCues = (list) => (Array.isArray(list) ? list.map((e) => {
    const next = { ...e, startSec: null, endSec: null };
    delete next.words;
    delete next.matched;
    delete next.suspect;
    delete next.unconfirmed;
    delete next.silentWords;
    return next;
  }) : list);
  return {
    ...(Array.isArray(project.lyricCues) ? { lyricCues: clearCues(project.lyricCues) } : {}),
    ...(Array.isArray(project.phrases) ? { phrases: clearTimes(project.phrases) } : {}),
  };
}

// `[mm:ss]`, `[mm:ss.xx]`, `[mm:ss:xx]` and `[h:mm:ss.xxx]` all appear in the wild.
// The hours group needs the `.xxx` tail, or `[mm:ss:xx]` would read as hours.
export const LRC_STAMP = /\[(?:(\d{1,2}):(?=\d{1,2}:\d{1,2}\.))?(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
// A sheet is LRC only when a line starts with a stamp `parseLrc` can read:
// `[0:08 — Chorus]` is a section tag in a plain sheet.
const LRC_LINE = new RegExp(`^\\s*${LRC_STAMP.source}`, 'm');
const LRC_OFFSET = /^\s*\[offset:\s*([+-]?\d+)\s*\]\s*$/i;
const SRT_TIMING = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;
const VTT_SHORT_TIMING = /(\d{1,2}):(\d{2})[.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2})[.](\d{1,3})/;

const fraction = (digits) => (digits ? Number(digits) / 10 ** digits.length : 0);

function parseLrc(text) {
  let offsetSec = 0;
  const stamped = [];
  for (const line of text.split(/\r?\n/)) {
    const offset = line.match(LRC_OFFSET);
    // LRC offset is milliseconds; a positive offset shows lyrics sooner.
    if (offset) { offsetSec = -Number(offset[1]) / 1000; continue; }
    // Metadata tags ([ar:…], [ti:…]) carry no mm:ss stamp, so they fall out here.
    const stamps = [...line.matchAll(LRC_STAMP)];
    if (stamps.length === 0) continue;
    const lyric = line.replace(LRC_STAMP, '').replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '').trim();
    for (const m of stamps) {
      stamped.push({ t: Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + fraction(m[4]), text: lyric });
    }
  }
  stamped.sort((a, b) => a.t - b.t);
  // An empty-text stamp is a timed gap marker: it ends the previous line.
  const cues = [];
  for (let i = 0; i < stamped.length; i++) {
    const { t, text: lyric } = stamped[i];
    if (!lyric) continue;
    const next = stamped[i + 1];
    const startSec = Math.max(0, t + offsetSec);
    cues.push({ text: lyric, startSec, endSec: next ? Math.max(0, next.t + offsetSec) : null });
  }
  return cues;
}

function parseSrt(text) {
  const cues = [];
  for (const block of text.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const timingIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingIdx < 0) continue;
    const long = lines[timingIdx].match(SRT_TIMING);
    const short = long ? null : lines[timingIdx].match(VTT_SHORT_TIMING);
    let startSec;
    let endSec;
    if (long) {
      startSec = Number(long[1]) * 3600 + Number(long[2]) * 60 + Number(long[3]) + fraction(long[4]);
      endSec = Number(long[5]) * 3600 + Number(long[6]) * 60 + Number(long[7]) + fraction(long[8]);
    } else if (short) {
      startSec = Number(short[1]) * 60 + Number(short[2]) + fraction(short[3]);
      endSec = Number(short[4]) * 60 + Number(short[5]) + fraction(short[6]);
    } else {
      continue;
    }
    // Strip inline markup (<i>, <v Speaker>, {\an8}) that subtitle files carry.
    const lyric = lines.slice(timingIdx + 1).join(' ').replace(/<[^>]*>|\{[^}]*\}/g, '').trim();
    if (lyric) cues.push({ text: lyric, startSec, endSec });
  }
  return cues;
}


function detectLyricsFormat(text) {
  if (/-->/.test(text)) return 'srt';
  if (LRC_LINE.test(text)) return 'lrc';
  return 'text';
}

/**
 * Parse pasted/imported lyric text into cue inputs (not yet id'd — run the
 * result through `normalizeLyricCues`). Returns `{ format, cues, markers }`.
 * Plain text keeps its section headers and stage directions (`[Chorus]`,
 * `[Spoken, close]`) as `markers` anchored to line indices instead of sung
 * lines (lyricMarkers.js); timed formats carry none.
 */
export function parseLyricCues(text, format = 'auto') {
  const source = typeof text === 'string' ? text : '';
  const resolved = format === 'auto' || !format ? detectLyricsFormat(source) : format;
  if (resolved === 'lrc') return { format: resolved, cues: parseLrc(source), markers: [] };
  if (resolved === 'srt') return { format: resolved, cues: parseSrt(source), markers: [] };
  const { cues, markers } = parseLyricSheet(source);
  return { format: resolved, cues, markers };
}

// ---- Serializers (#23603): the inverse of `parseLyricCues` for LRC / SRT / WebVTT. ----

const DEFAULT_CUE_SEC = 3;
const clockText = (text) => String(text ?? '').replace(/\s+/g, ' ').replace(/-->/g, '->').trim();

/**
 * Timed, sorted lines ready to serialize: untimed or blank cues are dropped, and a line that
 * overlaps the next one is cut where the next begins. A missing end falls back to the next
 * start (or `DEFAULT_CUE_SEC` for the last line), so every line has a positive span.
 */
function serializableCues(cues) {
  const timed = (Array.isArray(cues) ? cues : [])
    .map((cue) => ({ cue, text: clockText(cue?.text), startSec: cue?.startSec }))
    .filter((entry) => entry.text && finiteSec(entry.startSec) && entry.startSec >= 0)
    .sort((a, b) => a.startSec - b.startSec);
  return timed.map((entry, index) => {
    const next = timed.slice(index + 1).find((later) => later.startSec > entry.startSec);
    const own = finiteSec(entry.cue.endSec) && entry.cue.endSec > entry.startSec ? entry.cue.endSec : null;
    const ceiling = next ? next.startSec : null;
    const endSec = own != null
      ? (ceiling != null ? Math.min(own, ceiling) : own)
      : (ceiling ?? entry.startSec + DEFAULT_CUE_SEC);
    return { ...entry, endSec };
  });
}

const pad = (n, width) => String(n).padStart(width, '0');

function lrcStamp(sec, open = '[', close = ']') {
  const centis = Math.round(sec * 100);
  return `${open}${pad(Math.floor(centis / 6000), 2)}:${pad(Math.floor(centis / 100) % 60, 2)}.${pad(centis % 100, 2)}${close}`;
}

function clockStamp(sec, separator) {
  const ms = Math.round(sec * 1000);
  return `${pad(Math.floor(ms / 3600000), 2)}:${pad(Math.floor(ms / 60000) % 60, 2)}:${pad(Math.floor(ms / 1000) % 60, 2)}${separator}${pad(ms % 1000, 3)}`;
}

/**
 * LRC text, one `[mm:ss.xx]line` per cue. A gap before the next line (or after the last) gets an
 * empty stamp so `parseLyricCues` recovers each line's end. `enhancedWordTimestamps` adds
 * `<mm:ss.xx>` word stamps to lines that carry word timings.
 */
export function formatLrc(cues, { enhancedWordTimestamps = false } = {}) {
  const lines = [];
  const entries = serializableCues(cues);
  entries.forEach((entry, index) => {
    const words = enhancedWordTimestamps ? timedWords(entry.cue) : null;
    const text = words && words.map((w) => w.w).join(' ') === entry.text
      ? words.map((w) => `${lrcStamp(w.startSec, '<', '>')}${w.w}`).join(' ')
      : entry.text;
    lines.push(`${lrcStamp(entry.startSec)}${text}`);
    const next = entries[index + 1];
    if (!next || Math.round(next.startSec * 100) > Math.round(entry.endSec * 100)) lines.push(lrcStamp(entry.endSec));
  });
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/** SubRip text: numbered blocks with `HH:MM:SS,mmm --> HH:MM:SS,mmm` timings. */
export function formatSrt(cues) {
  return serializableCues(cues)
    .map((entry, index) => `${index + 1}\n${clockStamp(entry.startSec, ',')} --> ${clockStamp(entry.endSec, ',')}\n${entry.text}\n`)
    .join('\n');
}

/** WebVTT text: a `WEBVTT` header, then `HH:MM:SS.mmm --> HH:MM:SS.mmm` cue blocks. */
export function formatVtt(cues) {
  const body = serializableCues(cues)
    .map((entry) => `${clockStamp(entry.startSec, '.')} --> ${clockStamp(entry.endSec, '.')}\n${entry.text}\n`)
    .join('\n');
  return body ? `WEBVTT\n\n${body}` : 'WEBVTT\n';
}
