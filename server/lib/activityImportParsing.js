/** Shared parsing primitives for the history importers (Spotify, YouTube, Gmail mbox): export JSON text to records, and timestamps to UTC ISO. */

// Parse the text of a single history JSON file into a record array.
// Tolerates a top-level array (the normal shape) and a `{ items: [...] }`
// wrapper; anything else yields []. Throws only on malformed JSON.
export function parseHistoryJsonText(text) {
  const parsed = JSON.parse(text);
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.items)) return parsed.items;
  return [];
}

// Resolve an export timestamp (ISO-8601 or RFC-2822, both with an explicit
// offset or `Z`) to a UTC ISO string, or null if unparseable. V8's Date parses
// both, so there is no OS-timezone ambiguity to correct for.
export function resolveInstantIso(value) {
  if (!value) return null;
  const d = new Date(String(value).trim());
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
