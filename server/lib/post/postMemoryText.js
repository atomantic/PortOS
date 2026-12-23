/**
 * Memorized-text rules: which lines can be drilled and whether a recalled word or line is right.
 *
 * A pure leaf shared by the drill generator, the server scorer, the launcher and
 * the practice page, so a drill is only offered when it can be built and the
 * verdict on screen is the one stored.
 */

const MIN_FILL_BLANK_WORDS = 3;

export const memoryLineText = (line) => (typeof line === 'string' ? line : line?.text) || '';

/**
 * Comparable form of recalled text. Only the words count: case, punctuation, the
 * curly quotes phone keyboards insert and the accents many keyboards lack do not.
 * Accents are dropped from Latin letters only, because in other scripts a mark can
 * be a vowel or make another letter.
 */
export function normalizeRecall(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/(?<=\p{Script=Latin})\p{M}+/gu, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/['’‘ʼ`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

/** Right answers for a text: all its words or, as an ad-lib in brackets is optional, the words outside them. */
export function recallForms(expected) {
  const text = String(expected ?? '');
  return [...new Set([text, text.replace(/\([^)]*\)/g, ' ')].map(normalizeRecall))].filter(Boolean);
}

// "heart-beat", "heart beat" and "heartbeat" are the same recalled word.
const unspaced = (text) => text.replaceAll(' ', '');

export function isRecallMatch(answered, expected) {
  const given = unspaced(normalizeRecall(answered));
  return given !== '' && recallForms(expected).some(form => unspaced(form) === given);
}

/** Indexes of the words that can be hidden. A lone dash or symbol cannot be recalled. */
export const recallableWords = (words) => words.flatMap((word, index) => (normalizeRecall(word) ? [index] : []));

/** Lines long enough to hide words from, each repeated line once. */
export function fillBlankLines(lines) {
  const seen = new Set();
  return (lines || []).filter((line) => {
    const text = memoryLineText(line);
    const key = normalizeRecall(text);
    if (seen.has(key) || recallableWords(text.split(/\s+/)).length < MIN_FILL_BLANK_WORDS) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Indexes of the lines that can be asked "what comes next?". A repeated line, such
 * as a chorus hook, is left out when different lines follow it, because one right
 * answer would be marked wrong, and when it is followed by itself. A line without
 * words, such as `***`, is neither asked nor expected.
 */
export function sequenceStarts(lines) {
  const starts = new Map();
  const keys = (lines || []).map(line => normalizeRecall(memoryLineText(line)));
  keys.slice(0, -1).forEach((key, index) => {
    const known = starts.get(key);
    if (known) known.next.add(keys[index + 1]);
    else starts.set(key, { index, next: new Set([keys[index + 1]]) });
  });
  return [...starts].filter(([key, { next }]) => key && next.size === 1 && !next.has(key) && !next.has('')).map(([, { index }]) => index);
}
