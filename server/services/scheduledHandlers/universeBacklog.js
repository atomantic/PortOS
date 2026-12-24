/** The universe-walking half of every universe-backed scheduled handler: outstanding-work count and single-universe pick, shared so the pick rule cannot drift between jobs. */

import { BIBLE_ENTRY_BOUNDS } from '../../lib/cos/bibleTaskOptions.js';
import { pluralize } from '../../lib/textUtils.js';
import { getUniverse, listUniverses } from '../universeBuilder.js';
import { ERR_NOT_FOUND } from '../universeBuilder/sanitize.js';
import { claimUniverseEntries, IN_FLIGHT_TTL_HOURS } from './universeInFlight.js';

/** `params.maxEntries` clamped into the range a saved schedule may hold. */
const clampMaxEntries = (params) =>
  Math.min(BIBLE_ENTRY_BOUNDS.max, Math.max(BIBLE_ENTRY_BOUNDS.min, Number(params?.maxEntries) || BIBLE_ENTRY_BOUNDS.default));

/** The universes a job targets: the one it names, or all. Null when the one it names was deleted. */
async function loadUniverses(params) {
  const id = typeof params?.universeId === 'string' ? params.universeId.trim() : '';
  if (!id || id === 'all') return listUniverses();
  return getUniverse(id).then((universe) => [universe], (err) => {
    if (err.code === ERR_NOT_FOUND) return null;
    throw err;
  });
}

/**
 * Walk the targeted universes, count the whole backlog, and claim the next batch from the FIRST
 * universe with work, capped to `maxEntries`. One universe per run: each job's `run` makes a
 * single batched call against one universe, so spreading the cap never held.
 *
 * `rowsFor(universe)` returns outstanding rows and `keyFor(universeId, row)` their in-flight key;
 * rows started within the TTL are counted in `recent` and left out of everything else. `sortRows`
 * orders only the chosen universe's rows. Returns `{ picked, keys, total, recent, max }`, plus
 * `declined` with the reason when the chosen universe is gone; `picked` carries id and name, not
 * the multi-megabyte record. `keys` are already stamped: a caller that starts nothing must hand
 * them to `releaseUniverseEntries`.
 */
export async function claimUniverseBatch(params, { rowsFor, keyFor, sortRows }) {
  const max = clampMaxEntries(params);
  const universes = await loadUniverses(params);
  if (!universes) return { picked: null, keys: [], total: 0, recent: 0, max, declined: 'the chosen universe no longer exists. Choose another one on this task' };
  return claimUniverseEntries((inFlight) => {
    let picked = null;
    let total = 0;
    let recent = 0;
    for (const universe of universes) {
      const outstanding = rowsFor(universe);
      const rows = outstanding.filter((row) => !inFlight.has(keyFor(universe.id, row)));
      total += rows.length;
      recent += outstanding.length - rows.length;
      if (!rows.length || picked) continue;
      picked = {
        universeId: universe.id,
        universeName: universe.name,
        rows: (sortRows ? sortRows(rows) : rows).slice(0, max),
      };
    }
    const keys = picked ? picked.rows.map((row) => keyFor(picked.universeId, row)) : [];
    return { picked, keys, total, recent, max };
  });
}

/** Why a Run declined when the only outstanding entries were started recently. No full stop: the toast adds it. */
export const recentlyStartedReason = (recent, alternative) =>
  `${pluralize(recent, 'entry was', 'entries were')} started in the last ${IN_FLIGHT_TTL_HOURS} hours. Run again later, or ${alternative}`;
