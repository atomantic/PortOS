import { useMemo } from 'react';
import useUrlParams from '../../hooks/useUrlParams.js';
import useSortParam from '../../hooks/useSortParam.js';
import LibraryToolbar, { LIBRARY_SELECT_CLASS } from '../ui/LibraryToolbar.jsx';
import { matchHaystack, tokenizeQuery } from '../../lib/mediaSearch.js';

const SORTS = [['updated', 'Last updated'], ['unfinished', 'Unfinished first'], ['newest', 'Newest created'], ['name', 'Name A–Z']];

export default function ProjectLibrary({ projects, children }) {
  const [params, updateParams] = useUrlParams();
  const query = params.get('q') || '';
  const statuses = useMemo(() => [...new Set(projects.map(p => p.status).filter(Boolean))].sort(), [projects]);
  const requestedStatus = params.get('status');
  const status = requestedStatus === 'unfinished' || statuses.includes(requestedStatus) ? requestedStatus : 'all';
  const [sort, setSort] = useSortParam(SORTS);
  const compact = params.get('layout') === 'list';
  const visible = useMemo(() => {
    const tokens = tokenizeQuery(query);
    return projects.filter(p => (
      (status === 'all' || (status === 'unfinished' ? p.status !== 'complete' : p.status === status)) &&
      matchHaystack([p.name, p.id, p.status, p.modelId, p.directive?.goal, p.userStory, p.styleSpec].filter(Boolean).join(' ').toLowerCase(), tokens)
    )).sort((a, b) => {
      if (sort === 'unfinished') {
        const completed = Number(a.status === 'complete') - Number(b.status === 'complete');
        if (completed) return completed;
      }
      if (sort !== 'name') {
        const aTime = (sort === 'updated' && Date.parse(a.updatedAt)) || Date.parse(a.createdAt) || 0;
        const bTime = (sort === 'updated' && Date.parse(b.updatedAt)) || Date.parse(b.createdAt) || 0;
        if (aTime !== bTime) return bTime - aTime;
      }
      return (a.name || '').localeCompare(b.name || '') || a.id.localeCompare(b.id);
    });
  }, [projects, query, status, sort]);
  const filtering = Boolean(query) || status !== 'all';

  return (
    <section aria-label="Project library" className="space-y-2 sm:space-y-3">
      <LibraryToolbar searchLabel="Search projects" placeholder="Name, brief, model, or ID…" query={query} onQueryChange={value => updateParams({ q: value }, { replace: true })} sorts={SORTS} sort={sort} onSortChange={setSort}>
        <select aria-label="Status" value={status} onChange={e => updateParams({ status: e.target.value === 'all' ? null : e.target.value })} className={LIBRARY_SELECT_CLASS}>
          <option value="all">All projects ({projects.length})</option>
          <option value="unfinished">Unfinished ({projects.filter(p => p.status !== 'complete').length})</option>
          {statuses.map(value => <option key={value} value={value}>{value} ({projects.filter(p => p.status === value).length})</option>)}
        </select>
        <select aria-label="View" value={compact ? 'list' : 'gallery'} onChange={e => updateParams({ layout: e.target.value === 'gallery' ? null : e.target.value })} className={LIBRARY_SELECT_CLASS}>
          <option value="gallery">Preview gallery</option>
          <option value="list">Compact list</option>
        </select>
      </LibraryToolbar>
      {filtering && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-port-text-muted">
          <span role="status">Showing {visible.length} of {projects.length} projects</span>
          <button onClick={() => updateParams({ q: null, status: null })} className="text-port-accent">Clear filters</button>
        </div>
      )}
      {projects.length > 0 && visible.length === 0 && <p className="py-8 text-center text-port-text-muted">No projects match your search and filters.</p>}
      <div className={compact ? 'space-y-2' : 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3'}>
        {visible.map(p => children(p, compact))}
      </div>
    </section>
  );
}
