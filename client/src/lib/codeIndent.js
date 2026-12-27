/** Enter, Tab/Shift+Tab, and line-range helpers for plain text code editors. */

/** `{ text, caret }` after Enter over the selection; `python` steps one level deeper after a line ending in a colon. */
export function newlineWithIndent(text, start, end, { python = false } = {}) {
  const before = text.slice(0, start);
  const line = before.slice(before.lastIndexOf('\n') + 1);
  const insertion = `\n${line.match(/^[ \t]*/)[0]}${python && line.trimEnd().endsWith(':') ? '    ' : ''}`;
  return { text: before + insertion + text.slice(end), caret: start + insertion.length };
}

/**
 * `{ text, start, end, changed }` after Tab or Shift+Tab (`outdent: true`).
 * Collapsed Tab inserts `unit` at the caret; multi-line Tab or any Shift+Tab adjusts every touched line.
 */
export function indentSelection(text, start, end, { outdent = false, unit = '  ' } = {}) {
  if (!outdent && start === end) {
    return { text: text.slice(0, start) + unit + text.slice(end), start: start + unit.length, end: start + unit.length, changed: true };
  }
  const lineStart = text.lastIndexOf('\n', Math.max(0, start) - 1) + 1;
  const effectiveEnd = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const nextNewline = text.indexOf('\n', effectiveEnd);
  const blockEnd = nextNewline === -1 ? text.length : nextNewline;
  const lines = text.slice(lineStart, blockEnd).split('\n');

  if (!outdent) {
    const indented = lines.map((line) => unit + line).join('\n');
    return {
      text: text.slice(0, lineStart) + indented + text.slice(blockEnd),
      start: start + unit.length,
      end: end + lines.length * unit.length,
      changed: true,
    };
  }

  const removeRe = new RegExp(`^(?:\\t| {1,${unit.length}})`);
  let firstRemoved = 0;
  let totalRemoved = 0;
  const outdented = lines.map((line, index) => {
    const match = line.match(removeRe);
    const removed = match ? match[0].length : 0;
    if (index === 0) firstRemoved = removed;
    totalRemoved += removed;
    return removed ? line.slice(removed) : line;
  }).join('\n');

  if (totalRemoved === 0) return { text, start, end, changed: false };
  const nextStart = Math.max(lineStart, start - firstRemoved);
  const nextEnd = Math.max(nextStart, end - totalRemoved);
  return {
    text: text.slice(0, lineStart) + outdented + text.slice(blockEnd),
    start: nextStart,
    end: nextEnd,
    changed: true,
  };
}

/** 1-based `{ line, start, end, total }` character offsets for a requested line number (clamped to valid lines). */
export function lineRange(text, lineNumber) {
  const lines = text.split('\n');
  const total = lines.length;
  const parsed = Number.isFinite(Number(lineNumber)) ? Math.trunc(Number(lineNumber)) : 1;
  const line = Math.min(total, Math.max(1, parsed));
  let start = 0;
  for (let index = 0; index < line - 1; index += 1) start += lines[index].length + 1;
  return { line, start, end: start + lines[line - 1].length, total };
}
