// Recent/pinned nav persistence (`recordVisit`, `togglePin`, `isPinned`) plus
// `resolveRecentNavEntries` for mapping stored deep links back to their longest matching nav-manifest
// entry.
//
// Also `migrateLegacyNavPath(path, commands)` — maps a stored path onto the CURRENT path of the page
// that used to answer to it, driven by each command's own `previousPaths` (declared in
// `server/lib/navManifest.js` beside the page that moved, shipped whole in the palette manifest). A
// pin is a stored route path, so without it a moved page's pin stops matching the manifest and the
// sidebar row silently vanishes on update.
//
// Pure working-set helpers for the sidebar Pinned + Recent sections.
// No DOM / localStorage access here — callers (useNavWorkingSet) own I/O so
// this logic is testable in node. Lists are plain string[] of route paths,
// most-recent-first for Recent and insertion-order for Pinned.

import { matchesPreviousPath, previousPathRedirects, previousPathStaticDepth, previousPathTarget } from './previousPaths.js';

export const RECENT_KEY = 'portos-nav-recent';
export const PINNED_KEY = 'portos-nav-pinned';
export const RECENT_CAP = 5;

const asList = (list) => (Array.isArray(list) ? list : []);
const isPath = (p) => typeof p === 'string' && /^\/(?!\/)/.test(p);

// Pages that show one record at `<route>/<id>`. Every step, shot or tab below that is the same record.
const RECORD_ROUTES = [
  '/apps', '/music-video', '/film', '/creative-director', '/storyboards', '/mood-boards', '/universes',
  '/writers-room/works', '/pipeline/series', '/pipeline/issues', '/story-builder', '/code-animation/production/films',
  '/casting', '/environments', '/objects', '/world-builder',
];
const RECORD_PATH = new RegExp(`^((?:${RECORD_ROUTES.join('|')})/[^/?#]+)(?:[/?#]|$)`);

// One record is one Recent row. The list keeps the latest actual path, so reopening
// it returns to the step, shot or tab the user last visited.
export const recentNavIdentity = (path) => (typeof path === 'string' ? (RECORD_PATH.exec(path)?.[1] ?? path) : path);

// Move/insert `path` to the front of the MRU list, dedup, cap at RECENT_CAP.
export const recordVisit = (path, list) => {
  const current = asList(list);
  if (!isPath(path)) return current;
  const seen = new Set();
  return [path, ...current].filter((p) => {
    const identity = recentNavIdentity(p);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  }).slice(0, RECENT_CAP);
};

// Add `path` if absent, remove it if present.
export const togglePin = (path, list) => {
  const current = asList(list);
  if (!isPath(path)) return current;
  return current.includes(path)
    ? current.filter((p) => p !== path)
    : [...current, path];
};

export const isPinned = (path, list) => asList(list).includes(path);

// Map a stored path onto the current path of the page that used to answer to it,
// preserving whatever followed (`/media/sprites/s-1` → `/sprites/s-1`).
//
// Driven by each nav command's own `previousPaths` — declared in
// `server/lib/navManifest.js` beside the page that moved and shipped whole in the
// palette manifest — so a move is ONE edit there rather than a second table here
// that can disagree. Returns the path unchanged when no page has moved off it.
//
// This is what keeps a pinned sidebar row alive across an app update: a pin is a
// stored route path, and before this a moved page's old path simply stopped
// matching the manifest, so the row silently rendered nothing. Matching is by
// route pattern, the same rule App.jsx's generated redirects use, so a paramless
// previous path (`/ai`) never rewrites a live sibling (`/ai/harnesses`).
export const migrateLegacyNavPath = (path, commands) => {
  if (!isPath(path)) return path;
  let best = null;
  for (const redirect of previousPathRedirects(asList(commands).filter((command) => isPath(command?.path)))) {
    if (!matchesPreviousPath(redirect.from, path)) continue;
    // Longest static head wins, so `/media/universe-builder/:id` beats `/universe-builder/:id`.
    const depth = previousPathStaticDepth(redirect.from);
    if (!best || depth > best.depth) best = { depth, redirect };
  }
  if (!best) return path;
  const [pathname, hash = ''] = path.split('#');
  const [bare, query = ''] = pathname.split('?');
  return previousPathTarget(best.redirect, { pathname: bare, search: query ? `?${query}` : '', hash: hash ? `#${hash}` : '' });
};

// The entry whose `path` is the stored path itself or the longest route containing it
// (`/mood-boards/abc` -> `/mood-boards`), or null. The ONE rule the sidebar and the palette
// share, so a record page resolves to its parent page identically in both.
export const longestParentMatch = (path, entries) => {
  let match = null;
  for (const entry of asList(entries)) {
    const exact = entry.path === path;
    const containsDeepLink = entry.path !== '/' && path.startsWith(`${entry.path}/`);
    if ((exact || containsDeepLink) && (!match || entry.path.length > match.path.length)) match = entry;
  }
  return match;
};

// Resolve stored recent paths against the server-backed nav manifest. Exact
// routes win; deep-link selections fall back to the longest matching base route
// while preserving the stored destination path for navigation.
export const resolveRecentNavEntries = (paths, commands, {
  currentPath = null,
  limit = RECENT_CAP,
} = {}) => {
  const commandList = asList(commands).filter((command) => isPath(command?.path));
  const seenPaths = new Set();
  const resolved = [];

  for (const stored of asList(paths)) {
    // A page that has MOVED still sits in storage under its old path; resolve
    // that to where it lives now so the destination survives the update.
    const path = migrateLegacyNavPath(stored, commandList);
    const identity = recentNavIdentity(path);
    if (!isPath(path) || identity === recentNavIdentity(currentPath) || seenPaths.has(identity)) continue;
    seenPaths.add(identity);

    const match = longestParentMatch(path, commandList);

    if (match) resolved.push({ ...match, path });
    if (resolved.length >= limit) break;
  }

  return resolved;
};

// Display names of record pages (`/mood-boards/<id>` -> the board's name), kept beside the
// path lists so the sidebar can label a row the nav manifest only knows by its parent page.
export const RECORD_TITLES_KEY = 'portos-nav-record-titles';

// Keep only titles for `keepPaths`. Returns the SAME object when nothing was dropped so
// callers can skip a write.
export const pruneRecordTitles = (titles, keepPaths) => {
  const keep = new Set(asList(keepPaths));
  const entries = Object.entries(titles);
  const kept = entries.filter(([path]) => keep.has(path));
  return kept.length === entries.length ? titles : Object.fromEntries(kept);
};
