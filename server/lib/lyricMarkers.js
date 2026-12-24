/**
 * Music Video lyric-sheet structure: section headers and stage directions.
 *
 * Lyric-sheet structure: `parseLyricSheet` splits a sheet into sung cues plus `[Verse]`/`[Chorus]`
 * section and stage-direction markers anchored to cue indices; `normalizeLyricMarkers`,
 * `remapLyricMarkers` (keep markers on their cue through a cue-list edit), `offsetLyricMarkers`,
 * `relabelAnalysisSections`, `deliveryNotesWithin`. Pure.
 *
 * A lyric sheet carries more than sung text. `[Verse 1]`, `[Chorus]` and
 * `[Bridge — stripped groove]` (or `[0:08 — Chorus | big drop]`) name the song's structure, and directions like
 * `[Spoken, close]`, `[Whispered spoken]`, `[Shouts]` or `[Stop — silence]`
 * say how a line is delivered. The cue importer drops those lines from the
 * sung text; this module keeps them as `lyricMarkers` on the project, each
 * anchored to the index of the lyric line it precedes, so the planner can
 * frame a whispered line close and cut hard on a shout, and the analysis can
 * name its sections after the sheet once the lines are timed.
 *
 * Marker shape: `{ type: 'section' | 'direction', label, kind, line }`.
 * A section's `kind` is its normalized part (`verse`, `chorus`, …); a
 * direction's `kind` is its delivery (`spoken`, `whispered`, `shouted`,
 * `silence`, `hits`, `rhythm`, `note`). `line` is the lyric-cue index the
 * marker applies to; a marker after the last line carries the line count.
 *
 * A duet sheet's singer is not a marker: `Singer A - line`, `Singer A: line`
 * and a whole-line `[Singer A]` tag set `voice` on the cue instead, outside
 * the sung `text` the aligner reads.
 */

import { trimTo } from './textUtils.js';
import { lastTimedCueEnd, lyricSectionSpans } from './lyricSectionSpans.js';

const isTime = (value) => typeof value === 'number' && Number.isFinite(value);

export const LYRIC_MARKER_LABEL_MAX = 120;
export const LYRIC_MARKER_KIND_MAX = 32;
export const LYRIC_MARKERS_MAX = 500;

// Ordered: `pre-chorus` must win over `chorus`.
const SECTION_KINDS = [
  ['pre-chorus', /^pre[\s-]?chorus\b/],
  ['post-chorus', /^post[\s-]?chorus\b/],
  ['chorus', /^(?:(?:final|last|double|big)\s+)?chorus\b/],
  ['verse', /^verse\b/],
  ['bridge', /^(?:middle\s+(?:8|eight)|bridge)\b/],
  ['intro', /^intro\b/],
  ['outro', /^(?:outro|ending)\b/],
  ['hook', /^hook\b/],
  ['refrain', /^refrain\b/],
  ['interlude', /^interlude\b/],
  ['breakdown', /^breakdown\b/],
  ['drop', /^(?:beat\s+)?drop\b/],
  ['instrumental', /^(?:instrumental|(?:guitar\s+|piano\s+)?solo)\b/],
  ['coda', /^coda\b/],
];

// Ordered: "Whispered spoken" is a whisper; "Stop-time" is a rhythmic device,
// not a silence.
const DELIVERY_KINDS = [
  ['whispered', /whisper/],
  ['shouted', /shout|yell|scream|chant/],
  ['hits', /stop[\s-]?time|\bstabs?\b|\bhits?\b/],
  ['silence', /silen|\bstop\b|\bpause\b|a[\s-]?cappella|\bbreak\b/],
  ['spoken', /spoken|\bspeak|\bsaid\b|talk|narrat|recit/],
  ['rhythm', /clap|groove|drum|half[\s-]?time|double[\s-]?time|restart|beat|stomp/],
];

/** Normalized section kind for a header's leading words, or null. */
function sectionKind(text) {
  const head = String(text || '').toLowerCase().trim();
  for (const [kind, pattern] of SECTION_KINDS) if (pattern.test(head)) return kind;
  return null;
}

/** Delivery kind for a stage direction. Unrecognized text is a plain `note`. */
function deliveryKind(text) {
  const lower = String(text || '').toLowerCase();
  for (const [kind, pattern] of DELIVERY_KINDS) if (pattern.test(lower)) return kind;
  return 'note';
}

