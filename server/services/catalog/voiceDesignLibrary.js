/**
 * Persist reusable text-first voice directions in the Creative Catalog.
 *
 * Storage: `db-primary` — machine-local `catalog_voice_designs` rows, included
 * in database backups and never federated. Casting and audition take copies.
 */
import { randomUUID } from 'node:crypto';
import { query } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { toPgJson } from '../../lib/pgJson.js';

const PAGE = 30;

export async function listVoiceDesigns({ q, offset }) {
  const { rows: [{ items, total }] } = await query(`
    WITH matching AS (
      SELECT id, label, data FROM catalog_voice_designs
      WHERE strpos(lower(label), lower($1)) > 0
        OR strpos(lower(data->>'description'), lower($1)) > 0
    )
    SELECT
      ARRAY(SELECT data FROM matching ORDER BY lower(label), id LIMIT $2 OFFSET $3) AS items,
      (SELECT count(*)::int FROM matching) AS total
  `, [q, PAGE, offset]);
  const end = offset + PAGE;
  return { items, nextCursor: end < total ? String(end) : null, total };
}

function requireRecord(rows) {
  if (!rows.length) throw new ServerError('Voice design not found.', { status: 404 });
  return rows[0].data;
}

export async function getVoiceDesign(id) {
  const { rows } = await query('SELECT data FROM catalog_voice_designs WHERE id = $1', [id]);
  return requireRecord(rows);
}

export async function createVoiceDesign(input) {
  const id = randomUUID();
  const now = new Date().toISOString();
  const item = { ...input, id, createdAt: now, updatedAt: now, revision: 1 };
  const { rows } = await query('INSERT INTO catalog_voice_designs (id, data) VALUES ($1, $2) RETURNING data',
    [id, toPgJson(item)]);
  return rows[0].data;
}

export async function updateVoiceDesign(id, { revision, ...input }) {
  const patch = { ...input, revision: revision + 1, updatedAt: new Date().toISOString() };
  const { rows } = await query(
    "UPDATE catalog_voice_designs SET data = data || $2::jsonb WHERE id = $1 AND data->>'revision' = $3 RETURNING data",
    [id, toPgJson(patch), String(revision)],
  );
  if (rows.length) return rows[0].data;
  await getVoiceDesign(id);
  throw new ServerError('This voice design changed. Review the saved version before trying again.', {
    status: 409, code: 'VOICE_DESIGN_CONFLICT',
  });
}

export async function deleteVoiceDesign(id) {
  await query('DELETE FROM catalog_voice_designs WHERE id = $1', [id]);
}
