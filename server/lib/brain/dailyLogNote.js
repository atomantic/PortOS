/**
 * The Daily Log's Obsidian note (pure, no I/O).
 *
 * The note can be one the user writes in too (Obsidian's own Daily notes plugin uses the same name), so PortOS owns
 * only the marked region and keeps every other byte. `markedSection.js` supplies the markers; its splice is not used
 * here because it trims the surrounding document and pairs the first start marker with the next end marker, which
 * would swallow the user's text after a lone, damaged marker.
 */
import { buildMarkers } from '../markedSection.js';
import { escapeRegExp } from '../textUtils.js';
import { DIGEST_MARKERS } from './activityDigestSection.js';

const MARKERS = buildMarkers('daily-log');

const noteHeader = (date) => `---\ndate: ${date}\ntags: [daily-log, portos]\n---\n\n# Daily Log — ${date}\n`;

// A region is a start marker line and the next end marker line with no other start between them.
function findRegion(text, { start, end }) {
  const markerLine = new RegExp(`^(?:${escapeRegExp(start)}|(${escapeRegExp(end)}))[ \\t]*$`, 'gm');
  let from = null;
  for (const match of text.matchAll(markerLine)) {
    if (!match[1]) from = match.index;
    else if (from !== null) return { from, to: match.index + match[0].length };
  }
  return null;
}

function regionBlock(content, eol) {
  // A marker typed into the entry would end the region early on the next write.
  const body = (content || '')
    .replaceAll(MARKERS.start, '<!-- portos:daily-log-quoted:start -->')
    .replaceAll(MARKERS.end, '<!-- portos:daily-log-quoted:end -->')
    .replace(/^(?:[ \t]*\r?\n)+/, '')
    .trimEnd();
  return [MARKERS.start, ...(body ? body.split(/\r?\n/) : []), MARKERS.end].join(eol);
}

// The digest is regenerated from the Timeline, so an old copy is never text to keep (erased events must not survive).
function withoutDigest(text) {
  let rest = text;
  for (let region = findRegion(rest, DIGEST_MARKERS); region; region = findRegion(rest, DIGEST_MARKERS)) {
    rest = rest.slice(0, region.from) + rest.slice(region.to);
  }
  return rest;
}

// A note from before the region existed: the entry moves into the region, and any line the entry does not hold stays.
function convertOldNote(note, { date, content }, eol) {
  const text = note.replace(/\r\n/g, '\n');
  const header = noteHeader(date);
  if (!text.startsWith(header)) return null;

  const unused = new Map();
  for (const line of withoutDigest((content || '').replace(/\r\n/g, '\n')).split('\n')) {
    const key = line.trimEnd();
    unused.set(key, (unused.get(key) || 0) + 1);
  }
  const added = [];
  let gap = false;
  for (const line of withoutDigest(text.slice(header.length)).split('\n')) {
    const key = line.trimEnd();
    if (!key) {
      gap = true;
    } else if (unused.get(key)) {
      unused.set(key, unused.get(key) - 1);
    } else {
      if (gap && added.length) added.push('');
      added.push(line);
      gap = false;
    }
  }

  const tail = added.length ? `\n${added.join('\n')}\n` : '';
  return `${header}\n${regionBlock(content, '\n')}\n${tail}`.replace(/\n/g, eol);
}

const eolOf = (text) => (text.includes('\r\n') ? '\r\n' : '\n');

/**
 * The note text that mirrors `entry`. `note` is the current text, or null when there is no note yet. Returns `note`
 * itself when there is nothing to write.
 */
export function writeDailyLogNote(note, entry) {
  if (note === null) return `${noteHeader(entry.date)}\n${regionBlock(entry.content, '\n')}\n`;

  const eol = eolOf(note);
  const region = findRegion(note, MARKERS);
  if (region) return note.slice(0, region.from) + regionBlock(entry.content, eol) + note.slice(region.to);

  const converted = convertOldNote(note, entry, eol);
  if (converted !== null) return converted;

  if (!entry.content?.trim()) return note;
  let gap = eol + eol;
  if (!note || note.endsWith(eol + eol)) gap = '';
  else if (note.endsWith('\n')) gap = eol;
  return `${note}${gap}${regionBlock(entry.content, eol)}${eol}`;
}

/**
 * The note text once `entry`'s day is deleted: null when only PortOS's own text was there (delete the file), and
 * `note` itself when it holds nothing of PortOS's. Without `entry.content` a note from before the region existed is
 * left as is: the entry's lines cannot be told from the user's.
 */
export function removeDailyLogFromNote(note, entry) {
  const eol = eolOf(note);
  const convertible = entry.content !== undefined && !findRegion(note, MARKERS);
  const current = (convertible && convertOldNote(note, entry, eol)) || note;
  const region = findRegion(current, MARKERS);
  if (!region) return note;

  let before = current.slice(0, region.from);
  const after = current.slice(region.to).replace(/^\r?\n/, '');
  // Drop the blank line that separated the region, unless text after it still needs one.
  if (before.endsWith(eol + eol) && (!after || after.startsWith(eol))) before = before.slice(0, -eol.length);
  const rest = before + after;

  const own = rest.replace(/\r\n/g, '\n').trim();
  return !own || own === noteHeader(entry.date).trim() ? null : rest;
}
