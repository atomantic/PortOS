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
 * Comparable form of recalled text. Only the words count: case, punctuation and
 * the curly quotes phone keyboards insert do not. Accents do.
 */
export function normalizeRecall(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’‘ʼ`]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

export function isRecallMatch(answered, expected) {
  const given = normalizeRecall(answered);
  return given !== '' && given === normalizeRecall(expected);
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
 * answer would be marked wrong, and when it is followed by itself.
 */
export function sequenceStarts(lines) {
  const starts = new Map();
  const keys = (lines || []).map(line => normalizeRecall(memoryLineText(line)));
  keys.slice(0, -1).forEach((key, index) => {
    const known = starts.get(key);
    if (known) known.next.add(keys[index + 1]);
    else starts.set(key, { index, next: new Set([keys[index + 1]]) });
  });
  return [...starts].filter(([key, { next }]) => next.size === 1 && !next.has(key)).map(([, { index }]) => index);
}
