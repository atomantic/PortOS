/** Store per-shot opt-ins and revision-linked continuity reports locally in PostgreSQL. */

import { query } from '../../lib/db.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { toPgJson } from '../../lib/pgJson.js';
import { continuityAuditSettingsSchema, continuityReportSchema } from '../../lib/continuityValidation.js';
import { videoGenEvents } from '../videoGen/events.js';
import { withLiveContinuityScope } from './scopeLifecycle.js';
import { loadContinuityScope, requireShot } from './ledger.js';

const shotKey = ({ kind, id, shotId }) => [kind, id, shotId];

export async function getContinuitySettings(shot) {
  const { rows: [row] } = await query(
    'SELECT data FROM continuity_shot_settings WHERE project_kind = $1 AND project_id = $2 AND shot_id = $3', shotKey(shot),
  );
  return row ? continuityAuditSettingsSchema.parse(row.data) : null;
}

export async function setContinuitySettings(shot, settings) {
  const { shots } = await loadContinuityScope(shot);
  requireShot(shots, shot.shotId);
  const key = shotKey(shot);
  if (settings === null) {
    await query('DELETE FROM continuity_shot_settings WHERE project_kind = $1 AND project_id = $2 AND shot_id = $3', key);
  } else {
    await withLiveContinuityScope({ kind: shot.kind, id: shot.id }, execute => execute(`INSERT INTO continuity_shot_settings (project_kind, project_id, shot_id, data) VALUES ($1, $2, $3, $4)
      ON CONFLICT (project_kind, project_id, shot_id) DO UPDATE SET data = EXCLUDED.data`, [...key, toPgJson(settings)]));
  }
  return settings;
}

export async function saveContinuityReport(shot, report) {
  const data = continuityReportSchema.parse(report);
  const { rowCount } = await withLiveContinuityScope({ kind: shot.kind, id: shot.id }, execute => execute(`INSERT INTO continuity_reports (project_kind, project_id, shot_id, job_id, asset_id, data)
    VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (job_id) DO NOTHING`, [
    ...shotKey(shot), data.jobId, data.assetId, toPgJson(data),
  ]));
  if (rowCount) videoGenEvents.emit('continuity-report', data);
  return data;
}

export async function getContinuityReport({ assetId, shot, jobId }) {
  let result;
  if (jobId) result = await query('SELECT data FROM continuity_reports WHERE job_id = $1', [jobId]);
  else if (shot) result = await query(`SELECT data FROM continuity_reports
    WHERE project_kind = $1 AND project_id = $2 AND shot_id = $3
    ORDER BY created_at DESC, job_id DESC LIMIT 1`, shotKey(shot));
  else result = await query(`SELECT data FROM continuity_reports
    WHERE asset_id = $1 ORDER BY created_at DESC, job_id DESC LIMIT 1`, [assetId]);
  return result.rows[0] ? continuityReportSchema.parse(result.rows[0].data) : null;
}

/**
 * The newest report for a clip and whether the facts it checked changed since: `null` when that
 * is unknown (a report made before facts were recorded, or no ledger on this backend), `true`
 * when the shot's effective facts differ or the shot left its plan. Only that shot's evidence
 * is affected; other shots' reports keep their verdict.
 */
export async function getContinuityAssetReport(assetId) {
  const { rows: [row] } = await query(`SELECT project_kind, project_id, shot_id, data FROM continuity_reports
    WHERE asset_id = $1 ORDER BY created_at DESC, job_id DESC LIMIT 1`, [assetId]);
  if (!row) return { report: null, factsChanged: null };
  const report = continuityReportSchema.parse(row.data);
  if (!report.factsHash || isFileBackend()) return { report, factsChanged: null };
  const shot = {
    kind: row.project_kind, id: row.project_id, shotId: row.shot_id, ...(report.draftId ? { draftId: report.draftId } : {}),
  };
  const { continuityFactsHash, continuityForRender } = await import('./renderInputs.js');
  // A shot that left its plan (null for Film, NOT_FOUND otherwise) no longer has these facts.
  const current = await continuityForRender(shot).catch(error => {
    if (error?.code === 'NOT_FOUND') return null;
    throw error;
  });
  return { report, factsChanged: !current || continuityFactsHash(current.chips) !== report.factsHash };
}

export async function listContinuityReportFrames() {
  const { rows } = await query(`
    SELECT DISTINCT frame->>'filename' AS filename
    FROM continuity_reports, jsonb_array_elements(data->'frames') AS frame
  `);
  return new Set(rows.map(({ filename }) => filename));
}
