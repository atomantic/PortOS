/** Store queued idea drafts and their immutable reviewed versions.
 *
 * Storage: `db-primary` — machine-local records in normal database backups.
 * No record events or peer write path; snapshots retain private owner context.
 */
import { randomUUID } from 'node:crypto';
import { query, withTransaction } from '../../lib/db.js';
import { normalizePgString, toPgJson } from '../../lib/pgJson.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';
import { ServerError } from '../../lib/errorHandler.js';

const conflict = () => new ServerError('This idea already has an active draft. Review or park it before queuing again.', { status: 409, code: 'IDEA_DRAFT_CONFLICT' });
const missing = () => new ServerError('Idea draft not found.', { status: 404, code: 'NOT_FOUND' });
// A database copy restored onto another installation never inherits dispatch consent.
const owner = async () => {
  const id = await getInstanceId();
  if (!id || id === UNKNOWN_INSTANCE_ID) throw new ServerError('This instance has not initialized its identity.', { status: 503, code: 'IDEA_DRAFT_INSTANCE' });
  return id;
};
const EXPIRED_REASON = 'The draft did not finish before its night window ended.';
const lock = client => client.query('SELECT pg_advisory_xact_lock($1)', [1196406704]);

export async function queueDraft(idea, input) {
  const instanceId = await owner();
  return withTransaction(async client => {
    await lock(client);
    const { rows: [prior] } = await client.query('SELECT version, status FROM brain_idea_drafts WHERE idea_id = $1 AND instance_id = $2 ORDER BY version DESC LIMIT 1', [idea.id, instanceId]);
    if (['queued', 'running', 'ready', 'failed'].includes(prior?.status)) throw conflict();
    const request = { ...input, idea: { title: idea.title, oneLiner: idea.oneLiner, notes: idea.notes || '' } };
    const { rows: [draft] } = await client.query(`INSERT INTO brain_idea_drafts
      (id, idea_id, version, title, status, request, instance_id) VALUES ($1, $2, $3, $4, 'queued', $5::jsonb, $6) RETURNING *`,
    [randomUUID(), idea.id, (prior?.version || 0) + 1, normalizePgString(idea.title), toPgJson(request), instanceId]);
    return draft;
  });
}

export async function claimNightlyDraft(day) {
  const instanceId = await owner();
  return withTransaction(async client => {
    await lock(client);
    const { rowCount } = await client.query('SELECT 1 FROM brain_idea_drafts WHERE instance_id = $3 AND (attempted_day = $1 OR status = $2) LIMIT 1', [day, 'running', instanceId]);
    if (rowCount) return null;
    const { rows: [draft] } = await client.query(`UPDATE brain_idea_drafts SET status = 'running', attempted_day = $1, updated_at = NOW()
      WHERE id = (SELECT id FROM brain_idea_drafts WHERE status = 'queued' AND instance_id = $2 ORDER BY created_at, id LIMIT 1)
      RETURNING *`, [day, instanceId]);
    return draft ?? null;
  });
}

export async function updateRunningPrompt(id, prompt) {
  const { rowCount } = await query('UPDATE brain_idea_drafts SET sent_prompt = $2 WHERE id = $1 AND status = $3 AND instance_id = $4', [id, prompt, 'running', await owner()]);
  return rowCount === 1;
}

export async function settleDraft(id, status, output = null, failureReason = null) {
  const { rows: [draft] } = await query(`UPDATE brain_idea_drafts SET status = $2, output = $3, failure_reason = $5, updated_at = NOW()
    WHERE id = $1 AND status = 'running' AND instance_id = $4 RETURNING *`,
  [id, status, output == null ? null : normalizePgString(output), await owner(), failureReason == null ? null : normalizePgString(failureReason)]);
  return draft ?? null;
}

// Only the server process runs this scheduler. Claims from previous local
// calendar days are never replayed; they can be explicitly revised or parked.
export async function markExpiredDrafts(day) {
  const { rowCount } = await query(`UPDATE brain_idea_drafts SET status = 'failed', failure_reason = $3, updated_at = NOW()
    WHERE status = 'running' AND attempted_day < $1 AND instance_id = $2`, [day, await owner(), EXPIRED_REASON]);
  return rowCount;
}

export async function readDraft(id) {
  const { rows: [draft] } = await query('SELECT * FROM brain_idea_drafts WHERE id = $1 AND instance_id = $2', [id, await owner()]);
  if (!draft) throw missing();
  return draft;
}

export async function listDrafts(limit = 30, statuses = null) {
  const { rows } = await query(`SELECT id, idea_id, version, title, status, updated_at, created_at FROM brain_idea_drafts
    WHERE instance_id = $3 AND ($1::text[] IS NULL OR status = ANY($1)) ORDER BY updated_at DESC, id LIMIT $2`, [statuses, limit, await owner()]);
  return rows;
}

export async function decideDraft(id, input) {
  const instanceId = await owner();
  return withTransaction(async client => {
    await lock(client);
    const { rows: [draft] } = await client.query('SELECT * FROM brain_idea_drafts WHERE id = $1 AND instance_id = $2 FOR UPDATE', [id, instanceId]);
    if (!draft) throw missing();
    const available = input.action === 'park' ? ['queued', 'ready', 'failed'] : input.action === 'revise' ? ['ready', 'failed'] : ['ready'];
    if (!available.includes(draft.status)) throw conflict();
    const status = { keep: 'kept', park: 'parked', revise: 'superseded' }[input.action];
    const { rows: [updated] } = await client.query('UPDATE brain_idea_drafts SET status = $2, updated_at = NOW() WHERE id = $1 RETURNING *', [id, status]);
    if (input.action !== 'revise') return updated;
    const { rows: [next] } = await client.query(`INSERT INTO brain_idea_drafts
      (id, idea_id, version, title, status, request, parent_id, feedback, instance_id)
      VALUES ($1, $2, $3, $4, 'queued', $5::jsonb, $6, $7, $8) RETURNING *`,
    [randomUUID(), draft.idea_id, draft.version + 1, draft.title, toPgJson(draft.request), draft.id, normalizePgString(input.feedback), instanceId]);
    return next;
  });
}
