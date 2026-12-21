// Searchable script text of a work's active draft, for ⌘K and the Film library.
// A draft body is a file; an unchanged work is read once, then served from this bounded cache.

import { readDraftFile } from '../workManifest.js';

// Per-work text cap and cache size (LRU). A longer script is searchable up to its first 200 KB.
export const SCRIPT_TEXT_MAX_CHARS = 200 * 1024;
export const SCRIPT_CACHE_MAX_WORKS = 200;

// Map iteration order is insertion order, so re-inserting on a hit keeps the oldest entry first.
const cache = new Map();

/**
 * The active draft's text for a work summary or manifest. The cache key is the work id, active
 * draft id and updatedAt, so a saved edit, a restored draft or a new active draft re-reads.
 */
export async function readScriptText(work) {
  const draftId = work?.activeDraftVersionId;
  if (!work?.id || !draftId) return '';
  const hit = cache.get(work.id);
  if (hit && hit.draftId === draftId && hit.updatedAt === work.updatedAt) {
    cache.delete(work.id);
    cache.set(work.id, hit);
    return hit.text;
  }
  const text = (await readDraftFile(work.id, draftId)).slice(0, SCRIPT_TEXT_MAX_CHARS);
  cache.delete(work.id);
  cache.set(work.id, { draftId, updatedAt: work.updatedAt, text });
  while (cache.size > SCRIPT_CACHE_MAX_WORKS) cache.delete(cache.keys().next().value);
  return text;
}

const LINE_MAX_CHARS = 200;

/** The first script line containing the lowercase query, trimmed and bounded; null when none does. */
export function matchingScriptLine(text, lowerQuery) {
  const line = text.split('\n').find((candidate) => candidate.toLowerCase().includes(lowerQuery));
  return line ? line.trim().slice(0, LINE_MAX_CHARS) : null;
}

export function _resetScriptTextCache() {
  cache.clear();
}
