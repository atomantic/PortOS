/**
 * Durable Code Animation job records. PostgreSQL indexes the gallery metadata;
 * the generated HTML stays in its managed data directory as a file asset.
 *
 * Storage: `db-primary` — machine-local, never federated. `code_animation_jobs` holds the
 * job record; `data/code-animations/<id>.html` and its regenerable `<id>.jpg` poster are
 * managed files. The DB dump covers records and filesystem backup covers the HTML.
 */

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { query } from '../../lib/db.js';
import { PATHS } from '../../lib/paths.js';
import { atomicWrite } from '../../lib/fileCore.js';
import { ServerError } from '../../lib/errorHandler.js';
import { toPgJson } from '../../lib/pgJson.js';

const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ANIMATIONS_DIR = join(PATHS.data, 'code-animations');

export function isCodeAnimationJobId(id) {
  return typeof id === 'string' && JOB_ID_RE.test(id);
}

function htmlPath(id) {
  if (!isCodeAnimationJobId(id)) {
    throw new ServerError('Code Animation job not found', { status: 404, code: 'NOT_FOUND' });
  }
  return join(ANIMATIONS_DIR, `${id}.html`);
}

export async function listCodeAnimationJobRecords() {
  const { rows } = await query(
    `SELECT id, status, title, concept, provider_id AS "providerId", model,
            created_at AS "createdAt"
       FROM code_animation_jobs
      ORDER BY created_at DESC, id DESC`,
  );
  return rows;
}

/** Newest-first `{ id, title }` of the jobs that drew on one Mood Board (the board's "Used by" row). */
export async function listCodeAnimationJobsByMoodBoard(moodBoardId, { limit = 50 } = {}) {
  const { rows } = await query(
    `SELECT id, COALESCE(NULLIF(title, ''), LEFT(concept, 120)) AS title
       FROM code_animation_jobs WHERE data->>'moodBoardId' = $1
      ORDER BY created_at DESC, id DESC LIMIT $2`,
    [moodBoardId, limit],
  );
  return rows;
}

/** `{ id, name }` of the jobs whose soundtrack is this library track. */
export async function listCodeAnimationJobsByTrack(trackId) {
  const { rows } = await query(
    `SELECT id, COALESCE(NULLIF(title, ''), LEFT(concept, 120)) AS name
       FROM code_animation_jobs
      WHERE data->'soundtrack'->>'trackId' = $1 OR data->'input'->'audio'->>'trackId' = $1
      ORDER BY created_at DESC, id DESC`,
    [trackId],
  );
  return rows;
}

export async function listRunningCodeAnimationJobIds() {
  const { rows } = await query("SELECT id FROM code_animation_jobs WHERE status = 'running'");
  return rows.map(({ id }) => id);
}

/** `ids`, when given, keeps the page to those jobs (a rating filter); null pages every job. */
export async function listCodeAnimationJobPage({ limit, cursor, ids = null }) {
  const { rows } = await query(
    `SELECT id, status, COALESCE(NULLIF(title, ''), LEFT(concept, 120)) AS title,
            provider_id AS "providerId", model, created_at AS "createdAt"
       FROM code_animation_jobs
      WHERE ($1::timestamptz IS NULL OR (created_at, id) < ($1::timestamptz, $2::text))
        AND ($4::text[] IS NULL OR id = ANY($4::text[]))
      ORDER BY created_at DESC, id DESC
      LIMIT $3`,
    [cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1, ids],
  );
  return rows;
}

/** `ids`, when given, counts only those jobs, as `listCodeAnimationJobPage` pages them. */
export async function countCodeAnimationJobs({ ids = null } = {}) {
  const { rows } = await query(
    `SELECT COUNT(*)::integer AS total,
            COUNT(*) FILTER (WHERE status = 'running')::integer AS running,
            COUNT(*) FILTER (WHERE status = 'completed')::integer AS completed
       FROM code_animation_jobs
      WHERE ($1::text[] IS NULL OR id = ANY($1::text[]))`,
    [ids],
  );
  return rows[0];
}

export async function getCodeAnimationJobRecord(id) {
  if (!isCodeAnimationJobId(id)) return null;
  const { rows } = await query('SELECT data FROM code_animation_jobs WHERE id = $1', [id]);
  return rows[0]?.data ?? null;
}

export async function saveCodeAnimationJobRecord(job) {
  await query(
    `INSERT INTO code_animation_jobs
       (id, status, title, concept, provider_id, model, data, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
     ON CONFLICT (id) DO UPDATE SET
       status = EXCLUDED.status,
       title = EXCLUDED.title,
       concept = EXCLUDED.concept,
       provider_id = EXCLUDED.provider_id,
       model = EXCLUDED.model,
       data = EXCLUDED.data,
       updated_at = EXCLUDED.updated_at`,
    [job.id, job.status, job.title, job.input?.concept || '', job.providerId, job.model, toPgJson(job), job.createdAt, job.updatedAt],
  );
  return job;
}

/** Remove the job's row; the audit trigger keeps a copy of it. */
export async function deleteCodeAnimationJobRecord(id) {
  if (!isCodeAnimationJobId(id)) return false;
  const { rowCount } = await query('DELETE FROM code_animation_jobs WHERE id = $1', [id]);
  return rowCount > 0;
}

/** The job's on-disk files (HTML, poster) that exist. */
export async function codeAnimationJobFiles(id) {
  const paths = [htmlPath(id), codeAnimationPosterPath(id)];
  const found = await Promise.all(paths.map(async (path) => ((await stat(path).catch(() => null))?.isFile() ? path : null)));
  return found.filter(Boolean);
}

export async function saveCodeAnimationHtml(id, html) {
  const destination = htmlPath(id);
  await atomicWrite(destination, html);
}

export async function readCodeAnimationHtml(id) {
  try {
    return await readFile(htmlPath(id), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new ServerError('The generated animation file is missing', {
        status: 500,
        code: 'CODE_ANIMATION_OUTPUT_MISSING',
      });
    }
    throw error;
  }
}

// The gallery poster is a derived thumbnail of the completed HTML, beside it.
export function codeAnimationPosterPath(id) {
  return htmlPath(id).replace(/\.html$/, '.jpg');
}

export async function saveCodeAnimationPoster(id, jpeg) {
  await atomicWrite(codeAnimationPosterPath(id), jpeg);
}

/** Poster mtimes (ms) for the given ids; an id without a poster is absent. */
export async function codeAnimationPosterVersions(ids) {
  const entries = await Promise.all(ids.filter(isCodeAnimationJobId).map(async (id) => {
    const info = await stat(codeAnimationPosterPath(id)).catch(() => null);
    return info?.isFile() ? [id, Math.round(info.mtimeMs)] : null;
  }));
  return new Map(entries.filter(Boolean));
}
