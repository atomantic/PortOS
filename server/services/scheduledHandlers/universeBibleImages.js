/**
 * Scheduled handler `universe-bible-images` — render images for universe bible
 * entries that have none.
 *
 * PROGRAMMATIC: no agent is spawned. PortOS compiles the missing entries' render
 * prompts itself and enqueues them on the media job queue, exactly as the
 * Universe Builder's "Render" button does. `params.mode` names the render backend;
 * unset falls through to the universe-bible render-target ladder. See
 * `scheduledHandlers/index.js`.
 *
 * "Has no image" means the entry's `imageRefs[]` is empty — the same array the
 * collection hook appends a finished render's filename to. An entry that has
 * ever rendered successfully is skipped forever after, so repeated runs walk
 * down the backlog instead of re-rendering the same entries.
 */

import { getWorldCategoryKeys } from '../universeBuilder/sanitize.js';
import { renderUniverseJobs } from '../universeBuilderRender.js';
import { getUniverseEntriesInFlight, recordUniverseEntriesInFlight } from './universeInFlight.js';
import { BIBLE_FIELD, BIBLE_KEYS, BIBLE_KINDS } from '../../lib/story/storyBible.js';
import { bibleEntryIsDescribed } from '../../lib/universe/universeBibleCompleteness.js';
import { collectUniverseBacklog } from './universeBacklog.js';

// Universe array key → the canon kind `bibleEntryIsDescribed` measures. Derived
// from `BIBLE_FIELD` rather than hand-written, so a future canon kind flows
// through this walker the way `BIBLE_KEYS` promises.
const CANON_TRUNK_KIND = Object.freeze(Object.fromEntries(BIBLE_KINDS.map((kind) => [BIBLE_FIELD[kind], kind])));
const CANON_TRUNKS = BIBLE_KEYS;

const hasNoImage = (entry) => !Array.isArray(entry?.imageRefs) || entry.imageRefs.length === 0;

// The label `compilePrompts` matches a selection against, per entry kind. Canon
// places may carry only a slugline, which is the identifier compile.js falls
// back to — mirror that or those entries become unselectable.
const canonLabel = (trunk, entry) =>
  (typeof entry?.name === 'string' && entry.name.trim())
    ? entry.name
    : (trunk === 'places' && typeof entry?.slugline === 'string' ? entry.slugline : '');

const wantsScope = (scope, kind) => scope === 'all' || !scope || scope === kind;

/**
 * Every image-less entry in one universe, as `{ kind, categoryKey, label }`
 * rows in a stable order (variations → sheets → canon), so a capped run always
 * chews through the same backlog front-to-back rather than sampling randomly.
 *
 * `requireDescribed` holds back canon entries that have no description yet, so a
 * user who also runs the `universe-bible-describe` task spends image quota
 * on entries worth rendering rather than on a name with nothing behind it. Only
 * canon can be under-described — a variation or composite sheet cannot exist
 * without its prompt (the sanitizer drops one that has none).
 */
export function findMissingImageEntries(universe, { scope = 'all', requireDescribed = false } = {}) {
  const rows = [];
  if (wantsScope(scope, 'variations')) {
    for (const categoryKey of getWorldCategoryKeys(universe?.categories)) {
      for (const variation of universe?.categories?.[categoryKey]?.variations || []) {
        if (!hasNoImage(variation) || !variation?.label) continue;
        rows.push({ kind: 'variation', categoryKey, label: variation.label });
      }
    }
  }
  if (wantsScope(scope, 'sheets')) {
    for (const sheet of universe?.compositeSheets || []) {
      if (!hasNoImage(sheet) || !sheet?.label) continue;
      rows.push({ kind: 'sheet', label: sheet.label });
    }
  }
  if (wantsScope(scope, 'canon')) {
    for (const trunk of CANON_TRUNKS) {
      for (const entry of universe?.[trunk] || []) {
        const label = canonLabel(trunk, entry);
        if (!hasNoImage(entry) || !label) continue;
        // `core` depth, not `full`: the gate is "is there anything to render
        // from", not "is the sheet finished". Holding a fully-described
        // character back because its `dislikes` is blank would park most of a
        // real universe behind a job the user may not even have configured.
        if (requireDescribed && !bibleEntryIsDescribed(CANON_TRUNK_KIND[trunk], entry, { depth: 'core' })) continue;
        rows.push({ kind: 'canon', categoryKey: trunk, label });
      }
    }
  }
  return rows;
}

