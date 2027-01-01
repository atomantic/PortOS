/** Store research questions, their runs and the versions of their cited reports.
 *
 * Storage: `db-primary`: machine-local records in normal database backups, with no record events
 * or peer write path. Deleting a version removes its row and the copies of its text in Ask conversations;
 * the run record keeps its own retention.
 */
import { createHash } from 'node:crypto';
import { askSourceId } from '../../lib/askConversationIds.js';
import { RESEARCH_MAX_VERSIONS } from '../../lib/brain/researchSpec.js';
import { query } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { ServerError } from '../../lib/errorHandler.js';
import { eraseSourceIds } from '../askConversations.js';
import { emitToOperators } from '../socketIo.js';

const PG_UNIQUE_VIOLATION = '23505';
const INTERRUPTED_PROBLEM = 'PortOS restarted before this run finished.';

/** Two questions that differ only in case or spacing are the same question. */
export const researchQuestionKey = (question) => createHash('sha256')
  .update(question.trim().replace(/\s+/g, ' ').toLowerCase()).digest('hex');

/** The report a row is a version of, named by its first version. */
export const SERIES = 'COALESCE(series_id, id)';

/** Tell open pages to read these reports again. `seriesId` reaches pages open on another version. */
export const announce = (ids, status, seriesId) => {
  for (const id of ids) emitToOperators('brain:research:changed', { id, status, ...(seriesId && { seriesId }) });
};

const toListItem = (row) => ({
  id: row.id, question: row.question, depth: row.depth, providerId: row.provider_id, model: row.model, effort: row.effort,
  status: row.status, sourceCount: row.source_count, problem: row.problem, runId: row.run_id,
  createdAt: row.created_at, finishedAt: row.finished_at,
  seriesId: row.series_id ?? row.id, pinned: row.pinned, scheduled: row.scheduled,
});
const toReport = (row) => ({
  ...toListItem(row), sourceCount: row.sources?.length ?? null,
  sentPrompt: row.sent_prompt, promptAdditions: row.prompt_additions,
  body: row.body, sources: row.sources, rawText: row.raw_text,
});

/** Save a run before its process starts. Refuses a question that is already running. `seriesId` makes it a new version. */
export async function insertRunningReport({ id, question, depth, providerId, model, effort, sentPrompt, promptAdditions, seriesId = null, scheduled = false }) {
  const { rows: [row] } = await query(`INSERT INTO research_reports
      (id, question, question_key, depth, provider_id, model, effort, status, sent_prompt, prompt_additions, series_id, scheduled)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 'running', $8, $9::jsonb, $10, $11) RETURNING *`,
  [id, question, researchQuestionKey(question), depth, providerId, model ?? null, effort ?? null, sentPrompt, toPgJson(promptAdditions), seriesId, scheduled])
    .catch((error) => {
      if (error.code !== PG_UNIQUE_VIOLATION) throw error;
      throw new ServerError('This question is already being researched.', { status: 409, code: 'RESEARCH_RUNNING' });
    });
  const report = toReport(row);
  announce([id], 'running', report.seriesId);
  return report;
}

export async function setReportRun(id, runId) {
  const { rowCount } = await query("UPDATE research_reports SET run_id = $2, updated_at = NOW() WHERE id = $1 AND status = 'running'", [id, runId]);
  if (rowCount) announce([id], 'running');
}

/** Finish a running report once. Null when it had already finished or was deleted. */
export async function settleReport(id, { status, body = null, sources = null, rawText = null, problem = null, runId = null, model = null }) {
  const { rows: [row] } = await query(`UPDATE research_reports SET status = $2, body = $3, sources = $4::jsonb, raw_text = $5, problem = $6,
      run_id = COALESCE($7, run_id), model = COALESCE($8, model), updated_at = NOW(), finished_at = NOW()
    WHERE id = $1 AND status = 'running' RETURNING *`,
  [id, status, body, sources ? toPgJson(sources) : null, rawText, problem, runId, model]);
  if (!row) return null;
  const report = toReport(row);
  announce([id], status, report.seriesId);
  return report;
}

/**
 * Keep the outcome of a source check. Only `sources` changes. False when the report is gone. The
 * caller announces it once the check is no longer running.
 */
export async function saveSourceChecks(id, sources) {
  const { rowCount } = await query("UPDATE research_reports SET sources = $2::jsonb, updated_at = NOW() WHERE id = $1 AND status = 'complete'",
    [id, toPgJson(sources)]);
  return rowCount > 0;
}

/**
 * Mark reports that still say `running` but have no process as interrupted. The
 * caller names the runs it owns. A database write only: nothing is started again.
 */
export async function interruptUnfinishedReports(liveIds = []) {
  const { rows } = await query(`UPDATE research_reports SET status = 'interrupted', problem = $2, updated_at = NOW(), finished_at = NOW()
    WHERE status = 'running' AND NOT (id = ANY($1::uuid[])) RETURNING id`, [liveIds, INTERRUPTED_PROBLEM]);
  const ids = rows.map((row) => row.id);
  announce(ids, 'interrupted');
  return ids;
}

const escapeLike = (text) => text.replace(/[\\%_]/g, '\\$&');

