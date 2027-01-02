/** Parse a screenplay into timed Film shots and spoken and sound cues, with stable blocking identities. */
import { CREDITS_OUTRO_BG_IMAGE_PATTERN, normalizeCreditsOutro } from '../musicVideo/musicVideoCreditsOutro.js';
import { TAKE_REASONS, normalizeTakeReasons } from '../productionRules/takeReasons.js';
import { FILM_SHOT_ID_PATTERN } from './filmPrevizVocabulary.js';

const heading = /^(?:INT\.?\/EXT|INT|EXT|I\/E|EST)\.?\s+/i;
const marker = /^\[\[SHOT\s+([\w-]+)\s+(\d+(?:\.\d{1,3})?)s(?:\s*\|\s*(.*?))?\]\]$/i;
const chapterMarker = /^\[\[CHAPTER\s+([a-z][a-z0-9-]{0,63})\s*\|\s*([^[\]\r\n]{1,120}?)\s*\]\]$/i;
const creditsMarker = /^\[\[CREDITS (%[A-Z0-9][^[\]\r\n]*)\]\]$/i;
const sound = /^\[\[SOUND\s+(.+?)\]\]$/i;
// Script text may come from an import. A take can only name a gallery file.
const take = /^\[\[TAKE\s+([\w-][\w.-]*\.(png|webp|jpe?g|mp4|mov|m4v|webm))(?:\s*\|\s*(.+?))?\]\]$/i;
const FILM_TAKE_REVIEWS = ['approved', 'rejected'];
// Why a take was rejected: reason tags at the end of its label. Not a field of their own, because an older
// PortOS that syncs the script reads a fourth field as a broken note and refuses to render the film.
const reasonTags = new RegExp(`(?:^|\\s+)#(?:${TAKE_REASONS.map(({ id }) => id).join('|')})(?=\\s|$)`, 'gi');
// The director's note on a take for the next attempt, inside the label for the same reason. The characters that
// would end the note line, split its fields or read as a reason tag are written as %XX.
const takeNotePart = /\s*\{next:([^{}]*)\}/i;
export const FILM_TAKE_NOTE_MAX = 500;
const cleanTakeNote = text => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, FILM_TAKE_NOTE_MAX).trim();
const encodeTakeNote = text => text.replace(/[%|[\]#{}]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
const decodeTakeNote = text => text.replace(/%(23|25|5B|5D|7B|7C|7D)/gi, (_match, hex) => String.fromCharCode(parseInt(hex, 16)));
// A frame or clip saved from a shot's 3D blocking, for a generator to follow. It is written as rejected, because that is
// what keeps a take out of the cut on every version of PortOS. The tag in its label says that nobody turned it down.
// Only an approved one is in the cut: without a review it is written and read as rejected.
const rehearsalTag = /(?:^|\s+)#rehearsal(?=\s|$)/gi;

// The one writer of a saved take's line. A review is the third field, so a reviewed take with nothing else to say repeats its filename as the label.
// The tag comes from `rehearsal` alone, never from a label that somebody typed.
function takeLine({ filename, label = '', note = '', rehearsal = false, reasons = [], review = null }) {
  const name = label.replace(rehearsalTag, '').trim();
  const verdict = review ?? (rehearsal ? 'rejected' : null);
  const text = [name || (verdict && !note && !rehearsal ? filename : ''), note ? `{next:${encodeTakeNote(note)}}` : '',
    rehearsal ? '#rehearsal' : '', ...reasons.map(id => `#${id}`)].filter(Boolean).join(' ');
  return `[[TAKE ${filename}${text ? ` | ${text}` : ''}${verdict ? ` | ${verdict}` : ''}]]`;
}
// A director's note: any `[[...]]` span that is not a reserved SHOT, SOUND, TAKE or CHAPTER marker.
// It stays in the script text but never reaches an action line, prompt, voice line or runtime estimate.
const NOTE_SPAN = /\[\[(?!(?:SHOT|SOUND|TAKE|CHAPTER)\b)[^[\]\r\n]*\]\]/gi;
const FILM_NOTE_MAX = 500;
const noteText = span => span.slice(2, -2).trim().replace(/^NOTE\b\s*/i, '');
// The lookahead keeps end cards and transitions above a text line out of the cast.
const speaker = /^(?!(?:THE END|FADE IN|FADE OUT|CUT TO BLACK|TITLE CARD)\.?\s*(?:\(|$))\p{Lu}[\p{Lu}\p{M} .’'\d-]*(?:\([^)]+\))?$/u;
const voiceOver = /\(V\.?\s*O\.?\)/i;
// `(at +1.5s)` under a speaker: the line starts that many seconds from its shot's start. It is written as a wryly, not as
// a new `[[...]]` note, because an older PortOS that syncs the script already keeps those out of the spoken text.
// A decimal comma, a leading point and the minus or en dash a word processor types are read too, but never written.
const lineStartNote = /^\(at\s+([+\-\u2212\u2013]?)(\d{1,4}(?:[.,]\d{1,3})?|[.,]\d{1,3})\s*s\)$/i;
const serializeLineStart = sec => `(at ${sec < 0 ? '-' : '+'}${Math.abs(sec)}s)`;

const serializeCreditsCard = (card) => `[[CREDITS ${encodeURIComponent(JSON.stringify(card))}]]`;

function readCreditsCard(line) {
  if (!line.startsWith('[[CREDITS ')) return null;
  const match = line.match(creditsMarker);
  if (!match) return null;
  try {
    const { credits, artworkImageId = null } = JSON.parse(decodeURIComponent(match[1]));
    const normalized = normalizeCreditsOutro(credits);
    if (!normalized || (artworkImageId != null && !CREDITS_OUTRO_BG_IMAGE_PATTERN.test(artworkImageId))) return null;
    return { credits: normalized, artworkImageId };
  } catch {
    return null;
  }
}

// `lines` are `{ text, raw, start }`: the text left of the source line `raw` at offset `start`. A spoken block also says where
// its name line ends and, with a start note, its seconds and span. That note is timing: it never reaches a reader as text.
// The first one counts; `others` are further ones under the same name.
function readBlocks(lines) {
  const action = [], narration = [], dialogue = [], blocks = [];
  const paragraphs = [];
  let open = null;
  for (const line of lines) {
    if (!line.text) open = null;
    else if (open) open.push(line);
    else paragraphs.push(open = [line]);
  }
  const textOf = (part) => part.map(line => line.text).join('\n');
  for (const [first, ...speech] of paragraphs) {
    if (speech.length && speaker.test(first.text)) {
      const line = { name: first.text, text: textOf(speech.filter(({ text }) => !lineStartNote.test(text))) };
      (voiceOver.test(line.name) ? narration : dialogue).push(line);
      const [note, ...others] = speech.filter(({ text }) => lineStartNote.test(text)).map(readLineStart);
      blocks.push({ ...line, nameEnd: first.start + first.raw.replace(/\r$/, '').length, ...(note ? { startNote: { ...note, others } } : {}) });
    } else {
      const text = textOf([first, ...speech]);
      action.push(text);
      blocks.push({ text });
    }
  }
  return { action: action.join('\n\n'), narration, dialogue, blocks };
}

function readLineStart({ text, raw, start }) {
  const [, sign, sec] = text.match(lineStartNote);
  // A director's note on the same line can hold brackets of its own.
  const own = raw.replace(NOTE_SPAN, span => ' '.repeat(span.length));
  return { text, sec: Number(sec.replace(',', '.')) * (!sign || sign === '+' ? 1 : -1), start: start + own.indexOf('('), end: start + own.indexOf(')') + 1 };
}

// A script without shot notes gets one provisional shot per scene. Never infer
// hard cuts from blank lines between action, dialogue and parentheticals.
export function filmScript(body) {
  const scenes = [], sections = [], chapters = [], issues = [], filmNotes = [];
  let pendingNotes = [];
  const chapterIds = new Set();
  const ids = new Set();
  let label = 'Opening', section = null, startSec = 0;
  let note = null, creditsCard = null, lines = [], sounds = [], takes = [];
  let offset = 0, sourceStart = 0, chapter = null, headingStart = 0, markerStart = 0;
  function flush(end) {
    const blocks = readBlocks(lines);
    lines = [];
    if (!note && !sounds.length && !blocks.action && !blocks.dialogue.length && !blocks.narration.length) {
      // Notes with no shot yet belong to the film; later ones wait for the next shot.
      if (!scenes.length) { filmNotes.push(...pendingNotes); pendingNotes = []; }
      return;
    }
    const number = scenes.length + 1;
    const sceneId = note?.[1] ?? `auto-${number}`;
    const duration = note ? Number(note[2]) : 8;
    if (ids.has(sceneId)) issues.push(`Shot ID “${sceneId}” appears twice.`);
    if (duration < 0.1 || duration > 3600) issues.push(`Shot ${sceneId} needs a duration from 0.1 to 3600 seconds.`);
    ids.add(sceneId);
    const endSec = Math.round((startSec + duration) * 1000) / 1000;
    if (!section) {
      section = { label, startSec, sourceStart: headingStart, number: sections.length + 1 };
      sections.push(section);
    }
    section.endSec = endSec;
    // Keep headers, leading media notes and the separator before the next
    // shot outside the editable excerpt. Offsets refer to the original text.
    const sourceEnd = sourceStart + body.slice(sourceStart, end).trimEnd().length;
    if (!chapter) {
      chapter = { id: null, title: 'Opening', sourceStart: headingStart, startSec, endSec: startSec, shotCount: 0 };
      chapters.push(chapter);
    }
    chapter.shotCount += 1;
    chapter.endSec = endSec;
    scenes.push({ sceneId, number, heading: label, section: section.number, chapterId: chapter.id, startSec, endSec, sourceStart, sourceEnd,
      markerStart: note ? markerStart : sourceStart, markerText: note?.[0] ?? '', seconds: note?.[2] ?? '8',
      direction: note?.[3] || '', estimated: !note, ...blocks, sound: sounds.join('\n'), takes, notes: pendingNotes,
      ...(creditsCard ? { creditsCard } : {}) });
    pendingNotes = [];
    startSec = endSec;
    sounds = [];
    takes = [];
    creditsCard = null;
    note = null;
  }
  let titlePage = false;
  for (const [index, raw] of body.split('\n').entries()) {
    const lineStart = offset;
    offset = Math.min(body.length, offset + raw.length + 1);
    const line = raw.trim();
    if (index === 0 && /^Title:/i.test(line)) titlePage = true;
    if (titlePage && !/^[a-z ]+:/i.test(line) && !/^\s+\S/.test(raw)) titlePage = false;
    const chapterNote = line.match(chapterMarker);
    const cut = line.match(marker);
    const cue = line.match(sound);
    const media = line.match(take);
    const credits = note && readCreditsCard(line);
    if (chapterNote && chapterNote[2].trim()) {
      flush(lineStart);
      if (chapter) chapter.sourceEnd = lineStart;
      const id = chapterNote[1].toLowerCase();
      if (chapterIds.has(id)) issues.push(`Chapter ID “${id}” appears twice.`);
      chapterIds.add(id);
      chapter = { id, title: chapterNote[2].trim(), sourceStart: lineStart, startSec, endSec: startSec, shotCount: 0 };
      chapters.push(chapter);
      headingStart = offset;
      sourceStart = offset;
      label = chapter.title;
      section = null;
      titlePage = false;
    } else if (heading.test(line)) {
      flush(lineStart);
      sourceStart = offset;
      titlePage = false;
      section = null;
      label = line;
      headingStart = lineStart;
    } else if (cut) {
      flush(lineStart);
      sourceStart = offset;
      titlePage = false;
      note = cut;
      markerStart = lineStart + raw.indexOf(line);
    } else if (cue) {
      sounds.push(cue[1]);
    } else if (credits && !creditsCard) {
      if (lineStart === sourceStart) sourceStart = offset;
      const start = lineStart + raw.indexOf(line);
      creditsCard = { ...credits, start, end: start + line.length };
    } else if (media && note) {
      if (lineStart === sourceStart) sourceStart = offset;
      const video = /^(mp4|mov|m4v|webm)$/i.test(media[2]);
      // `[[TAKE file | label | review]]`: only the optional last field is a review word.
      const [tagged = '', review, ...extra] = (media[3] ?? '').split('|').map(part => part.trim());
      const named = tagged.replace(takeNotePart, '').replace(reasonTags, '').trim();
      const label = named.replace(rehearsalTag, '').trim();
      const rehearsal = label !== named;
      const takeNote = decodeTakeNote(tagged.match(takeNotePart)?.[1] ?? '').trim();
      const verdict = extra.length ? undefined : review?.toLowerCase();
      if (review !== undefined && !FILM_TAKE_REVIEWS.includes(verdict)) {
        issues.push(`Check the note on line ${index + 1}: a take review is “approved” or “rejected”.`);
      }
      const start = lineStart + raw.indexOf(line);
      takes.push({
        name: label || media[1], video, src: `/data/${video ? 'videos' : 'images'}/${media[1]}`,
        filename: media[1], label, ...(takeNote ? { note: takeNote } : {}), ...(rehearsal ? { rehearsal } : {}),
        review: FILM_TAKE_REVIEWS.includes(verdict) ? verdict : rehearsal ? 'rejected' : null,
        reasons: normalizeTakeReasons((tagged.match(reasonTags) ?? []).map(tag => tag.trim().slice(1).toLowerCase())), start, end: start + line.length,
      });
    } else if (/^\[\[(?:SHOT|SOUND|TAKE|CHAPTER)\b/i.test(line)) {
      issues.push(`Check the note on line ${index + 1}.`);
    } else if (titlePage || (!line && lineStart === sourceStart)) {
      sourceStart = offset;
    } else {
      const spans = [...raw.matchAll(NOTE_SPAN)];
      for (const span of spans) {
        const text = noteText(span[0]);
        if (text) pendingNotes.push({ text, start: lineStart + span.index, end: lineStart + span.index + span[0].length });
      }
      const text = spans.length ? raw.replace(NOTE_SPAN, '').replace(/[ \t]{2,}/g, ' ').replace(/ ([.,;:!?])/g, '$1').trim() : line;
      if (text || !spans.length) lines.push({ text, raw, start: lineStart });
    }
  }
  flush(body.length);
  filmNotes.push(...pendingNotes);
  if (chapter) chapter.sourceEnd = body.length;
  const tracks = [['Narration', 'narration'], ['Dialogue', 'dialogue'], ['Sound', 'sound']].map(([label, key]) => ({
    label,
    cues: scenes.filter(shot => shot[key].length).map(shot => ({
      id: shot.sceneId, startSec: shot.startSec, endSec: shot.endSec,
      text: key === 'sound' ? shot.sound : shot[key].map(line => line.text).join(' '),
    })),
  })).filter(track => track.cues.length);
  return { scenes, sections, chapters, tracks, duration: startSec, issues, notes: filmNotes };
}

/** Whether a shot's `heading` is a scene heading (INT., EXT., …), not a chapter title or the "Opening" default. */
export const isFilmSceneHeading = (label) => heading.test(label);

export const isProvisionalFilmShotId = (id) => /^auto-\d+$/i.test(id);

/** A speaker without parentheticals such as (V.O.) or a final CONT'D, so one character keeps one voice. */
export const filmSpeakerName = (name) => name.replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ' ').trim()
  .replace(/(?: ?[-–—] ?| )CONT(?:['’]?D\.?|\.)$/i, '');

/**
 * Each spoken block in screen order with its shot and speaker. Wrylies such as `(quietly)` are not spoken.
 * `offsetSec` is where the script starts the line, in seconds from its shot's start: its `(at +1.5s)` note, or 0 for the
 * shot's first line. `atSec` is that as a film second, held at the film's start. Both are null for a line that
 * follows the one before it.
 */
export function filmSpokenLines(scenes) {
  return scenes.flatMap(shot => spokenBlocks(shot).map(({ block, text, offsetSec }) => ({
    shot, speaker: filmSpeakerName(block.name), text, offsetSec, atSec: offsetSec === null ? null : Math.max(0, roundMs(shot.startSec + offsetSec)),
  })));
}

function spokenBlocks(shot) {
  return shot.blocks.flatMap(block => {
    const text = block.name && block.text.split('\n').filter(line => !/^\(.*\)$/.test(line)).join(' ').trim();
    return text ? [{ block, text }] : [];
  }).map((line, index) => ({ ...line, offsetSec: line.block.startNote?.sec ?? (index ? null : 0) }));
}

/** The least time a spoken line is given when only the script times it. */
export const FILM_LINE_MIN_SEC = 0.9;

/**
 * `filmSpokenLines` in runs for an estimate of their times: a run opens at each line that starts somewhere of its own and
 * lasts to its shot's end, or until another run starts, in whichever shot. `kept` is whether its start is not just the shot's.
 */
export function filmLineRuns(spoken) {
  const runs = [];
  for (const line of spoken) {
    const before = runs.at(-1);
    if (line.atSec === null) before.lines.push(line);
    else runs.push({ shot: line.shot, startSec: line.atSec, kept: before?.shot === line.shot || line.offsetSec !== 0, lines: [line] });
  }
  const starts = runs.map((run) => run.startSec).sort((left, right) => left - right);
  return runs.map((run) => {
    const next = starts.find((sec) => sec > run.startSec) ?? Infinity;
    const endSec = Math.min(next, run.shot.endSec);
    return { ...run, endSec: run.kept || next < run.shot.endSec ? Math.max(endSec, run.startSec + run.lines.length * FILM_LINE_MIN_SEC) : endSec };
  });
}

export const filmSpeakers = (scenes) => [...new Set(filmSpokenLines(scenes).map(line => line.speaker))];

/**
 * The saved take a shot uses: the first whose review is not "rejected", or null.
 * `{ kind: 'still' }` looks for a still image specifically.
 */
export function filmDefaultTake(shot, { kind } = {}) {
  return (shot?.takes ?? []).find(item => item.review !== 'rejected' && (kind !== 'still' || !item.video)) ?? null;
}

/** Whether the director turned this take down. A 3D rehearsal is out of the cut too, but it is no failed try. */
export const isRejectedFilmTake = take => take.review === 'rejected' && !take.rehearsal;

/** Takes that a generator can start from or follow, with the 3D rehearsals first: they were made for that. */
export const rehearsalsFirst = takes => [...takes].sort((a, b) => Number(Boolean(b.rehearsal)) - Number(Boolean(a.rehearsal)));

/** A clip is also a picture; rejected takes never satisfy still coverage. */
export const hasUsableFilmPicture = shot => (shot?.takes ?? []).some(take => take.review !== 'rejected');

/** True when a shot has a clip take that is not rejected: the clip the film uses, so no clip is missing. */
export const hasUsableFilmClip = shot => (shot?.takes ?? []).some(take => take.video && take.review !== 'rejected');

// Film plays the first linked take. Move only the note contents, leaving
// cues, indentation and line endings in place even with interleaved action.
export function chooseFilmTake(body, shot, src, to = 0) {
  const index = shot.takes.findIndex(item => item.src === src);
  if (index < 0 || index === to) return body;
  const excerpt = body.slice(shot.markerStart, shot.sourceEnd);
  const notes = excerpt.split('\n').map(line => line.trim()).filter(line => take.test(line));
  if (notes.length !== shot.takes.length) return body;
  notes.splice(to, 0, ...notes.splice(index, 1));
  let next = 0;
  const updated = excerpt.split('\n').map(line => {
    const note = line.trim();
    return take.test(note) ? line.replace(note, () => notes[next++]) : line;
  });
  return body.slice(0, shot.markerStart) + updated.join('\n') + body.slice(shot.sourceEnd);
}

// A shot ID names one shot only when no other shot shares it; a duplicate leaves the edit ambiguous.
function uniqueShot(body, shotId) {
  const matches = filmScript(body).scenes.filter(scene => scene.sceneId === shotId);
  return matches.length === 1 ? matches[0] : null;
}

/** Make a shot's saved take its default (the first TAKE note). Unchanged when the shot or take is not found exactly once. */
export function moveFilmTakeFirst(body, shotId, filename) {
  const shot = uniqueShot(body, shotId);
  const saved = shot?.takes.find(item => item.filename === filename);
  return saved ? chooseFilmTake(body, shot, saved.src) : body;
}

/**
 * Make `filename` the shot's start still (its first non-rejected still) while the take the cut plays stays its default:
 * list it if it is not listed, clear a rejection of it and move its note directly after the default take.
 * Returns `body` unchanged when the shot is not exactly one explicit shot, or the still is a 3D rehearsal out of the cut.
 */
export function setFilmStartStill(body, shotId, filename, label = '') {
  let next = insertFilmTake(body, shotId, filename, label);
  let shot = uniqueShot(next, shotId);
  const listed = shot?.takes.find(item => item.filename === filename);
  if (!listed || (listed.rehearsal && listed.review === 'rejected')) return body;
  if (listed.review === 'rejected') {
    next = setFilmTakeReview(next, listed, null) ?? next;
    shot = uniqueShot(next, shotId);
  }
  const index = shot.takes.findIndex(item => item.filename === filename);
  const played = shot.takes.findIndex(item => item.review !== 'rejected' && item.filename !== filename);
  return played < 0 ? next : chooseFilmTake(next, shot, shot.takes[index].src, index < played ? played : played + 1);
}

/** A blocking identity must name exactly one explicit, non-provisional shot. */
export function stableFilmShotIds(scenes = []) {
  const ids = new Set();
  const seen = new Set();
  for (const { sceneId, estimated } of scenes) {
    if (seen.has(sceneId)) ids.delete(sceneId);
    else if (!estimated && FILM_SHOT_ID_PATTERN.test(sceneId) && !isProvisionalFilmShotId(sceneId) && !Object.hasOwn(Object.prototype, sceneId)) ids.add(sceneId);
    seen.add(sceneId);
  }
  return ids;
}

const TAKE_KIND_LABELS = { image: 'Still', video: 'Clip' };
const VIDEO_TAKE_FILE = /\.(mp4|mov|m4v|webm)$/i;

/**
 * `Still 2 · flux2` tells a shot's takes apart: n counts the shot's takes of this kind (the new one included),
 * `detail` names an edit, and the model is the tail of its id. A 3D rehearsal has its own name and count.
 */
export function filmTakeLabel(shot, { kind, modelId, detail = '', rehearsal = false }) {
  const wantVideo = kind === 'video';
  const n = (shot?.takes ?? []).filter(item => VIDEO_TAKE_FILE.test(item.filename) === wantVideo && Boolean(item.rehearsal) === rehearsal).length + 1;
  const model = typeof modelId === 'string' ? modelId.split(/[/\\]/).filter(Boolean).at(-1) : '';
  return [`${rehearsal ? '3D rehearsal' : TAKE_KIND_LABELS[kind]} ${n}`, detail, model].filter(Boolean).join(' · ');
}

/**
 * Add `[[TAKE filename | label]]` after the last TAKE note of explicit shot `shotId`, or
 * directly under its SHOT note when it has none, so the shot's default (first) take never
 * changes. `rehearsal` files it out of the cut, as a guide for a generator. Returns `body`
 * unchanged when the shot is not exactly one explicit shot, the filename is not a gallery
 * file, or the shot already lists that file.
 */
export function insertFilmTake(body, shotId, filename, label = '', { rehearsal = false } = {}) {
  const shots = filmScript(body).scenes.filter(shot => shot.sceneId === shotId);
  if (shots.length !== 1 || shots[0].estimated) return body;
  const [shot] = shots;
  // A label can't carry the note's own delimiters or a review word slot.
  const cleanLabel = String(label ?? '').replace(/[|[\]\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  const note = takeLine({ filename, label: cleanLabel, rehearsal });
  if (!take.test(note) || shot.takes.some(item => item.filename === filename)) return body;
  const last = shot.takes.at(-1);
  const at = last ? last.end : shot.markerStart + shot.markerText.length;
  const lineStart = body.lastIndexOf('\n', at - 1) + 1;
  const indent = body.slice(lineStart, at).match(/^[ \t]*/)[0];
  const lineEnd = body.indexOf('\n', at);
  const eol = lineEnd > 0 && body[lineEnd - 1] === '\r' ? '\r\n' : '\n';
  return body.slice(0, at) + eol + indent + note + body.slice(at);
}

/**
 * The takes `newBody` added to `oldBody` as `[{ shotId, filename, label, rehearsal? }]`, in the order `insertFilmTake` replays
 * them, or null when anything besides added take lines differs (so a caller never rebases over a real edit).
 */
export function filmTakeAdditions(oldBody, newBody) {
  const before = new Map(filmScript(oldBody).scenes.map(shot => [shot.sceneId, new Set(shot.takes.map(item => item.filename))]));
  const additions = filmScript(newBody).scenes.flatMap(shot => shot.takes
    .filter(item => !before.get(shot.sceneId)?.has(item.filename))
    .map(item => ({ shotId: shot.sceneId, filename: item.filename, label: item.label, ...(item.rehearsal ? { rehearsal: true } : {}) })));
  const replayed = additions.reduce((text, item) => insertFilmTake(text, item.shotId, item.filename, item.label, item), oldBody);
  return replayed === newBody ? additions : null;
}

// Null when the parsed span no longer matches `body`, so a stale plan never edits another line.
function rewriteTake(body, saved, fields) {
  const match = body.slice(saved.start, saved.end).match(take);
  if (!match || match[1] !== saved.filename) return null;
  return body.slice(0, saved.start) + takeLine({ filename: saved.filename, label: saved.label, note: saved.note, rehearsal: saved.rehearsal, ...fields }) + body.slice(saved.end);
}

/**
 * Rewrite one saved take's review word, or clear it when `review` is null, which takes a 3D rehearsal out of the cut.
 * `reasons` say why it is rejected; any other review drops them. The take's note stays.
 * Returns null when the parsed span no longer matches `body`.
 */
export function setFilmTakeReview(body, saved, review, reasons = saved.reasons ?? []) {
  if (review !== null && !FILM_TAKE_REVIEWS.includes(review)) return null;
  return rewriteTake(body, saved, { review, reasons: review === 'rejected' ? normalizeTakeReasons(reasons) : [] });
}

/** Approve one saved take of `shot` and put it in the cut. Returns null for a stale span. */
export function approveFilmTake(body, shot, saved) {
  const next = setFilmTakeReview(body, saved, 'approved');
  // The review is written after the SHOT marker, so the marker still finds the shot, even one of a duplicated ID.
  const current = next && filmScript(next).scenes.find(item => item.markerStart === shot.markerStart);
  return current ? chooseFilmTake(next, current, saved.src) : null;
}

/** Set or clear (empty) one saved take's note for the next attempt. Returns null for a stale span. */
export function setFilmTakeNote(body, saved, note) {
  return rewriteTake(body, saved, { note: cleanTakeNote(note), review: saved.review, reasons: saved.reasons ?? [] });
}

/** Reject several saved takes of one parsed `body`, from the end so the notes before each keep their place. */
export const rejectFilmTakes = (body, saved) => [...saved].sort((a, b) => b.start - a.start)
  .reduce((next, item) => setFilmTakeReview(next, item, 'rejected') ?? next, body);

/** Remove one parsed TAKE line, including its indentation and line ending. A stale span returns null. */
export function removeFilmTake(body, saved) {
  const current = filmScript(body).scenes.flatMap(shot => shot.takes).find(item => (
    item.start === saved.start && item.end === saved.end && item.filename === saved.filename
    && item.label === saved.label && item.review === saved.review
  ));
  if (!current) return null;
  const start = body.lastIndexOf('\n', current.start - 1) + 1;
  const end = body.indexOf('\n', current.end);
  return body.slice(0, start) + (end === -1 ? '' : body.slice(end + 1));
}

/** Remove several parsed TAKE lines, from the end so the notes before each keep their place. */
export const removeFilmTakes = (body, saved) => [...saved].sort((a, b) => b.start - a.start).reduce((next, item) => removeFilmTake(next, item) ?? next, body);

// Locate the one `[[CHAPTER id | title]]` line for a named chapter. Null when the chapter is missing, duplicated or the script has issues.
function chapterMarkerLine(body, chapterId) {
  const plan = filmScript(body);
  if (plan.issues.length) return null;
  const matches = plan.chapters.filter(item => item.id === String(chapterId).toLowerCase());
  if (matches.length !== 1) return null;
  const start = matches[0].sourceStart;
  const newline = body.indexOf('\n', start);
  return { start, end: newline === -1 ? body.length : newline + 1, text: body.slice(start, newline === -1 ? body.length : newline) };
}

/** Retitle one chapter's marker line, keeping its id, indentation and line ending. Null for an unknown chapter or an empty or bracketed title. */
export function renameFilmChapter(body, chapterId, title) {
  const next = typeof title === 'string' ? title.trim() : '';
  if (!next || next.length > 120 || /[[\]\r\n]/.test(next)) return null;
  const line = chapterMarkerLine(body, chapterId);
  if (!line) return null;
  const trimmed = line.text.trim();
  const marker = trimmed.match(chapterMarker);
  if (!marker) return null;
  const at = line.start + line.text.indexOf(trimmed);
  return `${body.slice(0, at)}[[CHAPTER ${marker[1]} | ${next}]]${body.slice(at + trimmed.length)}`;
}

/** Remove only one chapter's marker line and the blank separator after it; its shots stay in place. Null for an unknown chapter. */
export function removeFilmChapter(body, chapterId) {
  const line = chapterMarkerLine(body, chapterId);
  if (!line) return null;
  let end = line.end;
  const blank = /^[ \t]*\r?\n/.exec(body.slice(end));
  if (blank) end += blank[0].length;
  return body.slice(0, line.start) + body.slice(end);
}

export const FILM_MIN_SHOT_SEC = 0.1;
export const FILM_MAX_SHOT_SEC = 3600;
const roundMs = (value) => Math.round(value * 1000) / 1000;
const validFilmShotLength = (sec) => Number.isFinite(sec) && sec >= FILM_MIN_SHOT_SEC && sec <= FILM_MAX_SHOT_SEC;

// Rewrite the length in a shot's own SHOT note. Callers apply edits last-to-first so earlier offsets stay valid.
const withShotLength = (shot, seconds) => shot.markerText.replace(/(\[\[SHOT\s+[\w-]+\s+)\d+(?:\.\d{1,3})?s/i, `$1${seconds}s`);

// Write the start of one spoken block as its note, or remove every start note it has (and their lines) when `sec` is null.
function writeLineStart(body, { startNote, nameEnd }, sec) {
  if (sec === null) return startNote ? [startNote, ...startNote.others].reduceRight((text, note) => dropSpan(text, note), body) : body;
  const note = serializeLineStart(sec);
  if (startNote) return body.slice(0, startNote.start) + note + body.slice(startNote.end);
  return body.slice(0, nameEnd) + (body[nameEnd] === '\r' ? '\r\n' : '\n') + lineIndent(body, nameEnd) + note + body.slice(nameEnd);
}

// Keep a shot's spoken lines at their film time when what they count from, their shot's start, moves `bySec` later. Lines
// without a start of their own follow the line before. `first` is whether the shot's first line stays the first one of its
// shot: only there can a start of 0 go without a note, unless a second note under the name would then count.
function keepLineStarts(body, shot, bySec, first = true) {
  if (!bySec) return body;
  return spokenBlocks(shot).map((line, index) => ({ ...line, leads: first && index === 0 })).filter(({ offsetSec }) => offsetSec !== null)
    .reduceRight((text, { block, offsetSec, leads }) => {
      const sec = roundMs(offsetSec - bySec);
      return writeLineStart(text, block, leads && sec === 0 && !block.startNote?.others.length ? null : sec);
    }, body);
}

/**
 * Start spoken line `index` of shot `shotId` (its place among that shot's `filmSpokenLines`) `sec` seconds from the
 * shot's start, which can be before it. Null for `sec` takes the line's own start away: the shot's first line then starts
 * with the shot and any other follows the line before it. Returns null when the shot is not exactly one shot, has no such
 * line, or `sec` is further than a shot can last.
 */
export function setFilmLineStart(body, shotId, index, sec) {
  const shot = uniqueShot(body, shotId);
  const line = shot && spokenBlocks(shot)[index];
  if (!line || (sec !== null && !(Math.abs(sec) <= FILM_MAX_SHOT_SEC))) return null;
  const start = sec === null ? null : roundMs(sec);
  return writeLineStart(body, line.block, index === 0 && start === 0 ? null : start);
}

/**
 * Roll-edit the cut at `edge` ('start' | 'end') of shot `sceneId` to script time `t`: the shot on one side grows
 * by what the other shrinks, so total runtime and everything after the pair stay put. The later shot's spoken lines keep
 * their film time too: their start notes change by what the cut moved. The final shot's end is simply resized.
 * Returns null when a shot involved is provisional or not exactly one shot, the first shot's start is moved, or
 * either length would leave 0.1..3600 s.
 */
export function moveFilmShotCut(body, sceneId, edge, t) {
  if (!Number.isFinite(t) || (edge !== 'start' && edge !== 'end')) return null;
  const { scenes } = filmScript(body);
  const index = scenes.findIndex(shot => shot.sceneId === sceneId);
  if (index < 0 || scenes.some((shot, other) => other !== index && shot.sceneId === sceneId)) return null;
  const before = edge === 'start' ? scenes[index - 1] : scenes[index];
  const after = edge === 'start' ? scenes[index] : scenes[index + 1];
  if (!before) return null;
  const length = roundMs(t - before.startSec);
  const edits = [{ shot: before, seconds: length }];
  // The cut is where the rounded length puts it, so the pair's end cannot drift by a millisecond.
  const cut = roundMs(before.startSec + length);
  if (after) edits.push({ shot: after, seconds: roundMs(after.endSec - cut) });
  if (edits.some(({ shot, seconds }) => shot.estimated || !validFilmShotLength(seconds))) return null;
  // Last to first: the later shot's lines are below its note.
  return edits.sort((a, b) => b.shot.markerStart - a.shot.markerStart)
    .reduce((text, { shot, seconds }) => text.slice(0, shot.markerStart) + withShotLength(shot, seconds) + text.slice(shot.markerStart + shot.markerText.length),
      after ? keepLineStarts(body, after, roundMs(cut - after.startSec)) : body);
}

// Where a shot's last line (its note, takes and text) ends, before the blank gap that separates it from what follows.
function filmShotEnd(body, shot) {
  let at = Math.max(shot.sourceEnd, shot.markerStart + shot.markerText.length, ...shot.takes.map(item => item.end), shot.creditsCard?.end ?? 0);
  while (at > 0 && /[\r\n]/.test(body[at - 1])) at -= 1;
  return at;
}

const lineIndent = (body, at) => body.slice(body.lastIndexOf('\n', at - 1) + 1, at).match(/^[ \t]*/)[0];

/**
 * Split explicit shot `sceneId` at script time `atSec` into itself (keeping its notes and takes) and an empty
 * `<id>-2` (next free suffix) that runs to the old end, so total runtime and later shots keep their times.
 * The new half gets a copy of the shot's default take note (label included, review mark and rejected takes
 * left behind) unless `carryTake` is false, so both halves show the same picture and the cut still prepares.
 * A 3D rehearsal keeps its approval, because only that puts it in the cut.
 * `reserved` ids (see `insertFilmShotAfter`) are skipped like taken ones.
 * Returns `{ body, newId, firstSec, take }` (`take` is the carried take or null), or null when the shot is
 * provisional or not exactly one shot, or either half would leave 0.1..3600 s.
 */
export function splitFilmShot(body, sceneId, atSec, { carryTake = true, reserved = [] } = {}) {
  const { scenes } = filmScript(body);
  const matches = scenes.filter(shot => shot.sceneId === sceneId);
  if (matches.length !== 1 || matches[0].estimated || matches[0].creditsCard || !Number.isFinite(atSec)) return null;
  const [shot] = matches;
  const first = roundMs(atSec - shot.startSec);
  const second = roundMs(shot.endSec - atSec);
  if (!validFilmShotLength(first) || !validFilmShotLength(second)) return null;
  const taken = new Set([...scenes.map(item => item.sceneId), ...reserved]);
  let suffix = 2;
  while (taken.has(`${sceneId}-${suffix}`)) suffix += 1;
  const newId = `${sceneId}-${suffix}`;
  if (!FILM_SHOT_ID_PATTERN.test(newId)) return null;
  const at = filmShotEnd(body, shot);
  const indent = lineIndent(body, shot.markerStart);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const marked = body.slice(0, shot.markerStart) + withShotLength(shot, first) + body.slice(shot.markerStart + shot.markerText.length);
  const shift = marked.length - body.length;
  const carried = carryTake ? filmDefaultTake(shot) : null;
  const takeNote = carried ? `${eol}${indent}${takeLine({
    filename: carried.filename, label: carried.label, note: carried.note, ...(carried.rehearsal ? { rehearsal: true, review: carried.review } : {}),
  })}` : '';
  return {
    body: `${marked.slice(0, at + shift)}${eol}${eol}${indent}[[SHOT ${newId} ${second}s]]${takeNote}${marked.slice(at + shift)}`,
    newId, firstSec: first, take: carried,
  };
}

/**
 * File a credits design as a versioned shot with a normal gallery take. Older
 * Film readers treat the encoded line as a director's note and can play the take.
 */
export function writeFilmCreditsShot(body, shotId, { credits, artworkImageId = null, filename, reserved = [] }) {
  let target = uniqueShot(body, shotId);
  if (shotId != null && !target?.creditsCard) return null;
  if (!target) {
    const inserted = insertFilmShotAfter(body, null, { id: 'credits', seconds: credits.durationSec, direction: 'Credits card', reserved });
    if (!inserted) return null;
    body = inserted.body;
    shotId = inserted.sceneId;
    target = uniqueShot(body, shotId);
  }
  const serialized = serializeCreditsCard({ credits, artworkImageId });
  const existing = target.creditsCard;
  if (existing) body = body.slice(0, existing.start) + serialized + body.slice(existing.end);
  else {
    const at = target.markerStart + target.markerText.length;
    const eol = body.includes('\r\n') ? '\r\n' : '\n';
    body = body.slice(0, at) + eol + serialized + body.slice(at);
  }
  const timed = setFilmShotLength(body, shotId, credits.durationSec);
  if (timed == null) return null;
  const linked = insertFilmTake(timed, shotId, filename, 'Credits card');
  const next = moveFilmTakeFirst(linked, shotId, filename);
  return uniqueShot(next, shotId)?.takes[0]?.filename === filename ? { body: next, shotId } : null;
}

/** `[{ shotId, file, use }]` for each gallery picture a credits card names; saving the card again needs them. */
export const filmCreditsImages = (body) => filmScript(body).scenes.flatMap(filmSceneCreditsImages);

export const filmSceneCreditsImages = ({ sceneId, creditsCard }) => (creditsCard
  ? [['background', creditsCard.credits.backgroundImageId], ['artwork', creditsCard.artworkImageId]]
    .flatMap(([use, file]) => (file ? [{ shotId: sceneId, file, use }] : []))
  : []);

/** Rename the pictures inside each credits card with `rename(file) => file`, keeping its other fields as written. */
export function renameFilmCreditsImages(body, rename) {
  // Last card first, so the earlier offsets stay true.
  return filmScript(body).scenes.filter(shot => shot.creditsCard).reverse().reduce((next, { creditsCard }) => {
    const { start, end, credits, artworkImageId } = creditsCard;
    const raw = JSON.parse(decodeURIComponent(next.slice(start, end).slice('[[CREDITS '.length, -2)));
    if (credits.backgroundImageId) raw.credits.backgroundImageId = rename(credits.backgroundImageId);
    if (artworkImageId) raw.artworkImageId = rename(artworkImageId);
    return next.slice(0, start) + serializeCreditsCard(raw) + next.slice(end);
  }, body);
}

/**
 * Insert an explicit `[[SHOT <id> <seconds>s]]` after the end of shot `afterSceneId` (its note, takes, sound and
 * text), so it joins the same scene and chapter. With no `afterSceneId` it is appended to the end of the script.
 * `id` is a base name made unique by a numeric suffix, also avoiding `reserved` ids (a removed shot's saved
 * finishing, blocking or render jobs, which a reused id would inherit). Returns `{ body, sceneId }`, or null when `afterSceneId`
 * is not exactly one shot, the base id is not a valid shot ID, or `seconds` is outside 0.1..3600.
 */
export function insertFilmShotAfter(body, afterSceneId, { id = 'shot', seconds = 5, direction = '', reserved = [] } = {}) {
  if (!FILM_SHOT_ID_PATTERN.test(id) || isProvisionalFilmShotId(id) || !validFilmShotLength(seconds)) return null;
  const { scenes } = filmScript(body);
  const matches = afterSceneId == null ? [] : scenes.filter(shot => shot.sceneId === afterSceneId);
  if (afterSceneId != null && matches.length !== 1) return null;
  const taken = new Set([...scenes.map(shot => shot.sceneId), ...reserved]);
  let sceneId = id;
  for (let suffix = 2; taken.has(sceneId) || isProvisionalFilmShotId(sceneId); suffix += 1) sceneId = `${id}-${suffix}`;
  if (!FILM_SHOT_ID_PATTERN.test(sceneId)) return null;
  // A direction can't carry the note's own delimiters.
  const note = String(direction ?? '').replace(/[[\]\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const [after] = matches;
  const at = after ? filmShotEnd(body, after) : body.trimEnd().length;
  const indent = after && !after.estimated ? lineIndent(body, after.markerStart) : '';
  const marker = `[[SHOT ${sceneId} ${roundMs(seconds)}s${note ? ` | ${note}` : ''}]]`;
  const head = body.slice(0, at);
  const tail = body.slice(at);
  return { body: `${head}${head ? eol + eol : ''}${indent}${marker}${tail}`, sceneId };
}

/** Why shot `fromIndex` cannot move to slot `toIndex`, or null when it can. */
export function filmShotMoveBlock(scenes, fromIndex, toIndex) {
  const shot = scenes[fromIndex];
  const target = scenes[toIndex];
  if (scenes.slice(Math.max(0, Math.min(fromIndex, toIndex)), Math.max(fromIndex, toIndex) + 1).some(item => item.estimated)) return 'Name shots before reordering them on the timeline.';
  if (!shot || !target) return 'Select a shot to move.';
  if (shot.chapterId !== target.chapterId) return `Shot ${shot.sceneId} cannot move into another chapter. Each chapter is exported on its own.`;
  if (shot.section !== target.section && ![shot, target].every(item => isFilmSceneHeading(item.heading))) {
    return 'Both shots need a scene heading to move between scenes. Add one in Script first.';
  }
  return null;
}

/**
 * Take a shot out of its scene and put it in another scene of the same chapter, with a copy of its own heading so its
 * place does not change. The script is the user's writing: only the shot block, its heading, and a heading around it
 * that the move adds or leaves repeated are touched. Returns `{ body, repeated }`, or null when a heading line cannot be read.
 */
function moveShotAcrossScenes(body, { scenes, sections }, fromIndex, toIndex) {
  const shot = scenes[fromIndex];
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lineStart = at => body.lastIndexOf('\n', at - 1) + 1;
  const contentEndBefore = at => body.slice(0, at).replace(/(?:\r?\n[ \t]*)+$/, '').length;
  const contentStartAfter = at => at + body.slice(at).match(/^(?:[ \t]*\r?\n)*/)[0].length;
  const lineAt = at => body.slice(at).match(/^[^\r\n]*/)[0];
  const headingLine = ({ section, heading: label }) => {
    const start = sections[section - 1].sourceStart;
    const text = lineAt(start);
    return text.trim() === label && isFilmSceneHeading(label) ? { start, end: start + text.length, text } : null;
  };
  const own = headingLine(shot);
  if (!own) return null;

  const start = lineStart(shot.markerStart);
  const end = filmShotEnd(body, shot);
  const block = body.slice(start, end);
  const sameChapter = item => (item?.chapterId === shot.chapterId ? item : undefined);
  const before = sameChapter(scenes[fromIndex - 1]);
  const opens = before?.section !== shot.section;
  const alone = opens && scenes[fromIndex + 1]?.section !== shot.section;
  const headingGap = body.slice(own.end, start);
  const bare = opens && !headingGap.trim();

  // A director's note left under the heading keeps it.
  let cut;
  if (alone && bare) {
    if (!before) cut = [own.start, contentStartAfter(end)];
    else {
      // The scene around the removed one now repeats its heading; one heading is enough. Text under the second
      // heading would join the shot above, so it must open straight onto a shot.
      const at = contentStartAfter(end);
      const next = lineAt(at);
      const repeats = next.trim() === before.heading && isFilmSceneHeading(before.heading)
        && !body.slice(filmShotEnd(body, before), own.start).trim()
        && marker.test(lineAt(contentStartAfter(at + next.length)).trim());
      cut = [contentEndBefore(own.start), repeats ? at + next.length : end];
    }
  } else if (opens && !alone) cut = [start, contentStartAfter(end)];
  else cut = [contentEndBefore(start), end];

  const others = scenes.filter((_, index) => index !== fromIndex);
  const prev = sameChapter(others[toIndex - 1]);
  const next = sameChapter(others[toIndex]);
  const headed = `${own.text}${bare ? headingGap : eol + eol}${block}`;
  let insert;
  let repeated = null;
  if (prev?.heading === shot.heading) insert = [filmShotEnd(body, prev), `${eol}${eol}${block}`];
  else if (next && !next.estimated && next.heading === shot.heading) insert = [lineStart(next.markerStart), `${block}${eol}${eol}`];
  else if (prev) {
    // Shots of the scene being cut into follow, so its heading is written again after the block.
    const returns = next?.section === prev.section;
    const back = returns ? headingLine(prev) : null;
    if (returns && !back) return null;
    insert = [filmShotEnd(body, prev), `${eol}${eol}${headed}${back ? `${eol}${eol}${back.text}` : ''}`];
    if (!(alone && bare)) repeated = 'above';
    else if (back) repeated = 'below';
  } else {
    const ahead = next && headingLine(next);
    if (!ahead) return null;
    insert = [ahead.start, `${headed}${eol}${eol}`];
    if (!(alone && bare)) repeated = 'above';
  }

  const edits = [[...cut, ''], [insert[0], insert[0], insert[1]]].sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  return { body: edits.reduce((text, [from, to, added]) => text.slice(0, from) + added + text.slice(to), body), repeated };
}

/**
 * Move explicit shot `fromIndex` to slot `toIndex` (indices into `filmScript(body).scenes`) within one chapter,
 * carrying its TAKE, SOUND, action and dialogue lines. Within one scene the blank lines between shots stay where
 * they were. Across scenes the shot's heading goes with it, and `repeated` says whether a scene heading had to be
 * written again ('above' the shot: its own; 'below': the one it cut into). Returns null when an index is invalid
 * or `filmShotMoveBlock` names a reason.
 */
export function planFilmShotMove(body, fromIndex, toIndex) {
  const plan = filmScript(body);
  const { scenes } = plan;
  if (![fromIndex, toIndex].every(index => Number.isInteger(index) && index >= 0 && index < scenes.length)) return null;
  if (fromIndex === toIndex) return { body, repeated: null };
  if (filmShotMoveBlock(scenes, fromIndex, toIndex)) return null;
  if (scenes[fromIndex].section !== scenes[toIndex].section) return moveShotAcrossScenes(body, plan, fromIndex, toIndex);
  const first = Math.min(fromIndex, toIndex);
  const moved = scenes.slice(first, Math.max(fromIndex, toIndex) + 1);
  const spans = moved.map(shot => ({ start: body.lastIndexOf('\n', shot.markerStart - 1) + 1, end: filmShotEnd(body, shot) }));
  const texts = spans.map(({ start, end }) => body.slice(start, end));
  texts.splice(toIndex - first, 0, ...texts.splice(fromIndex - first, 1));
  const gaps = spans.slice(1).map(({ start }, index) => body.slice(spans[index].end, start));
  const next = body.slice(0, spans[0].start) + texts.map((text, index) => text + (gaps[index] ?? '')).join('') + body.slice(spans.at(-1).end);
  return { body: next, repeated: null };
}

/** The script after `planFilmShotMove`, or null when the move is refused. */
export const reorderFilmShot = (body, fromIndex, toIndex) => planFilmShotMove(body, fromIndex, toIndex)?.body ?? null;

/**
 * Add `[[NOTE text]]` directly under explicit shot `shotId`'s SHOT note (or at the start of a provisional shot).
 * Returns `body` unchanged when the shot is not exactly one shot or the text is empty.
 */
export function insertFilmNote(body, shotId, text) {
  const shots = filmScript(body).scenes.filter(shot => shot.sceneId === shotId);
  const clean = String(text ?? '').replace(/[[\]\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, FILM_NOTE_MAX);
  if (shots.length !== 1 || !clean) return body;
  const [shot] = shots;
  const note = `[[NOTE ${clean}]]`;
  if (shot.estimated) return body.slice(0, shot.sourceStart) + note + '\n' + body.slice(shot.sourceStart);
  const at = shot.markerStart + shot.markerText.length;
  const lineStart = body.lastIndexOf('\n', at - 1) + 1;
  const indent = body.slice(lineStart, at).match(/^[ \t]*/)[0];
  const lineEnd = body.indexOf('\n', at);
  const eol = lineEnd > 0 && body[lineEnd - 1] === '\r' ? '\r\n' : '\n';
  return body.slice(0, at) + eol + indent + note + body.slice(at);
}

/**
 * Remove one note (`{ start, end }` from a parsed shot) and its line when nothing else remains on it.
 * Null when the span no longer matches `body`, so a stale plan never edits another line.
 */
export function removeFilmNote(body, note) {
  const span = body.slice(note.start, note.end);
  return new RegExp(`^${NOTE_SPAN.source}$`, 'i').test(span) && noteText(span) === note.text ? dropSpan(body, note) : null;
}

// Cut `note` ({ start, end }) out of its line, and the line with it when nothing else remains on it.
function dropSpan(body, note) {
  const lineStart = body.lastIndexOf('\n', note.start - 1) + 1;
  const newline = body.indexOf('\n', note.end);
  const lineEnd = newline === -1 ? body.length : newline;
  const rest = body.slice(lineStart, note.start) + body.slice(note.end, lineEnd);
  if (!rest.trim()) return body.slice(0, lineStart) + (newline === -1 ? '' : body.slice(newline + 1));
  // Inline note: close the gap it leaves between words.
  const after = /^[ \t]/.test(body[note.end] ?? '') && /[ \t]$/.test(body.slice(lineStart, note.start)) ? body.slice(note.end).replace(/^[ \t]+/, '') : body.slice(note.end);
  return body.slice(0, note.start) + after;
}

/**
 * Why shot `sceneId` cannot be merged with the shot on `side` ('next' | 'previous'), or null when it can.
 * Both must be explicit shots named exactly once, in the same scene and chapter, and together at most 3600 s.
 */
export function filmShotMergeBlock(scenes, sceneId, side) {
  const index = scenes.findIndex(shot => shot.sceneId === sceneId);
  if (index < 0 || (side !== 'next' && side !== 'previous')) return 'Select a shot to merge.';
  const other = scenes[side === 'next' ? index + 1 : index - 1];
  if (!other) return side === 'next' ? 'This is the last shot: there is no next shot.' : 'This is the first shot: there is no previous shot.';
  const kept = scenes[index];
  if ([kept, other].some(shot => scenes.filter(item => item.sceneId === shot.sceneId).length !== 1)) return `Shot IDs must be unique to merge. Rename the duplicate in Script.`;
  if (kept.creditsCard || other.creditsCard) return 'Edit the credits card as its own shot.';
  if (kept.estimated || other.estimated) return 'Both shots need names before you can merge them.';
  if (kept.section !== other.section) return `Shot ${other.sceneId} is in another scene. Move it in Script first.`;
  const [first, second] = side === 'next' ? [kept, other] : [other, kept];
  if (!validFilmShotLength(roundMs(second.endSec - first.startSec))) return `The merged shot would run longer than ${FILM_MAX_SHOT_SEC} seconds.`;
  return null;
}

/**
 * Join explicit shot `sceneId` with the shot after it (`side` 'next') or before it ('previous'), the inverse of
 * `splitFilmShot`. The kept shot keeps its ID, direction and default take, starts where the earlier shot started
 * and runs for both lengths, so later shots keep their times. The other shot's SHOT note goes: its action,
 * dialogue, sound and notes join the kept shot, and its TAKE notes (reviews included) follow the kept shot's own,
 * so they become alternate takes without changing which take plays. A file both shots list is kept once. The later
 * shot's spoken lines get a start note, so they too keep their film time.
 * Returns `{ body, removedId }`, or null when `filmShotMergeBlock` names a reason.
 */
export function mergeFilmShot(source, sceneId, side) {
  const script = filmScript(source).scenes;
  if (filmShotMergeBlock(script, sceneId, side)) return null;
  const index = script.findIndex(shot => shot.sceneId === sceneId);
  const [before, after] = side === 'next' ? [script[index], script[index + 1]] : [script[index - 1], script[index]];
  const body = keepLineStarts(source, after, roundMs(before.startSec - after.startSec), !spokenBlocks(before).length);
  const { scenes } = filmScript(body);
  const kept = scenes[index];
  const other = scenes[side === 'next' ? index + 1 : index - 1];
  const [first, second] = side === 'next' ? [kept, other] : [other, kept];
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lineOf = (at) => {
    const newline = body.indexOf('\n', at);
    return { start: body.lastIndexOf('\n', at - 1) + 1, end: newline === -1 ? body.length : newline + 1 };
  };
  const ranges = [first.markerStart, second.markerStart, ...first.takes.map(item => item.start), ...second.takes.map(item => item.start)]
    .map(lineOf).sort((a, b) => a.start - b.start);
  const regionStart = ranges[0].start;
  const regionEnd = lineOf(filmShotEnd(body, second)).end;
  // The later SHOT line becomes a blank line: a SHOT note ends a paragraph, so without one the second shot's
  // first block would run on into the first shot's last (a speaker name read as spoken text).
  const laterMarker = lineOf(second.markerStart).start;
  let joined = '';
  let at = regionStart;
  for (const range of ranges) {
    joined += body.slice(at, range.start) + (range.start === laterMarker ? eol : '');
    at = range.end;
  }
  joined += body.slice(at, regionEnd);
  const indent = lineIndent(body, kept.markerStart);
  const filenames = new Set();
  const takeNotes = [...kept.takes, ...other.takes]
    .filter(item => !filenames.has(item.filename) && filenames.add(item.filename))
    .map(item => `${indent}${body.slice(item.start, item.end)}${eol}`);
  const marker = `${indent}${withShotLength(kept, roundMs(second.endSec - first.startSec))}${eol}`;
  // Removing the other shot's lines can leave a run of blank lines where it began; one blank line separates blocks.
  const rest = joined.replace(/(?:[ \t]*\r?\n){3,}/g, eol + eol).replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+(\r?\n)$/, '$1');
  const merged = marker + takeNotes.join('') + rest;
  // The region ended on a line break; keep the break before what follows when the merged text no longer has one.
  const tail = body.slice(regionEnd);
  return { body: body.slice(0, regionStart) + (tail && !/\n$/.test(merged) ? merged + eol : merged) + tail, removedId: other.sceneId };
}

/**
 * Delete explicit shot `sceneId` from the script: its SHOT note, takes, sound, notes and text, with the blank
 * line after it. Later shots move up by its length; the take files stay in the gallery.
 * Returns null when the shot is provisional or not exactly one shot, or it is the script's only shot.
 */
export function removeFilmShot(body, sceneId) {
  const { scenes } = filmScript(body);
  const matches = scenes.filter(shot => shot.sceneId === sceneId);
  if (matches.length !== 1 || matches[0].estimated || scenes.length < 2) return null;
  const [shot] = matches;
  const start = body.lastIndexOf('\n', shot.markerStart - 1) + 1;
  let end = filmShotEnd(body, shot);
  const gap = /^(?:[ \t]*\r?\n)+/.exec(body.slice(end));
  if (gap) end += gap[0].length;
  // At the end of the script, drop the separator before the shot instead.
  const head = end >= body.length ? body.slice(0, start).replace(/(?:\r?\n[ \t]*)+$/, '') : body.slice(0, start);
  return head + body.slice(end);
}

/**
 * Set explicit shot `sceneId`'s length to `seconds` in its own SHOT note. Unlike a cut drag (`moveFilmShotCut`),
 * nothing else changes length: later shots move by the difference, so the film gets shorter or longer.
 * Returns null when the shot is provisional or not exactly one shot, or `seconds` is outside 0.1..3600.
 */
export function setFilmShotLength(body, sceneId, seconds) {
  const length = roundMs(seconds);
  if (!validFilmShotLength(length)) return null;
  const shot = uniqueShot(body, sceneId);
  if (!shot || shot.estimated) return null;
  return body.slice(0, shot.markerStart) + withShotLength(shot, length) + body.slice(shot.markerStart + shot.markerText.length);
}

/**
 * Promote one provisional (`estimated: true`) shot to a named explicit shot using `shot-<number>` with
 * numeric suffix collision avoidance against existing and `reserved` IDs. Returns `{ body, sceneId }`, or
 * null when the script has issues, the shot is missing, duplicated, or already explicit.
 */
export function promoteFilmShot(body, sceneId, { reserved = [] } = {}) {
  const plan = filmScript(body);
  if (plan.issues.length) return null;
  const matches = plan.scenes.filter(shot => shot.sceneId === sceneId);
  if (matches.length !== 1 || !matches[0].estimated) return null;
  const [shot] = matches;
  const taken = new Set([...plan.scenes.map(item => item.sceneId), ...reserved]);
  const baseId = `shot-${shot.number}`;
  let nextId = baseId;
  for (let suffix = 2; taken.has(nextId) || isProvisionalFilmShotId(nextId); suffix += 1) {
    nextId = `${baseId}-${suffix}`;
  }
  if (!FILM_SHOT_ID_PATTERN.test(nextId)) return null;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const prefix = shot.sourceStart > 0 && body[shot.sourceStart - 1] !== '\n' ? eol : '';
  const marker = `[[SHOT ${nextId} ${shot.seconds}s]]`;
  return {
    body: `${body.slice(0, shot.sourceStart)}${prefix}${marker}${eol}${body.slice(shot.sourceStart)}`,
    sceneId: nextId,
  };
}
