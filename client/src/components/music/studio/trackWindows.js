/**
 * Moves and resizes the bar windows a track plays in, and writes the result back into the song's code as its `.during("…")` call.
 *
 * A window is `[from, to]` in bars, end excluded. Dragging in a lane snaps
 * to whole bars and never lets two windows of one track overlap. The code
 * edit is deliberately narrow: it changes one string literal, or appends one
 * `.during("…")` to a `const name = …;` statement, and refuses anything it
 * cannot place with certainty so a drag never rewrites code it misread.
 */

import { findStudioSections } from './studioCode';

const MIN_BARS = 1;
const trim = (value) => String(Math.round(value * 1000) / 1000);

/** `[[0, 4], [8, 12]]` → `"0-4 8-12"`. */
export function formatTrackWindows(windows) {
  return windows.map(([from, to]) => `${trim(from)}-${trim(to)}`).join(' ');
}

/** `"0-4 8-12"` → `[[0, 4], [8, 12]]`, or null when the text is not bar windows. */
export function parseTrackWindows(text) {
  const items = String(text ?? '').split(/[\s,]+/).filter(Boolean);
  if (!items.length) return null;
  const windows = [];
  for (const item of items) {
    const match = /^(-?[0-9.]+)-(-?[0-9.]+)$/.exec(item);
    if (!match) return null;
    const pair = [Number(match[1]), Number(match[2])];
    if (!Number.isFinite(pair[0]) || !Number.isFinite(pair[1]) || pair[1] <= pair[0]) return null;
    windows.push(pair);
  }
  return windows;
}

export function trimSectionTrailingComments(lines, startLine, endLine) {
  let end = endLine;
  while (end > startLine && /^\s*(?:\/\/.*)?$/.test(lines[end])) end -= 1;
  return end;
}

const sameWindows = (a, b) => !!a && !!b && a.length === b.length
  && a.every((pair, index) => Math.abs(pair[0] - b[index][0]) < 1e-6 && Math.abs(pair[1] - b[index][1]) < 1e-6);

/** The room a window has: `[low, high]`, from the end of the one before it to the start of the one after. */
export const trackWindowRoom = (windows, index, bars) => {
  let low = 0;
  let high = bars;
  windows.forEach(([from, to], at) => {
    if (at === index) return;
    if (to <= windows[index][0] + 1e-6) low = Math.max(low, to);
    if (from >= windows[index][1] - 1e-6) high = Math.min(high, from);
  });
  return [low, high];
};

/**
 * The windows after dragging window `index` by `deltaBars`. `mode` is
 * `"move"` (both edges), `"start"` or `"end"` (one edge). Edges land on
 * whole bars, stay inside the song and stop at the neighboring windows.
 */
export function dragTrackWindow(windows, index, mode, deltaBars, bars) {
  const current = windows[index];
  if (!current || !Number.isFinite(deltaBars)) return windows;
  const [low, high] = trackWindowRoom(windows, index, bars);
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  let [from, to] = current;
  if (mode === 'move') {
    const length = to - from;
    from = clamp(Math.round(from + deltaBars), low, Math.max(low, high - length));
    to = from + length;
  } else if (mode === 'start') {
    from = clamp(Math.round(from + deltaBars), low, to - MIN_BARS);
  } else {
    to = clamp(Math.round(to + deltaBars), from + MIN_BARS, high);
  }
  if (from === current[0] && to === current[1]) return windows;
  return windows.map((pair, at) => (at === index ? [from, to] : pair));
}

const DURING_CALL = /\.during\(\s*(["'`])([^"'`\n]*)\1\s*\)/g;

/**
 * `code` with track `name` playing in `next` instead of `current` (the
 * windows its compiled score reports), or null when the edit has no certain
 * place: the track's declaration is not found, its last `.during("…")` does
 * not say `current` (the code changed since it compiled, or the windows come
 * from somewhere else), or there is none and the statement does not end in `;`.
 */
export function writeTrackWindows(code, name, current, next, bars) {
  const source = String(code ?? '');
  const section = findStudioSections(source).find((item) => item.name === name);
  if (!section || !Array.isArray(next) || !next.length) return null;
  const lines = source.split('\n');
  // A section runs up to the next declaration, so it ends with that one's leading comment: leave it out.
  const endLine = trimSectionTrailingComments(lines, section.startLine, section.endLine);
  const before = lines.slice(0, section.startLine).join('\n');
  const body = lines.slice(section.startLine, endLine + 1).join('\n');
  const after = lines.slice(endLine + 1).join('\n');
  const join = (text) => [section.startLine ? `${before}\n` : '', text, endLine + 1 < lines.length ? `\n${after}` : ''].join('');
  const text = formatTrackWindows(next);

  let last = null;
  for (const match of body.matchAll(DURING_CALL)) last = match;
  if (last) {
    if (!sameWindows(parseTrackWindows(last[2]), current)) return null;
    const at = last.index + last[0].indexOf(last[1]) + 1;
    return join(`${body.slice(0, at)}${text}${body.slice(at + last[2].length)}`);
  }
  if (body.includes('.during(') || !sameWindows(current, [[0, bars]])) return null;
  const end = /;[ \t]*(?:\/\/[^\n]*)?$/.exec(body);
  if (!end || !/^(?:export\s+)?(?:const|let|var)\s/.test(body)) return null;
  return join(`${body.slice(0, end.index)}.during("${text}")${body.slice(end.index)}`);
}
