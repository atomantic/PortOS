// Shared visible-text snapshot cap and word-boundary truncation used by both
// `client/src/services/domIndex.js` and `server/sockets/voice/turnHandlers.js`
// so the ~8 KB limit documented on the `ui_read` tool holds identically
// whether truncation happens client-side or server-side.

export const MAX_UI_TEXT_CHARS = 8000;

// Truncate on the last whitespace boundary (space / newline / tab) so the
// tail isn't a partial token, then append an ellipsis. Matches ANY whitespace,
// not just space, because `extractVisibleText` inserts `\n\n` between blocks —
// a strict space-only search would hard-cut mid-token whenever the nearest
// break is a block separator.
export const truncateOnWordBoundary = (text, max) => {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  // /\s\S*$/ finds the LAST whitespace character (followed by zero or more
  // non-whitespace chars to end-of-string). Returns -1 when no whitespace
  // exists at all (a single mega-token longer than `max`), in which case
  // we hard-cut at `max` rather than emit an empty string.
  const lastWs = cut.search(/\s\S*$/);
  return `${cut.slice(0, lastWs > 0 ? lastWs : max)}…`;
};
