/** Locate direct console calls and their arguments using position-preserving JavaScript source views. */
import { blankLiterals, matchBracket } from '../../server/lib/sourceScan.js';

// 1-based line of an ascending sequence of indexes, counting newlines
// incrementally instead of re-splitting the prefix for every match.
export function lineCounter(src) {
  let at = 0;
  let line = 1;
  return (index) => {
    for (let nl = src.indexOf('\n', at); nl !== -1 && nl < index; nl = src.indexOf('\n', at)) {
      line += 1;
      at = nl + 1;
    }
    return line;
  };
}

export function splitCallArgs(blanked, codeOnly, open, close) {
  const end = close - 1;
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open + 1; i < end; i++) {
    const c = blanked[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) {
      args.push(codeOnly.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = codeOnly.slice(start, end).trim();
  if (last) args.push(last);
  return args;
}

const CONSOLE_CALL_OPEN = /\bconsole\s*\.\s*(log|warn|error|info|debug)\s*\(/g;

/**
 * Every `console.<level>(…)` call, with both its full argument span and the
 * top-level arguments. Both keep literal text and blank comment bodies.
 * Argument boundaries come from the fully blanked copy, so a comma inside a
 * string or template cannot split an argument.
 */
export function findConsoleCalls(src, { blanked, code: codeOnly } = blankLiterals(src, { includeCommentOnly: true })) {
  const calls = [];
  const lineAt = lineCounter(src);
  for (const match of blanked.matchAll(CONSOLE_CALL_OPEN)) {
    const open = blanked.indexOf('(', match.index);
    const close = matchBracket(blanked, open);
    if (close === -1) continue;
    calls.push({
      line: lineAt(match.index),
      method: match[1],
      rawArgs: codeOnly.slice(open + 1, close - 1),
      args: splitCallArgs(blanked, codeOnly, open, close),
    });
  }
  return calls;
}
