/**
 * Decide whether a page's text contains a quote. Only whitespace, quotation marks and case are
 * forgiven: a different word or number is a different quote.
 */

const EXCERPT_LEAD = 40;
const EXCERPT_MAX_CHARS = 240;
// Soft hyphen, zero-width space, word joiner and byte order mark are invisible on the page.
const INVISIBLE = /[\u00AD\u200B\u2060\uFEFF]/g;
const QUOTE_MARKS = /["'`´‘’‚‛“”„‟‹›«»＂＇]/g;
// Scripts written without spaces between words, where a neighbouring letter is not part of a word.
const SPACELESS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

// Canonical composition only: compatibility folding would turn `10²` into `102`.
const tidy = (text) => text.normalize('NFC').replace(INVISIBLE, '').replace(/\s+/gu, ' ').trim();
// Same length as its input, so a position in the folded text is the same position in the tidy text.
const fold = (text) => text.replace(QUOTE_MARKS, '"').replace(/ς/g, 'σ').replace(/[\p{Lu}\p{Lt}]/gu, (letter) => {
  const lower = letter.toLowerCase();
  return lower.length === letter.length ? lower : letter;
});

const inWord = (char) => /[\p{L}\p{N}\p{M}]/u.test(char) && !SPACELESS.test(char);
const firstChar = (text) => Array.from(text.slice(0, 2))[0] ?? '';
const lastChar = (text) => Array.from(text.slice(-2)).at(-1) ?? '';

/** A match must not begin or end inside a longer word or number: `15` does not contain `5`. */
function standsAlone(page, needle, at) {
  const before = page.slice(Math.max(0, at - 3), at);
  const after = page.slice(at + needle.length, at + needle.length + 3);
  const first = firstChar(needle);
  const last = lastChar(needle);
  if (inWord(first) && inWord(lastChar(before))) return false;
  if (inWord(last) && inWord(firstChar(after))) return false;
  // A decimal point, thousands separator or sign belongs to the number.
  if (/\p{N}/u.test(first) && /(?:\p{N}[.,]|(?:^|[^\p{L}\p{N}])[-−+.])$/u.test(before)) return false;
  return !(/\p{N}/u.test(last) && /^[.,]\p{N}/u.test(after));
}

/** A page's text made ready to search, once for all the quotes that cite it. */
export function preparePage(pageText) {
  const text = tidy(pageText);
  return { text, folded: fold(text) };
}

/**
 * @param {{ text: string, folded: string }} page - from `preparePage`
 * @returns {null | { found: false } | { found: true, excerpt: string }} null when the quote holds no
 *   word or number, so there is nothing to look for.
 */
export function findQuote({ text, folded }, quote) {
  // Marks around the whole quote are how it was written down, not part of it.
  const needle = fold(tidy(quote)).replace(/^[" ]+|[" ]+$/g, '');
  if (!/[\p{L}\p{N}]/u.test(needle)) return null;
  for (let at = folded.indexOf(needle); at !== -1; at = folded.indexOf(needle, at + 1)) {
    if (!standsAlone(folded, needle, at)) continue;
    const start = Math.max(0, at - EXCERPT_LEAD);
    const end = Math.min(text.length, at + needle.length + EXCERPT_LEAD, start + EXCERPT_MAX_CHARS);
    return { found: true, excerpt: `${start ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}` };
  }
  return { found: false };
}