const clean = (text) => trimTo(String(text || '').replace(/\s+/g, ' ').trim(), LYRIC_MARKER_LABEL_MAX);

/**
 * Markers for one bracketed tag's content. `Bridge — stripped groove` is a
 * section plus a direction note; `Spoken, close` is a direction alone.
 */
function markersForTag(content, line) {
  const text = clean(content);
  if (!text) return [];
  const [head, ...rest] = text.split(/\s+[—–-]\s+|\s*:\s+|\s*\|\s*/);
  const kind = sectionKind(head);
  if (!kind) return [{ type: 'direction', label: text, kind: deliveryKind(text), line }];
  const out = [{ type: 'section', label: clean(head), kind, line }];
  const note = clean(rest.join(' — '));
  if (note) out.push({ type: 'direction', label: note, kind: deliveryKind(note), line });
  return out;
}

export const LYRIC_VOICE_MAX = 60;

// A singer name: up to three words, each capitalized (or a lone letter/digit),
// so `Singer A` and `Alice` qualify while `oh - yeah` and `[guitar riff]` do not.
const VOICE_WORD = /^(?:\p{Lu}[\p{L}\p{N}'’.]*|[\p{L}\p{N}])$/u;
const SPOKEN_PREFIX = /^(\S[^\n]*?)\s*(?:\s[-–—]\s|:\s)\s*(\S.*)$/u;

/** The singer name in `text`, normalized, or null when it reads as a lyric or structure tag. */
function voiceName(text) {
  const name = clean(text);
  if (!name || name.length > LYRIC_VOICE_MAX) return null;
  const words = name.split(' ');
  if (words.length > 3 || !words.every((word) => VOICE_WORD.test(word))) return null;
  if (sectionKind(name) || deliveryKind(name) !== 'note') return null;
  return name;
}

// Where the writer wanted the section (`[0:08 — Chorus]`), not where the audio
// has it, so it is dropped rather than stored.
const TAG_TIME = /^\s*\d{1,3}:\d{1,2}(?::\d{1,2})?(?:\.\d{1,3})?(?=[\s—–|-]|$)\s*[—–|-]?\s*/;

const WHOLE_BRACKET = /^\[([^\]]*)\]$/;
const WHOLE_PAREN = /^\(([^)]*)\)$/;
const WHOLE_STAR = /^\*([^*]+)\*$/;
// Only a tag with words in it: `[00:12.50]` is a timestamp, not a direction.
const INLINE_BRACKET = /\[([^\]]*\p{L}[^\]]*)\]/gu;

/**
 * Split plain lyric text into sung lines and structure markers. A whole-line
 * `[…]` or `*…*` is always structure. A whole-line `(…)` is structure only when
 * it reads as a delivery direction — `(oh-oh)` is a sung ad-lib. A `[…]` tag
 * inside a sung line is lifted off the text as a direction for that line.
 */
export function parseLyricSheet(text) {
  const cues = [];
  const markers = [];
  // A whole-line `[Name]` tag sings every following line until the next tag.
  let tagged = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const bracket = line.match(WHOLE_BRACKET) || line.match(WHOLE_STAR);
    if (bracket) {
      const content = bracket[1].replace(TAG_TIME, '');
      const tag = voiceName(content);
      if (tag) { tagged = tag; continue; }
      markers.push(...markersForTag(content, cues.length));
      continue;
    }
    const paren = line.match(WHOLE_PAREN);
    if (paren && deliveryKind(paren[1]) !== 'note' && !sectionKind(paren[1])) {
      markers.push(...markersForTag(paren[1], cues.length));
      continue;
    }
    // A lead `[Name] line` or `Name - line` names the singer of this line only.
    let voice = tagged;
    let body = line;
    const lead = line.match(/^\[([^\]]*)\]\s*(\S.*)$/u);
    const prefixed = lead ? null : line.match(SPOKEN_PREFIX);
    const leadVoice = lead ? voiceName(lead[1]) : prefixed ? voiceName(prefixed[1]) : null;
    if (leadVoice) { voice = leadVoice; body = (lead || prefixed)[2]; }
    const inline = [...body.matchAll(INLINE_BRACKET)].map((m) => m[1]);
    const sung = inline.length ? body.replace(INLINE_BRACKET, ' ').replace(/\s+/g, ' ').trim() : body;
    if (!sung) {
      for (const tag of inline) markers.push(...markersForTag(tag, cues.length));
      continue;
    }
    for (const tag of inline) {
      markers.push(...markersForTag(tag, cues.length).map((m) => (m.type === 'section' ? m : { ...m, type: 'direction' })));
    }
    cues.push({ text: sung, startSec: null, endSec: null, ...(voice ? { voice } : {}) });
  }
  return { cues, markers };
}

