/**
 * Tells a broker page's repetition of the search apart from a listing. Pure.
 *
 * A people-search page repeats the searched name in its results count, empty
 * message, heading and breadcrumb. Reading one of those as a listing discloses
 * identity to a broker that does not hold the person; dropping a real listing
 * can confirm a removal that never happened. Wording is matched only within the
 * phrase it belongs to, so a card sharing the line keeps its name.
 *
 * Broker pages are untrusted: keep every repeated group bounded or unambiguous.
 */

import { US_STATE_NAMES } from '../../lib/cityState.js';
import { escapeRegExp } from '../../lib/textUtils.js';
import { CELL_BREAK, namePatterns } from './privacyNameMatch.js';

const NOUN = '(?:results?|records?|matches|profiles|listings|people|persons)';
const NEGATED = "(?:did|could)\\s*n(?:o|['’])t";
// "could not find" and its relatives.
const NOT_LOCATED = `(?:${NEGATED}|can(?:\\s*no|['’])t|(?:unable|not\\s+able|(?:was|were)n['’]t\\s+able)\\s+to)\\s+(?:find|locate)`;
const OPEN_QUOTE = '["\'“‘]?';

const COUNTED_RESULTS = /\b(?:no (?:matching )?(?:results|records|matches|profiles|listings)|\d+ (?:matching )?results? found)\b/i;
// Wider than COUNTED_RESULTS. It only withholds a heading, never establishes absence.
const STATED_COUNT = new RegExp(
  `\\b(?:\\d+\\s+(?:matching\\s+)?${NOUN}\\s+(?:(?:were|was)\\s+)?found|found\\s+\\d+\\s+(?:matching\\s+)?${NOUN})\\b`, 'i',
);

const BREADCRUMB_ATTR = /\s(?:class|id|aria-label)\s*=\s*(?:"(?:[^"]*\s)?|'(?:[^']*\s)?)breadcrumbs?(?![a-z0-9])/i;
const BREADCRUMB_TAGS = new Set(['div', 'ol', 'ul', 'p', 'span']);
const RAW_TAGS = new Set(['script', 'style']);

function emptyMessagePattern(name) {
  const missing = [
    'any(?:one|body)',
    '(?:any|a)\\s+(?:matching\\s+)?(?:results?|records?|match(?:es)?|profiles?|listings?|people|person)',
    '(?:matching\\s+)?(?:results|records|matches|profiles|listings)',
    name && `(?:the\\s+name\\s+)?${OPEN_QUOTE}(?:${name})(?!['’]s)`,
  ].filter(Boolean).join('|');
  return new RegExp(`(?:${[
    '\\bno\\s+(?:matching\\s+)?(?:results|records|matches|profiles|listings)\\b',
    '\\b0\\s+(?:matching\\s+)?results?\\b(?:\\s+found)?',
    // Other zero counts need search wording: "0 records" alone can be a card field.
    `\\b0\\s+(?:matching\\s+)?${NOUN}(?=\\s+(?:(?:were\\s+)?found|named|for|matching)\\b)(?:\\s+found)?`,
    `\\b(?:there\\s+(?:are|were|is)|we\\s+found|returned)\\s+0\\s+(?:matching\\s+)?${NOUN}\\b`,
    '\\b(?:no\\s+(?:one|people|persons)|nobody)\\s+(?:found|named|called|matching)\\b',
    `\\b${NEGATED}\\s+(?:match|return)\\s+any\\b`,
    // Not page help such as "Couldn't find any records? Try a nickname".
    `(?<!\\bif\\b[^.!?\\n]{0,40})\\b${NOT_LOCATED}\\s+(?:${missing})(?![^.!?\\n]{0,120}\\?)`,
  ].join('|')})`, 'iu');
}

/**
 * The page-wording tests for one search: these names and vault locations.
 */
