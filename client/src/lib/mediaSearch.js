// `tokenizeQuery`, `matchHaystack` — shared client-side AND-token matching for
// list and picker search boxes.

// Split a query into lowercased whitespace tokens (AND semantics across them).
export function tokenizeQuery(query) {
  return String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
}

// True when the haystack contains every token (substring, any order).
export function matchHaystack(haystack, tokens) {
  return tokens.every((t) => haystack.includes(t));
}
