/**
 * Learn card text rules: size limits, pasted-list parsing and first-attempt answer matching.
 *
 * A pure leaf shared by the server scorer, the request schemas and the client's
 * Learn page, so the verdict on screen and the one stored are the same rule.
 */

export const LEARN_LIMITS = Object.freeze({ titleChars: 200, textChars: 500, cardsPerDeck: 500 });

// A tab wins over the typed separators: it is what a spreadsheet copy produces,
// and its cells can contain the others.
const SEPARATORS = ['\t', '|', '::'];

/**
 * Parse one card per line, prompt first: `prompt | answer`, `prompt :: answer`
 * or two tab-separated cells. Blank lines are ignored. Lines that cannot become a
 * card come back as 1-based line numbers so the form can name them.
 */
export function parseLearnCards(text) {
  const cards = [];
  const skippedLines = [];
  const seen = new Set();
  String(text ?? '').split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    const separator = SEPARATORS.find(candidate => line.includes(candidate));
    const at = separator ? line.indexOf(separator) : -1;
    const prompt = at < 0 ? '' : line.slice(0, at).trim();
    const answer = at < 0 ? '' : line.slice(at + separator.length).trim();
    if (!prompt || !answer || prompt.length > LEARN_LIMITS.textChars || answer.length > LEARN_LIMITS.textChars) {
      skippedLines.push(index + 1);
      return;
    }
    const key = JSON.stringify([prompt, answer]);
    if (seen.has(key)) return;
    seen.add(key);
    cards.push({ prompt, answer });
  });
  return { cards, skippedLines };
}

/**
 * Comparable form of an answer. Case, spacing, a sentence's closing punctuation
 * and the curly quotes and long dashes phone keyboards insert do not matter.
 * Accents and symbols do: `año` is not `ano` and `C++` is not `C`.
 */
function normalizeLearnAnswer(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐‑‒–—−]/g, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?<=\p{L})[.!?]+$/u, '');
}

export function isLearnAnswerCorrect(answered, expected) {
  const given = normalizeLearnAnswer(answered);
  return given !== '' && given === normalizeLearnAnswer(expected);
}
