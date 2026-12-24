/** The universe-walking half of every universe-backed scheduled handler: outstanding-work count and single-universe pick, shared so the pick rule cannot drift between jobs. */

import { pluralize } from '../../lib/textUtils.js';
import { getUniverse, listUniverses } from '../universeBuilder.js';
import { claimUniverseEntries, IN_FLIGHT_TTL_HOURS } from './universeInFlight.js';

// `lib/cos/cosTaskMetadata.js` accepts the same range when a schedule saves `maxEntries`.
const ENTRY_BOUNDS = { min: 1, max: 50, default: 10 };

/** `params.maxEntries` clamped into the range a saved schedule may hold. */
const clampMaxEntries = (params) =>
  Math.min(ENTRY_BOUNDS.max, Math.max(ENTRY_BOUNDS.min, Number(params?.maxEntries) || ENTRY_BOUNDS.default));

/** The universes a job targets: the one it names, or all. A deleted universe reports zero pending rather than wedging the family. */
async function loadUniverses(params) {
  const id = typeof params?.universeId === 'string' ? params.universeId.trim() : '';
  if (!id || id === 'all') return listUniverses();
  return getUniverse(id).then((universe) => [universe]).catch(() => []);
}

/**
 * Walk the targeted universes, count the whole backlog, and claim the next batch from the FIRST
 * universe with work, capped to `maxEntries`. One universe per run: each job's `run` makes a
 * single batched call against one universe, so spreading the cap never held.
 *
 * `rowsFor(universe)` returns outstanding rows and `keyFor(universeId, row)` their in-flight key;
 * rows started within the TTL are counted in `recent` and left out of everything else. `sortRows`
 * orders only the chosen universe's rows. Returns `{ picked, keys, total, recent, max }`; `picked`
 * carries id and name, not the multi-megabyte record. `keys` are already stamped: a caller that
 * starts nothing must hand them to `releaseUniverseEntries`.
 */
export async function claimUniverseBatch(params, { rowsFor, keyFor, sortRows }) {
  const max = clampMaxEntries(params);
  const universes = await loadUniverses(params);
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