/**
 * One page of reports, newest first. `q` matches the question and the text. Each report appears once, as its
 * newest version, or as its newest version that matches.
 */
export async function listReports({ q = '', limit, offset }) {
  const params = [q ? `%${escapeLike(q)}%` : null];
  const where = `($1::text IS NULL OR question ILIKE $1 OR body ILIKE $1 OR raw_text ILIKE $1)`;
  const [{ rows }, { rows: [{ total }] }] = await Promise.all([
    query(`WITH shown AS (
        SELECT DISTINCT ON (${SERIES}) id, series_id, question, depth, provider_id, model, effort, status, problem, run_id, created_at, finished_at,
          pinned, scheduled, jsonb_array_length(sources) AS source_count
        FROM research_reports WHERE ${where} ORDER BY ${SERIES}, created_at DESC, id DESC)
      SELECT shown.*, schedules.cadence,
        (SELECT COUNT(*)::int FROM research_reports versions WHERE COALESCE(versions.series_id, versions.id) = COALESCE(shown.series_id, shown.id)) AS version_count
      FROM shown LEFT JOIN research_schedules schedules ON schedules.series_id = COALESCE(shown.series_id, shown.id)
      ORDER BY shown.created_at DESC, shown.id DESC LIMIT $2 OFFSET $3`, [...params, limit, offset]),
    query(`SELECT COUNT(DISTINCT ${SERIES})::int AS total FROM research_reports WHERE ${where}`, params),
  ]);
  return { items: rows.map((row) => ({ ...toListItem(row), versionCount: row.version_count, cadence: row.cadence })), total, limit, offset };
}

export async function readReport(id) {
  const { rows: [row] } = await query('SELECT * FROM research_reports WHERE id = $1', [id]);
  if (!row) throw new ServerError('Report not found.', { status: 404, code: 'NOT_FOUND' });
  return toReport(row);
}

/** Every version of a report, newest first, without its text. */
export async function listVersions(seriesId) {
  const { rows } = await query(`SELECT id, status, pinned, scheduled, created_at, jsonb_array_length(sources) AS source_count
    FROM research_reports WHERE ${SERIES} = $1 ORDER BY created_at DESC, id DESC`, [seriesId]);
  return rows.map((row) => ({
    id: row.id, status: row.status, pinned: row.pinned, scheduled: row.scheduled, sourceCount: row.source_count, createdAt: row.created_at,
  }));
}

/** The complete version before this one, or null when this is the first. */
export async function readPreviousComplete({ id, seriesId }) {
  const { rows: [row] } = await query(`SELECT * FROM research_reports
    WHERE ${SERIES} = $1 AND status = 'complete' AND (created_at, id) < (SELECT created_at, id FROM research_reports WHERE id = $2)
    ORDER BY created_at DESC, id DESC LIMIT 1`, [seriesId, id]);
  return row ? toReport(row) : null;
}

/** A pinned version is never deleted to make room. */
export async function setPinned(id, pinned) {
  const { rows: [row] } = await query('UPDATE research_reports SET pinned = $2, updated_at = NOW() WHERE id = $1 RETURNING *', [id, pinned]);
  if (!row) throw new ServerError('Report not found.', { status: 404, code: 'NOT_FOUND' });
  const report = toReport(row);
  announce([id], report.status, report.seriesId);
  return report;
}

async function afterDelete(rows, seriesId) {
  const ids = rows.map((row) => row.id);
  await eraseSourceIds(ids.map((id) => askSourceId('research', id)));
  announce(ids, 'deleted', seriesId);
  return ids;
}

/** Delete one version, or with `all` every version. A schedule goes with the last one. Refuses while one of them is running. */
export async function deleteReport(id, { all = false } = {}) {
  const { seriesId } = await readReport(id);
  const scope = all ? `${SERIES} = $1` : 'id = $1';
  const { rows } = await query(`DELETE FROM research_reports WHERE ${scope}
    AND NOT EXISTS (SELECT 1 FROM research_reports WHERE ${scope} AND status = 'running') RETURNING id`, [all ? seriesId : id]);
  if (!rows.length) throw new ServerError('Cancel this run before you delete it.', { status: 409, code: 'RESEARCH_RUNNING' });
  const { rowCount } = await query(`DELETE FROM research_schedules WHERE series_id = $1
    AND NOT EXISTS (SELECT 1 FROM research_reports WHERE ${SERIES} = $1)`, [seriesId]);
  return { ok: true, ids: await afterDelete(rows, seriesId), unscheduled: rowCount > 0 };
}

/**
 * Keep the newest `keep` complete versions and the newest `keep` that did not complete, so a run of
 * failures cannot push out the answers. Pinned and running versions stay and do not count.
 */
export async function pruneVersions(seriesId, keep = RESEARCH_MAX_VERSIONS) {
  const { rows } = await query(`DELETE FROM research_reports WHERE NOT pinned AND id IN (
      SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY status = 'complete' ORDER BY created_at DESC, id DESC) AS place
        FROM research_reports WHERE ${SERIES} = $1 AND NOT pinned AND status <> 'running') AS ranked
      WHERE place > $2) RETURNING id`, [seriesId, keep]);
  return afterDelete(rows, seriesId);
}
