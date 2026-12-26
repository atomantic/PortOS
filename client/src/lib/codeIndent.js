/** Enter in a plain code field: the new line keeps the current line's indent. */

/** `{ text, caret }` after Enter over the selection; `python` steps one level deeper after a line ending in a colon. */
export function newlineWithIndent(text, start, end, { python = false } = {}) {
  const before = text.slice(0, start);
  const line = before.slice(before.lastIndexOf('\n') + 1);
  const insertion = `\n${line.match(/^[ \t]*/)[0]}${python && line.trimEnd().endsWith(':') ? '    ' : ''}`;
  return { text: before + insertion + text.slice(end), caret: start + insertion.length };
}
