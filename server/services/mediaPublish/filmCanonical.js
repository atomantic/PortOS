// A Film work has one active release record. Legacy rows remain addressable;
// the first explicit selection establishes a stable owner without deleting history.
import { query } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { coversWholeFilm } from '../../lib/film/filmCutStatus.js';

export const isFilmRelease = source => source?.kind === 'film' && Boolean(source.workId);
export const filmReleaseError = message => new ServerError(message, { status: 409, code: 'FILM_RELEASE_NOT_CURRENT' });

export function filmCanonicalOwner(rows, latestId = null) {
  const full = rows.filter(row => coversWholeFilm(row.source));
  const marked = full.filter(row => row.filmCanonical === true);
  if (marked.length === 1) return { id: marked[0].id, conflict: false };
  if (marked.length > 1 || full.length > 1) {
    const prepared = full.filter(row => row.unprepared !== true);
    if (!marked.length && prepared.length === 1) return { id: prepared[0].id, conflict: false };
    if (!marked.length && !prepared.length) return { id: full.find(row => row.id === latestId)?.id ?? full.slice().sort((a,b) => a.id.localeCompare(b.id))[0].id, conflict: false };
    const suggested = full.find(row => row.id === latestId) ?? full.slice().sort((a,b) => a.id.localeCompare(b.id))[0];
    return { id: suggested.id, conflict: true };
  }
  return { id: full[0]?.id ?? latestId, conflict: false };
}

export async function filmReleaseRows(workId, client = { query }) {
  const { rows } = await client.query(`SELECT id, data->>'name' AS name,
    data->'source' AS source, data->'unprepared' AS unprepared, data->'filmCanonical' AS "filmCanonical",
    data->>'renderHistoryId' AS "renderHistoryId", data->>'archivedAt' AS "archivedAt",
    data#>'{publishKit,posts}' AS posts
    FROM media_releases WHERE data#>>'{source,workId}' = $1`, [workId]);
  return rows;
}

export async function resolveFilmOwner(project, version, client) {
  if (!isFilmRelease(project.source)) return null;
  const rows = await filmReleaseRows(project.source.workId, client);
  const owner = filmCanonicalOwner(rows, version?.latestReleaseId);
  return {
    ...version,
    canonicalId: owner.id, conflict: owner.conflict,
    historical: rows.filter(row => row.id !== owner.id).map(({ id, name, source, posts }) => ({ id, name, source, posts })),
    canPublish: !owner.conflict && owner.id === project.id && version?.state === 'current' && coversWholeFilm(project.source),
  };
}

export function assertCurrentFilmRelease(project) {
  if (!isFilmRelease(project?.source)) return;
  if (!project.filmVersion?.canPublish) throw filmReleaseError(
    project.filmVersion?.conflict ? 'Choose the single active Film release before publishing.'
      : project.filmVersion?.canonicalId !== project.id ? 'This is a historical release. Open the active Film release.'
        : 'Render the current Film version and update this release before building or publishing.',
  );
}

// Hold a short reservation across an HTTP operation without holding the
// release writer through nested save calls. Adoption and reservation use the
// same per-release lock so a stale browser cannot race onto a newer render.
const activeRequests = new Map();
export const hasActiveFilmReleaseRequest = id => activeRequests.has(id);

// Call under the release writer after validating the operation's own authority.
// The reservation survives awaits without holding the writer over a different
// subsystem's queue. It blocks adoption/retirement until the operation settles.
export function holdFilmReleaseRequest(id) {
  activeRequests.set(id, (activeRequests.get(id) ?? 0) + 1);
  return () => {
    const remaining = activeRequests.get(id) - 1;
    if (remaining > 0) activeRequests.set(id, remaining);
    else activeRequests.delete(id);
  };
}

export async function reserveFilmReleaseRequest(id, expectedRenderHistoryId) {
  if (!id?.startsWith('mp-')) return () => {};
  const [{ withReleaseWrite }, { readRelease }] = await Promise.all([import('./releaseWrite.js'), import('./releases.js')]);
  return withReleaseWrite(id, async () => {
    const project = await readRelease(id);
    if (!isFilmRelease(project.source)) return () => {};
    assertCurrentFilmRelease(project);
    if (project.renderHistoryId !== expectedRenderHistoryId) throw filmReleaseError('The Film release version changed. Reload and review the current render.');
    return holdFilmReleaseRequest(id);
  });
}
