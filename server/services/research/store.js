/** Store research questions, their runs and the cited reports.
 *
 * Storage: `db-primary`: machine-local records in normal database backups, with no record events
 * or peer write path. Deleting a report removes its row; the run record keeps its own retention.
 */
import { createHash } from 'node:crypto';
import { query } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { ServerError } from '../../lib/errorHandler.js';
import { emitToOperators } from '../socketIo.js';

const PG_UNIQUE_VIOLATION = '23505';
const INTERRUPTED_PROBLEM = 'PortOS restarted before this run finished.';

/** Two questions that differ only in case or spacing are the same question. */
export const researchQuestionKey = (question) => createHash('sha256')
  .update(question.trim().replace(/\s+/g, ' ').toLowerCase()).digest('hex');

/** Tell open pages to read these reports again. */
export const announce = (ids, status) => {
  for (const id of ids) emitToOperators('brain:research:changed', { id, status });
};

const toListItem = (row) => ({
  id: row.id, question: row.question, depth: row.depth, providerId: row.provider_id, model: row.model, effort: row.effort,
  status: row.status, sourceCount: row.source_count, problem: row.problem, runId: row.run_id,
  createdAt: row.created_at, finishedAt: row.finished_at,
});
const toReport = (row) => ({
  ...toListItem(row), sourceCount: row.sources?.length ?? null,
  sentPrompt: row.sent_prompt, promptAdditions: row.prompt_additions,
  body: row.body, sources: row.sources, rawText: row.raw_text,
});

/** Save a run before its process starts. Refuses a question that is already running. */
export async function insertRunningReport({ id, question, depth, providerId, model, effort, sentPrompt, promptAdditions }) {
  const { rows: [row] } = await query(`INSERT INTO research_reports
      (id, question, question_key, depth, provider_id, model, effort, status, sent_prompt, prompt_additions)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 'running', $8, $9::jsonb) RETURNING *`,
  [id, question, researchQuestionKey(question), depth, providerId, model ?? null, effort ?? null, sentPrompt, toPgJson(promptAdditions)])
    .catch((error) => {
      if (error.code !== PG_UNIQUE_VIOLATION) throw error;
      throw new ServerError('This question is already being researched.', { status: 409, code: 'RESEARCH_RUNNING' });
    });
  announce([id], 'running');
  return toReport(row);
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
  if (row) announce([id], status);
  return row ? toReport(row) : null;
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

/** One page, newest question first. `q` matches the question and the text of the report. */
export async function listReports({ q = '', limit, offset }) {
  const params = [q ? `%${escapeLike(q)}%` : null];
  const where = `($1::text IS NULL OR question ILIKE $1 OR body ILIKE $1 OR raw_text ILIKE $1)`;
  const [{ rows }, { rows: [{ total }] }] = await Promise.all([
    query(`SELECT id, question, depth, provider_id, model, effort, status, problem, run_id, created_at, finished_at,
        jsonb_array_length(sources) AS source_count
      FROM research_reports WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [...params, limit, offset]),
    query(`SELECT COUNT(*)::int AS total FROM research_reports WHERE ${where}`, params),
  ]);
  return { items: rows.map(toListItem), total, limit, offset };
}

export async function readReport(id) {
  const { rows: [row] } = await query('SELECT * FROM research_reports WHERE id = $1', [id]);
  if (!row) throw new ServerError('Report not found.', { status: 404, code: 'NOT_FOUND' });
  return toReport(row);
}

export async function deleteReport(id) {
  const { rowCount } = await query("DELETE FROM research_reports WHERE id = $1 AND status <> 'running'", [id]);
  if (!rowCount) {
    await readReport(id); // 404 when it is gone
    throw new ServerError('Cancel this run before you delete it.', { status: 409, code: 'RESEARCH_RUNNING' });
  }
  announce([id], 'deleted');
  return { ok: true, id };
}
