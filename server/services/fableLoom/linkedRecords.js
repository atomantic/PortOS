// A loom's universe and series links are soft refs: the record can be deleted
// while the loom lives on. Only "not found" reads as "no linked record"; any
// other failure (a database outage included) still rejects.
import { nullIfMissing } from '../../lib/codedError.js';
import { getSeries } from '../pipeline/series.js';
import { ERR_NOT_FOUND as SERIES_NOT_FOUND } from '../pipeline/seriesSanitize.js';
import { getUniverse } from '../universeBuilder.js';
import { ERR_NOT_FOUND as UNIVERSE_NOT_FOUND } from '../universeBuilder/sanitize.js';

export const findLinkedUniverse = (id, load = getUniverse) =>
  Promise.resolve(load(id)).catch(nullIfMissing(UNIVERSE_NOT_FOUND));

export const findLinkedSeries = (id, load = getSeries) =>
  Promise.resolve(load(id)).catch(nullIfMissing(SERIES_NOT_FOUND));

/** The id of the universe a loom is told in: its own link, else its series' universe. */
export const findLoomUniverseId = async (loom, loadSeries) => {
  if (loom.universeId) return loom.universeId;
  const series = loom.seriesId ? await findLinkedSeries(loom.seriesId, loadSeries) : null;
  return series?.universeId || null;
};

/** The universe a loom is told in, or null without a link or when the record was deleted. */
export const findLoomUniverse = async (loom, { loadUniverse, loadSeries } = {}) => {
  const id = await findLoomUniverseId(loom, loadSeries);
  return id ? findLinkedUniverse(id, loadUniverse) : null;
};
