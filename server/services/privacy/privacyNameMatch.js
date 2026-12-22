/**
 * How a people-search listing may spell a vault legal name. Pure.
 *
 * Brokers usually list a middle initial or none, and some print "Last, First".
 * Missing such a listing is read as absence and can confirm a removal that
 * never happened, so matching is tolerant of spelling but not of a middle name
 * or suffix that names somebody else.
 */

import { escapeRegExp } from '../../lib/textUtils.js';

const SUFFIX = '(?:jr|sr|ii|iii|iv)';
const IS_SUFFIX = new RegExp(`^${SUFFIX}\\.?$`, 'i');
const NOT_BEFORE = '(?<![\\p{L}\\p{N}])';
const NOT_AFTER = '(?![\\p{L}\\p{N}])';
const GAP = '[^\\S\\n]+'; // spaces within one line
// Marks a table cell boundary. Only a name split into columns may cross it.
export const CELL_BREAK = '¦';
const COLUMN_GAP = `[\\s${CELL_BREAK}]+`;
const WORD = "\\p{L}[\\p{L}\\p{M}'’-]*\\.?";
const INITIAL = "\\p{L}(?![\\p{L}\\p{M}\\p{N}'’-])\\.?";
// Broker pages are untrusted: keep adjacent whitespace quantifiers unambiguous.
const SUFFIX_AFTER = `(?:(?:,[^\\S\\n]*|${GAP})(${SUFFIX})${NOT_AFTER}\\.?)?`;
const CAPITALIZED = /^\p{Lu}/u;
// A capitalized word right before "Last, First" makes it the surname of the
// person before the comma ("Alex Placeholder, Jane Sample" is two people).
const OTHER_NAME_BEFORE = /\p{Lu}[\p{L}\p{M}'’-]*\.?[^\S\n]+$/u;

/** A legal name as { firstName, middle: [], lastName, suffix }. */
export function parseName(fullName) {
  let text = String(fullName).trim();
  let suffix = '';
  const tail = text.match(new RegExp(`[\\s,]+(${SUFFIX})\\.?$`, 'i'));
  if (tail) {
    suffix = tail[1];
    text = text.slice(0, tail.index);
  }
  // A stored "Last, First Middle" has a single word before the comma.
  text = text.replace(/^([^\s,]+)\s*,\s*(.+)$/, '$2 $1');
  const [firstName = '', ...middle] = text.split(/[\s,]+/).filter(Boolean);
  const lastName = middle.pop() ?? '';
  return { firstName, middle, lastName, suffix };
}

/**
 * Regex sources (flags `iu`) for the two name orders. `forward` captures
 * unstored middle words and the suffix; `reverse` captures the suffix, then the
 * middle words. After "Last, First" the line runs on into other fields, so a
 * full word counts as a middle name only when it ends the line; an initial
 * always does.
 */
export function namePatterns({ firstName, middle, lastName }) {
  const first = escapeRegExp(firstName);
  if (!lastName) return { forward: `${NOT_BEFORE}${first}${NOT_AFTER}` };
  const last = escapeRegExp(lastName);
  const most = Math.max(2, middle.length);
  // The stored spelling may span lines or cells; other middle words may not,
  // or two people in neighbouring cells would read as one.
  const stored = middle.length ? `${COLUMN_GAP}${middle.map(escapeRegExp).join(COLUMN_GAP)}${COLUMN_GAP}|` : '';
  return {
    forward: `${NOT_BEFORE}${first}(?:${COLUMN_GAP}|${stored}((?:${GAP}${WORD}){1,${most}}?)${GAP})${last}${NOT_AFTER}${SUFFIX_AFTER}`,
    reverse: `${NOT_BEFORE}${last}${SUFFIX_AFTER}[^\\S\\n]*,[^\\S\\n]*${first}${NOT_AFTER}`
      + `(?:((?:${GAP}${WORD}){1,${most}})(?=[^\\S\\n]*(?:[\\n${CELL_BREAK}]|$))|((?:${GAP}${INITIAL}){1,${most}}))?`,
  };
}

const bare = (word) => word.replace(/\.$/, '').toLowerCase();
const wordsIn = (text = '') => text.split(/\s+/).filter(Boolean);
const initialOrEqual = (a, b) => a === b || (a.length === 1 && b.startsWith(a)) || (b.length === 1 && a.startsWith(b));

function isSamePerson(name, listedMiddle, listedSuffix) {
  if (listedSuffix && name.suffix && bare(listedSuffix) !== name.suffix.toLowerCase()) return false;
  // With no stored middle name, any capitalized words may be one ("Jane and
  // John Placeholder" is not).
  if (!name.middle.length) return listedMiddle.every((w) => CAPITALIZED.test(w));
  return listedMiddle.every((w) => name.middle.some((m) => initialOrEqual(bare(w), bare(m))));
}

// Restart one character on, so a rejected namesake cannot swallow a later start.
function* overlapping(text, source) {
  const pattern = new RegExp(source, 'giu');
  for (let hit = pattern.exec(text); hit; hit = pattern.exec(text)) {
    yield hit;
    pattern.lastIndex = hit.index + String.fromCodePoint(text.codePointAt(hit.index)).length;
  }
}

/** Every place `text` lists this parsed name (firstName required), as { index, end }. */
export function* findNameHits(text, name) {
  const { forward, reverse } = namePatterns(name);
  const at = (hit) => ({ index: hit.index, end: hit.index + hit[0].length });
  for (const hit of overlapping(text, forward)) {
    if (!reverse || isSamePerson(name, wordsIn(hit[1]), hit[2])) yield at(hit);
  }
  if (!reverse) return; // a single-word name has one spelling
  for (const hit of overlapping(text, reverse)) {
    // A bounded look back; the pattern itself cannot cross a line break.
    if (OTHER_NAME_BEFORE.test(text.slice(Math.max(0, hit.index - 60), hit.index))) continue;
    const trailing = wordsIn(hit[2] || hit[3]).filter((w) => CAPITALIZED.test(w));
    const suffix = hit[1] || trailing.find((w) => IS_SUFFIX.test(w));
    if (isSamePerson(name, trailing.filter((w) => !IS_SUFFIX.test(w)), suffix)) yield at(hit);
  }
}
