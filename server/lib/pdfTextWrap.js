/**
 * Greedy word-wrap of one entry to a point width with standard-font metrics, hard-breaking tokens wider than the line.
 *
 * Every whitespace run (spaces, tabs, line breaks) separates words and prints
 * as at most one space, so no line break reaches `drawText`. Text with no words
 * wraps to a single empty line. `firstLineInset` reserves space when a hard break starts the first line.
 */
export function wrapToWidth(text, font, size, maxWidth, firstLineInset = 0) {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    // Hard-break oversized words, allowing for any inset on the first line.
    if (font.widthOfTextAtSize(word, size) > maxWidth) {
      let chunk = '';
      for (const ch of word) {
        const available = lines.length ? maxWidth : maxWidth - firstLineInset;
        if (chunk && font.widthOfTextAtSize(chunk + ch, size) > available) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      current = chunk;
    } else {
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}