/** Normalize a stored/edited marker list: known types, bounded text, a line inside the cue list. */
export function normalizeLyricMarkers(markers, cueCount = Infinity) {
  if (!Array.isArray(markers)) return [];
  const maxLine = Number.isFinite(cueCount) ? Math.max(0, cueCount) : 2000;
  const out = [];
  for (const marker of markers) {
    if (!marker || typeof marker !== 'object') continue;
    if (marker.type !== 'section' && marker.type !== 'direction') continue;
    const label = clean(marker.label);
    if (!label) continue;
    const line = Number(marker.line);
    if (!Number.isInteger(line) || line < 0) continue;
    const kind = trimTo(String(marker.kind || ''), LYRIC_MARKER_KIND_MAX)
      || (marker.type === 'section' ? (sectionKind(label) || 'section') : deliveryKind(label));
    out.push({ type: marker.type, label, kind, line: Math.min(line, maxLine) });
    if (out.length >= LYRIC_MARKERS_MAX) break;
  }
  return out;
}

/**
 * Keep each marker on the cue it heads when the cue list is edited without a
 * new marker list (#14380): a marker follows its cue by id, and a marker whose
 * cue was removed moves to the next surviving cue. A marker after the last
 * line stays after the last line.
 */
export function remapLyricMarkers(markers, oldCues, newCues) {
  if (!Array.isArray(markers) || !markers.length) return markers;
  const before = oldCues || [];
  if (before.some((cue) => !cue?.id)) return markers;
  const indexById = new Map((newCues || []).map((cue, i) => [cue?.id, i]));
  return markers.map((marker) => {
    for (let i = marker.line; i < before.length; i++) {
      const next = indexById.get(before[i]?.id);
      if (next !== undefined) return next === marker.line ? marker : { ...marker, line: next };
    }
    const end = indexById.size;
    return marker.line === end ? marker : { ...marker, line: end };
  });
}

const lineKey = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Pair each sheet line with a cue: longest common subsequence on normalized
 * text, then the lines between two anchors pair in order up to the shorter
 * gap (a line edited in place, or the first lines of a merge or a split).
 * A longer sheet gap leaves its tail unmapped, so a header on that tail walks
 * forward to the next anchor instead of landing on the anchor itself.
 * Returns the cue index per sheet line (-1 when it has none) and the number
 * of exact-text anchors.
 */
export function alignSheetToCues(sheetKeys, cueKeys) {
  const n = sheetKeys.length;
  const m = cueKeys.length;
  const width = m + 1;
  const lcs = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] = sheetKeys[i] && sheetKeys[i] === cueKeys[j]
        ? lcs[(i + 1) * width + j + 1] + 1
        : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  const toCue = new Array(n).fill(-1);
  const anchors = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    if (sheetKeys[i] && sheetKeys[i] === cueKeys[j]) { anchors.push([i, j]); i++; j++; }
    else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) i++;
    else j++;
  }
  let prevSheet = -1;
  let prevCue = -1;
  for (const [i, j] of [...anchors, [n, m]]) {
    // Interior counts, not the distance that includes the next anchor. An
    // unequal gap still shares a prefix: the merged or split lines occupy the
    // first cues, and only the unpaired sheet tail stays unmapped (#14507).
    const paired = Math.min(i - prevSheet - 1, j - prevCue - 1);
    for (let k = 1; k <= paired; k++) toCue[prevSheet + k] = prevCue + k;
    if (i < n) toCue[i] = j;
    prevSheet = i;
    prevCue = j;
  }
  return { toCue, anchors: anchors.length };
}

