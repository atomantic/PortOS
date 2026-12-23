/**
 * Learn card text rules: size limits, pasted-list parsing and first-attempt answer matching.
 *
 * A pure leaf shared by the server scorer, the request schemas and the client's
 * Learn page, so the verdict on screen and the one stored are the same rule.
 */

export const LEARN_LIMITS = Object.freeze({ titleChars: 200, textChars: 500, cardsPerDeck: 500 });

/** The optional swatch a card shows with its prompt. */
export const LEARN_COLOR = /^#[0-9a-f]{6}$/i;

/** What makes two cards of a deck the same card. */
export const learnCardKey = ({ prompt, answer, color = null }) => JSON.stringify([prompt, answer, color]);

// A tab wins over the typed separators: it is what a spreadsheet copy produces,
// and its cells can contain the others.
const SEPARATORS = ['\t', '|', '::'];

/**
 * Parse one card per line, prompt first: `prompt | answer`, `prompt :: answer`
 * or two tab-separated cells. A third part such as `#008080` is the card's color. Blank lines are ignored. Lines that cannot become a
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
    let answer = at < 0 ? '' : line.slice(at + separator.length).trim();
    const colorAt = at < 0 ? -1 : answer.lastIndexOf(separator);
    const color = colorAt < 0 ? '' : answer.slice(colorAt + separator.length).trim();
    if (LEARN_COLOR.test(color)) answer = answer.slice(0, colorAt).trim();
    if (!prompt || !answer || prompt.length > LEARN_LIMITS.textChars || answer.length > LEARN_LIMITS.textChars) {
      skippedLines.push(index + 1);
      return;
    }
    const card = { prompt, answer, ...(LEARN_COLOR.test(color) ? { color } : {}) };
    const key = learnCardKey(card);
    if (seen.has(key)) return;
    seen.add(key);
    cards.push(card);
  });
  return { cards, skippedLines };
}

/**
 * Comparable form of an answer. Case, spacing, a sentence's closing punctuation
 * and the curly quotes and long dashes phone keyboards insert do not matter, and
 * `♯` and `♭` can be typed `#` and `b`.
 * Accents and symbols do: `año` is not `ano` and `C++` is not `C`.
 */
function normalizeLearnAnswer(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐‑‒–—−]/g, '-')
    .replace(/♯/g, '#')
    .replace(/♭/g, 'b')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?<=\p{L})[.!?]+$/u, '');
}

/** `accept` lists other right spellings, such as `perfect 5th`. */
export function isLearnAnswerCorrect(answered, expected, accept = []) {
  const given = normalizeLearnAnswer(answered);
  return given !== '' && [expected, ...accept].some(answer => given === normalizeLearnAnswer(answer));
}