/** Turn capped rows back into the three selection shapes `compilePrompts` reads. */
export function buildRenderSelection(rows) {
  const selection = {};
  const canonSelection = {};
  const sheetSelection = [];
  for (const row of rows) {
    if (row.kind === 'variation') (selection[row.categoryKey] ||= []).push(row.label);
    else if (row.kind === 'canon') (canonSelection[row.categoryKey] ||= []).push(row.label);
    else sheetSelection.push(row.label);
  }
  return { selection, canonSelection, sheetSelection };
}

/**
 * Rows this job would render next, plus the total backlog. The universe walk and the one-universe-per-run rule are shared
 * with the describe job (`universeBacklog.js`).
 *
 * `inFlight` is the set of keys this job has already enqueued recently.
 * `imageRefs` only fills in when a render COMPLETES, and a cloud render
 * can take minutes — so without this the next run re-selects the same entries
 * and enqueues them again, making zero progress.
 */
async function collect(params, inFlight = new Set()) {
  const scope = typeof params?.scope === 'string' ? params.scope : 'all';
  const requireDescribed = params?.requireDescribed === true;
  return collectUniverseBacklog(params, {
    // Labels are what `compilePrompts` selects on and they are NOT unique
    // (nothing dedupes them on write), so a case-insensitive dedupe here keeps
    // one row from expanding into several renders and blowing past the cap.
    rowsFor: (universe) => dedupeByLabel(findMissingImageEntries(universe, { scope, requireDescribed }))
      .filter((row) => !inFlight.has(inFlightKey(universe.id, row))),
  });
}

// Keyed on the same identity `dedupeByLabel` uses. Label alone would let one
// enqueued variation hide an unrelated canon entry that happens to share its
// name for six hours — dropping it from both the pick AND the backlog count.
export const inFlightKey = (universeId, row) =>
  `${universeId}:${row.kind}:${row.categoryKey || ''}:${String(row.label).toLowerCase()}`;

/**
 * One row per case-insensitive label within a category/trunk. `compilePrompts`
 * matches a selection entry against EVERY variation whose label matches
 * case-insensitively, so two entries sharing a label (legal — no writer dedupes
 * them) turn one selected row into two enqueued renders, one of which may
 * already have an image.
 */
function dedupeByLabel(rows) {
  const seen = new Set();
  return rows.filter((row) => {
    const key = `${row.kind}:${row.categoryKey || ''}:${String(row.label).toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Enqueue the next batch. The render backend is `params.mode`, else whatever the
 * universe-bible render-target ladder decides.
 */
export async function run({ params, job, force = false } = {}) {
  const mode = typeof params?.mode === 'string' && params.mode ? params.mode : undefined;

  // A forced run ignores the cooldown: the user clicked ▶ on this exact job, and
  // 'already queued' is the state they are most likely trying to push past.
  const { picked, total, max } = await collect(params, force ? new Set() : await getUniverseEntriesInFlight());
  if (!picked) return { dispatched: false, reason: 'no bible entries are missing images' };

  const { selection, canonSelection, sheetSelection } = buildRenderSelection(picked.rows);

  const result = await renderUniverseJobs(picked.universeId, {
    promptMode: 'all',
    selection,
    canonSelection,
    sheetSelection,
    batchPerVariation: 1,
    mode,
    cloudModel: job?.model || undefined,
  }, (err) => err);

  // Stamp the entries as enqueued BEFORE reporting success. `imageRefs` only
  // fills in when the render completes, so this cooldown is the only thing
  // stopping the next run from re-selecting the same entries.
  await recordUniverseEntriesInFlight(picked.rows.map((row) => inFlightKey(picked.universeId, row)));

  console.log(`🖼️ Bible images: rendered ${result.promptCount} bible image(s) for "${picked.universeName}" via ${result.mode}`);
  return {
    dispatched: true,
    summary: `Queued ${result.promptCount} image render${result.promptCount === 1 ? '' : 's'} for "${picked.universeName}" via ${result.mode}`,
    detail: { universeId: picked.universeId, runId: result.runId, jobIds: result.jobIds, mode: result.mode, backlog: total, cap: max },
  };
}