/**
 * Repair markers that drifted before cue edits remapped them (#14380). Markers
 * whose list matches what `sheetText` parses to — same types, labels and line
 * numbers — still carry the sheet's own line numbers, so each moves to the cue
 * its sheet line became (or the next surviving one) in the edited cue list.
 * Returns the repaired markers, or null when they did not come from this sheet,
 * the cues no longer resemble it, or nothing moves.
 */
export function realignLyricMarkersToSheet(cues, markers, sheetText) {
  if (!Array.isArray(cues) || !Array.isArray(markers) || markers.length === 0) return null;
  const sheet = parseLyricSheet(sheetText);
  const fromSheet = sheet.markers.length === markers.length && sheet.markers.every((m, i) => (
    markers[i]?.type === m.type && markers[i]?.label === m.label && markers[i]?.line === m.line));
  if (!fromSheet) return null;
  const { toCue, anchors } = alignSheetToCues(sheet.cues.map((c) => lineKey(c.text)), cues.map((c) => lineKey(c?.text)));
  if (anchors === 0 || anchors * 2 < Math.min(sheet.cues.length, cues.length)) return null;
  let moved = false;
  const repaired = markers.map((marker) => {
    let line = cues.length;
    for (let i = marker.line; i < toCue.length; i++) if (toCue[i] >= 0) { line = toCue[i]; break; }
    if (line === marker.line) return marker;
    moved = true;
    return { ...marker, line };
  });
  return moved ? repaired : null;
}

/** Shift every marker's line by `offset` (appending an imported sheet after existing lines). */
export const offsetLyricMarkers = (markers, offset) => (markers || []).map((m) => ({ ...m, line: m.line + offset }));

// An analysis section takes the sheet's name when at least this share of it
// lies inside one lyric section.
const RELABEL_MIN_SHARE = 0.45;

const overlap = (a, b) => Math.max(0, Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec));

function restore(section) {
  if (section.labelSource !== 'lyrics') return section;
  const { analysisLabel, labelSource, ...rest } = section;
  return { ...rest, label: analysisLabel || rest.label };
}

/**
 * Name the analysis sections after the lyric sheet. Each section keeps its
 * detector label in `analysisLabel` and is marked `labelSource: 'lyrics'`, so
 * a later pass can restore it. Stretches before the first sung section and
 * after the last become Intro/Outro. Boundaries, energy and every other
 * analysis field are untouched. Returns the analysis unchanged when nothing is
 * timed.
 */
export function relabelAnalysisSections(analysis, cues, markers) {
  if (!analysis || !Array.isArray(analysis.sections)) return analysis;
  const spans = lyricSectionSpans(cues, markers);
  const sections = analysis.sections.map((section) => {
    const base = restore(section);
    if (base.labelSource === 'manual') return base; // the director named it
    if (spans.length === 0) return base;
    const length = base.endSec - base.startSec;
    if (!(length > 0)) return base;
    let best = null;
    let bestShare = 0;
    for (const span of spans) {
      const share = overlap(base, span) / length;
      if (share > bestShare) { best = span; bestShare = share; }
    }
    const original = base.label;
    const named = (label) => ({ ...base, label, labelSource: 'lyrics', analysisLabel: original });
    if (best && bestShare >= RELABEL_MIN_SHARE) return named(best.label);
    if (base.endSec <= spans[0].startSec + 0.25) return named('Intro');
    if (base.startSec >= spans[spans.length - 1].endSec - 0.25) return named('Outro');
    return base;
  });
  return { ...analysis, sections };
}

/**
 * Delivery directions that fall inside [startSec, endSec): a direction is
 * placed at the start of the line it precedes, or at the end of the last
 * line when it trails the sheet. Returns the direction labels in order.
 */
export function deliveryNotesWithin(cues, markers, startSec, endSec) {
  const list = Array.isArray(cues) ? cues : [];
  const notes = [];
  for (const marker of markers || []) {
    if (marker?.type !== 'direction') continue;
    const cue = list[marker.line];
    const at = cue && isTime(cue.startSec) ? cue.startSec : (marker.line >= list.length ? lastTimedCueEnd(list, 0, list.length) : null);
    if (!isTime(at) || at < startSec || at >= endSec) continue;
    if (!notes.includes(marker.label)) notes.push(marker.label);
  }
  return notes;
}
