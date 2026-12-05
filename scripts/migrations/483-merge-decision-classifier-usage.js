/**
 * Move the `jev` and `laya-mlx` feature-usage days onto the merged `decision-classifiers` area.
 *
 * The two feature areas became one (#21693). `feature_usage_days` rows are keyed by area id, and a row under an id the catalog no longer has is never read again, so without this the merged area would restart from no usage and resolve a lower priority tier
 * than the install's own history supports. Visits on the same day are summed, and added to any row the merged area already has for that day.
 *
 * One statement, so the move is atomic. Idempotent: with no old rows it changes nothing.
 */

import { query } from '../../server/lib/db.js';

const RETIRED_AREA_IDS = ['jev', 'laya-mlx'];
const MERGED_AREA_ID = 'decision-classifiers';
const UNDEFINED_TABLE = '42P01';

const MERGE_SQL = `
  WITH moved AS (
    DELETE FROM feature_usage_days WHERE area_id = ANY($1::text[]) RETURNING day, visits
  )
  INSERT INTO feature_usage_days (area_id, day, visits)
  SELECT $2::text, day, SUM(visits)::integer FROM moved GROUP BY day
  ON CONFLICT (area_id, day) DO UPDATE SET visits = feature_usage_days.visits + EXCLUDED.visits`;

export default {
  // Opens PostgreSQL directly; the disposable boot smoke has no database, so its runner skips this (never recording it).
  requiresPostgres: true,
  async up() {
    const result = await query(MERGE_SQL, [RETIRED_AREA_IDS, MERGED_AREA_ID]).catch((error) => {
      // The table is created by the server's schema pass, which a fresh install has not run yet: there is no usage to move.
      if (error?.code === UNDEFINED_TABLE) return { rowCount: 0 };
      throw error;
    });
    const days = result.rowCount || 0;
    if (days > 0) console.log(`🧮 Decision classifiers: moved ${days} feature-usage day(s) onto the merged area`);
    return { days };
  },
};
