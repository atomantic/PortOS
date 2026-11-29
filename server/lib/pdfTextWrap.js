/**
 * Greedy word-wrap of one entry to a point width with standard-font metrics, hard-breaking tokens wider than the line.
 *
 * Every whitespace run (spaces, tabs, line breaks) separates words and prints
 * as at most one space, so no line break reaches `drawText`. Text with no words
 * wraps to a single empty line. Pure given the font's `widthOfTextAtSize`.
 */
export function wrapToWidth(text, font, size, maxWidth) {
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
    // The word itself overflows — hard-break it character by character.
    if (font.widthOfTextAtSize(word, size) > maxWidth) {
      let chunk = '';
      for (const ch of word) {
        if (font.widthOfTextAtSize(chunk + ch, size) > maxWidth && chunk) {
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
