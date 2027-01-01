/** Store how often each research report is refreshed. Storage: `db-primary`, machine-local, like the reports. */
import { query } from '../../lib/db.js';
import { SERIES } from './store.js';

const toSchedule = (row) => ({
  seriesId: row.series_id, cadence: row.cadence, anchorAt: row.anchor_at, skippedAt: row.skipped_at, skipReason: row.skip_reason,
});

export async function readSchedule(seriesId) {
  const { rows: [row] } = await query('SELECT * FROM research_schedules WHERE series_id = $1', [seriesId]);
  return row ? toSchedule(row) : null;
}

export async function listSchedules() {
  const { rows } = await query('SELECT * FROM research_schedules ORDER BY anchor_at, series_id');
  return rows.map(toSchedule);
}

/** Set how often a report is refreshed, counted from now, or remove its schedule with null. */
export async function saveSchedule(seriesId, cadence) {
  if (!cadence) {
    await query('DELETE FROM research_schedules WHERE series_id = $1', [seriesId]);
    return;
  }
  await query(`INSERT INTO research_schedules (series_id, cadence) VALUES ($1, $2)
    ON CONFLICT (series_id) DO UPDATE SET cadence = EXCLUDED.cadence, anchor_at = NOW(), skipped_at = NULL, skip_reason = NULL`, [seriesId, cadence]);
}

/**
 * Take a due run before it starts, and answer with the newest version to refresh. Null when the schedule or
 * the report is gone, or when this slot was already taken: a timer that fires again within a day, in this
 * process or after a restart, finds the claim. The shortest cadence is a week.
 * @returns {Promise<{ id: string, status: string } | null>}
 */
export async function claimScheduledRun(seriesId) {
  const { rows: [row] } = await query(`WITH claimed AS (
      UPDATE research_schedules SET claimed_at = NOW(), skipped_at = NULL, skip_reason = NULL
      WHERE series_id = $1 AND (claimed_at IS NULL OR claimed_at < NOW() - INTERVAL '1 day') RETURNING series_id)
    SELECT id, status FROM research_reports WHERE ${SERIES} = (SELECT series_id FROM claimed) ORDER BY created_at DESC, id DESC LIMIT 1`, [seriesId]);
  return row ?? null;
}

export async function recordSkip(seriesId, reason) {
  await query('UPDATE research_schedules SET skipped_at = NOW(), skip_reason = $2 WHERE series_id = $1', [seriesId, reason]);
}
