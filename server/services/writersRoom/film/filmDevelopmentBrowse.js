// Film Development totals, scene study references and searchable pages over a work's local library.
import { decodeKeysetCursor, encodeKeysetCursor, isIsoTimestamp } from '../../../lib/http/keysetCursor.js';
import { FILM_DEVELOPMENT_ID_PATTERN } from '../../../lib/film/filmDevelopmentValidation.js';

const PAGE_SIZE = 32;
const versionBytes = (artifact) => artifact.versions.reduce((sum, v) => sum + (v.bytes ?? 0), 0);

// Recorded sizes include every immutable version. Measuring the filesystem or
// checking for missing bytes belongs to the file and page reads.
export function librarySummary(library) {
  const stats = { total: 0, versions: 0, bytes: 0, removed: 0, removedBytes: 0 };
  const studies = [];
  const shotCounts = Object.create(null);
  for (const artifact of library.devArtifacts) {
    if (artifact.deleted) {
      stats.removed++;
      stats.removedBytes += versionBytes(artifact);
      continue;
    }
    stats.total++;
    stats.versions += artifact.versions.length;
    stats.bytes += versionBytes(artifact);
    for (const id of artifact.links?.shotIds || []) shotCounts[id] = (shotCounts[id] || 0) + 1;
    // The saved study picker must still reach clips outside the visible page.
    const { id, title, links, version, updatedAt } = artifact;
    const notes = (artifact.notes || []).filter(n => n.version === version && ['Study job', 'Study clip', 'Study frame'].includes(n.target));
    if (notes.some(n => n.target !== 'Study frame')) studies.push({ id, title, links, version, updatedAt, notes });
  }
  studies.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { workId: library.workId, updatedAt: library.updatedAt || null, stats, studies, shotCounts };
}

function card(artifact) {
  const { id, kind, title, status, version, mimeType, updatedAt, links, deleted } = artifact;
  return {
    id, kind, title, status, version, mimeType, updatedAt, links, deleted,
    versionCount: artifact.versions.length, totalBytes: versionBytes(artifact),
    openNotes: (artifact.notes || []).filter(n => !n.resolvedAt).length,
  };
}

export function libraryPage(library, work, { cursor, q, kind, status, shotId, removed, sort }) {
  const drafts = new Map((work.drafts || []).map(d => [d.id, d.label]));
  const search = q?.toLowerCase();
  const matches = text => text?.toLowerCase().includes(search);
  const rows = library.devArtifacts.filter(a => {
    if (!!a.deleted !== !!removed || (kind && a.kind !== kind) || (status && a.status !== status)) return false;
    if (shotId && !a.links?.shotIds?.includes(shotId)) return false;
    return !search || matches(a.title) || matches(drafts.get(a.links?.draftId)) || a.links?.shotIds?.some(matches)
      || a.notes?.some(n => matches(n.text) || matches(n.target));
  }).map(card);

  // The last card may have moved or been removed between requests.
  const largest = sort === 'largest';
  const compare = (a, b) => (largest && b.totalBytes - a.totalBytes) || b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);
  rows.sort(compare);
  let start = 0;
  if (cursor) {
    const [bytes, updatedAt, id] = decodeKeysetCursor(cursor, {
      arity: 3, validators: [s => /^\d+$/.test(s) && Number.isSafeInteger(Number(s)), isIsoTimestamp, s => FILM_DEVELOPMENT_ID_PATTERN.test(s)],
    });
    const after = { totalBytes: Number(bytes), updatedAt, id };
    start = rows.findIndex(row => compare(row, after) > 0);
    if (start < 0) start = rows.length;
  }
  const items = rows.slice(start, start + PAGE_SIZE);
  const last = items.at(-1);
  const nextCursor = start + items.length < rows.length
    ? encodeKeysetCursor([String(last.totalBytes), last.updatedAt, last.id]) : null;
  return { items, total: rows.length, nextCursor };
}