export function queryEchoMatchers(names, locations) {
  const name = names.flatMap((n) => Object.values(namePatterns(n))).join('|');
  const places = locations
    .flatMap(({ city, state }) => [city, state, US_STATE_NAMES[state?.toUpperCase()]])
    .filter(Boolean).map(escapeRegExp).join('|');
  const place = places && `(?:${places})(?:,?\\s*(?:${places}))?(?![\\p{L}\\p{N}])`;
  const where = place ? `(?:\\s+(?:(?:living|located)\\s+)?(?:in|near)\\s+${place})?` : '';
  const echoed = name && `${OPEN_QUOTE}(?:${name})["'”’]?${where}`;

  const results = `\\b(?:no|\\d+)\\s+(?:matching\\s+)?results?(?:\\s+(?:(?:were|was)\\s+)?found)?`;
  const counted = (number) => `\\b${number}\\s+(?:[\\p{L}-]+\\s+){0,2}?(?:${NOUN}|one)(?:\\s+(?:(?:were|was)\\s+)?found)?`
    + '(?:\\s+(?:matching\\s+)?your\\s+search)?\\s+(?:for|on|matching|match(?:es|ed)?|named|called|with)';
  // A counted echo may sit in the next table cell; other wording stays on its line.
  const nextCell = `[\\s${CELL_BREAK}]+(?:the\\s+name\\s+)?`;
  const sameLine = `(?:[^\\S\\n]|${CELL_BREAK})*(?::(?:[^\\S\\n]|${CELL_BREAK})*)?(?:the\\s+name\\s+)?`;
  const phrases = [
    `\\b${NOUN}(?:\\s+(?:were\\s+)?found)?\\s+(?:for|named|called|matching|with(?=\\s+the\\s+name\\b))`,
    '\\bsearch(?:ed|ing)?\\s+(?:for|on)',
    '\\bshowing\\b[^.!?\\n]{0,60}?\\bfor',
    '\\bnobody\\s+(?:named|called)',
    `\\b${NOT_LOCATED}(?:[^\\S\\n]+[\\p{L}'’]+){0,5}?`,
  ];
  const patterns = [
    // "<name>: 3 results found"
    name && `(?:${name})${where}\\s*[:|–—-]\\s*(?=${results})`,
    name && `${counted('(?:no|\\d+)')}${nextCell}${echoed}`,
    `${results}${where}`,
    name && `(?:${phrases.join('|')})${sameLine}${echoed}`,
  ].filter(Boolean).map((source) => new RegExp(source, 'giu'));
  // A positive count that repeats the query is a readable results page.
  const countedEcho = name ? new RegExp(`${counted('[1-9]\\d*')}${nextCell}${echoed}`, 'iu') : null;
  // A line holding nothing but the name and location.
  const queryHeading = name && place
    ? new RegExp(`^(?:${name})(?:\\s*[,|–—-])?\\s+(?:(?:in|near)\\s+)?${place}$`, 'iu')
    : null;

  return {
    emptyMessage: emptyMessagePattern(name),
    strip: (text) => patterns.reduce((out, pattern) => out.replace(pattern, ' '), text),
    isResultsLine: (line) => COUNTED_RESULTS.test(line) || !!countedEcho?.test(line),
    statesCount: (line) => STATED_COUNT.test(line),
    isQueryHeadingLine: (line) => !!queryHeading?.test(line),
  };
}

/**
 * Drop each `nav` and breadcrumb element that holds a searched name, and each
 * `h1` too on a page that counts results. A lone profile heading, with no count,
 * stays: there the heading is the listing.
 */
export function withoutQueryElements(html, { countsResults, holdsName }) {
  const isCandidate = (tag, attrs) => RAW_TAGS.has(tag) || tag === 'nav' || (tag === 'h1' && countsResults)
    || (BREADCRUMB_TAGS.has(tag) && BREADCRUMB_ATTR.test(attrs));
  let out = '';
  let cursor = 0;
  let open = null;
  for (const hit of html.matchAll(/<(\/?)([a-z][a-z0-9-]*)(?![a-z0-9-])([^<>]*)>/gi)) {
    const [markup, closing, rawTag, attrs] = hit;
    const tag = rawTag.toLowerCase();
    if (!open) {
      if (!closing && isCandidate(tag, attrs)) open = { tag, start: hit.index, depth: 1 };
      continue;
    }
    if (tag !== open.tag) continue;
    // Script and style text is not markup, so a tag quoted there opens nothing.
    if (closing) open.depth -= 1;
    else if (!RAW_TAGS.has(tag)) open.depth += 1;
    if (open.depth) continue;
    const end = hit.index + markup.length;
    if (!RAW_TAGS.has(tag) && holdsName(html.slice(open.start, end))) {
      out += `${html.slice(cursor, open.start)}\n`;
      cursor = end;
    }
    open = null;
  }
  return out + html.slice(cursor);
}
