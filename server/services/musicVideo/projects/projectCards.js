/** Assemble Music Video index pages from project headers and reuse unchanged card presentations. */
import { compareMusicVideoProjectsBy, summarizeMusicVideoProject } from '../../../lib/musicVideo/musicVideoSummary.js';
import { musicVideoCompletionOverride } from '../../../lib/musicVideo/musicVideoCompletion.js';
import { createCatalogReads } from '../catalogCheckin.js';
import { invalidateProjectCards, pruneProjectCards, readProjectCardValues } from './projectCardCache.js';
import { catalogEvents } from '../../catalog/catalogEvents.js';
import { catalogCheckinUnavailable, hasPendingProjectArtwork, presentProjectForRead, readProjectCompletion } from './projectPresentation.js';
import { describeListedProjects, getProjectSummariesByIds, listProjectCardHeaders } from './projects.js';

// These events also cover identity merges and federated media writes.
for (const event of ['assets-changed', 'primitive-changed']) {
  catalogEvents.on(event, () => invalidateProjectCards());
}

const loadRecords = ids => ids.length ? getProjectSummariesByIds(ids, { withRevision: true }) : [];
const COMPLETION_BATCH_SIZE = 30;

async function readCards(headers, load = loadRecords) {
  const reads = createCatalogReads();
  const cards = await readProjectCardValues(headers, 'card', async ids => {
    const records = await load(ids);
    const described = await describeListedProjects(records.map(({ project }) => project));
    return records.map(({ revision }, index) => ({ revision, project: described[index] }));
  }, async project => {
    const presented = await presentProjectForRead(project, { reads });
    return {
      value: summarizeMusicVideoProject(presented, presented.productionReadiness),
      cacheable: !hasPendingProjectArtwork(project) && !catalogCheckinUnavailable(presented),
    };
  });
  return headers.map(({ id }) => cards.get(id)).filter(Boolean);
}

export async function listProjectCards() {
  const headers = await listProjectCardHeaders();
  pruneProjectCards(headers);
  return readCards(headers);
}

/** One project's list card, from the same cache as the list; null when it is missing or deleted. */
export async function readProjectCard(id) {
  const header = (await listProjectCardHeaders()).find(row => row.id === id);
  return header ? (await readCards([header]))[0] ?? null : null;
}

const isHeaderCompleted = (header, stale) =>
  musicVideoCompletionOverride(header) ?? (header.status === 'complete' && !stale.has(header.id));

async function staleProjectIds(headers, load) {
  const reads = createCatalogReads();
  const candidates = headers.filter(header => header.status === 'complete' && header.needsCompletionCheck
    && musicVideoCompletionOverride(header) === null);
  const stale = new Set();
  for (let offset = 0; offset < candidates.length; offset += COMPLETION_BATCH_SIZE) {
    const batch = candidates.slice(offset, offset + COMPLETION_BATCH_SIZE);
    const states = await readProjectCardValues(batch, 'completion', load, async project => {
      let unavailable = false;
      const value = await readProjectCompletion(project, { reads, onCatalogUnavailable: () => { unavailable = true; } });
      return { value, cacheable: !unavailable && !hasPendingProjectArtwork(project) };
    });
    for (const [id, completed] of states) if (!completed) stale.add(id);
  }
  return stale;
}

async function filterCompleted(headers, statusFilter, load) {
  const stale = await staleProjectIds(headers, load);
  const completed = statusFilter === 'completed';
  return headers.filter(header => isHeaderCompleted(header, stale) === completed);
}

/** Sidebar nav rows with cached completion state so the drawer matches the index status filter. */
export async function listProjectNavRows({ excludeArchived = true } = {}) {
  const headers = await listProjectCardHeaders({ completion: true, archive: excludeArchived });
  pruneProjectCards(headers);
  const visible = excludeArchived ? headers.filter(header => header.libraryArchived !== true) : headers;
  const stale = await staleProjectIds(visible, loadRecords);
  return visible.map(header => ({
    id: header.id,
    name: header.name ?? null,
    isCompleted: isHeaderCompleted(header, stale),
  }));
}

export async function listProjectCardPage({ limit, offset, q, statusFilter, sort }) {
  const completion = statusFilter === 'completed' || statusFilter === 'in-progress';
  const all = await listProjectCardHeaders({ completion, archive: Boolean(statusFilter) });
  pruneProjectCards(all);
  const needle = (q || '').trim().toLowerCase();
  const named = all.filter(project => (!statusFilter || (project.libraryArchived === true) === (statusFilter === 'archived'))
    && (!needle || String(project.name || '').toLowerCase().includes(needle)));
  named.sort(compareMusicVideoProjectsBy(sort));
  if (!completion) return { items: await readCards(named.slice(offset, offset + limit)), total: named.length, limit, offset };

  // Reuse cold classification reads for the page, retaining only a bounded
  // number of bodies even when a status filter scans the whole collection.
  const loaded = new Map();
  const headers = await filterCompleted(named, statusFilter, async ids => {
    const rows = await loadRecords(ids);
    for (const row of rows) {
      if (loaded.size < Math.max(COMPLETION_BATCH_SIZE, limit)) loaded.set(row.project.id, row);
    }
    return rows;
  });
  const loadPage = async ids => {
    const stored = ids.map(id => loaded.get(id)).filter(Boolean);
    return [...stored, ...await loadRecords(ids.filter(id => !loaded.has(id)))];
  };
  return { items: await readCards(headers.slice(offset, offset + limit), loadPage), total: headers.length, limit, offset };
}
