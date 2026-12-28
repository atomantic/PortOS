// Browse a Film's active or removed files, searching the full library before paging.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getFilmDevelopment } from '../../../services/apiFilmDevelopment.js';
import useCancelableDebounce from '../../../hooks/useCancelableDebounce.js';
import { usePagedCollection } from '../../../hooks/usePagedCollection.js';
import { formatBytes, formatCount, plural } from '../../../lib/formatters.js';
import InfiniteScrollFooter from '../../ui/InfiniteScrollFooter.jsx';
import DevArtifactsPanel, { DevArtifactImport } from '../../musicVideo/DevArtifactsPanel.jsx';

const field = 'min-w-0 max-w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0';
const toggle = field + ' aria-pressed:bg-port-accent/20 aria-pressed:text-port-accent disabled:opacity-40 break-all';

function useArtifactPages(workId, updatedAt, query) {
  // Recheck the loaded window on an edit. A change of title, size or links can
  // move any card into or out of a filter. Keep the old rows until it succeeds.
  const windowSize = useRef(0);
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const read = after => getFilmDevelopment(workId, { query: { ...query, view: 'page', cursor: after }, signal, silent: true });
    const page = await read(cursor);
    if (!cursor) {
      while (page.nextCursor && page.items.length < windowSize.current) {
        const more = await read(page.nextCursor);
        page.items.push(...more.items);
        page.nextCursor = more.nextCursor;
      }
    }
    return page;
  }, [workId, query]);
  const page = usePagedCollection(fetchPage, { replaceOnRefresh: true });
  const { replaceFirst } = page;
  const revision = useRef(updatedAt);
  useEffect(() => { windowSize.current = 0; }, [fetchPage]);
  useEffect(() => { windowSize.current = page.items.length; }, [page.items]);
  useEffect(() => {
    if (revision.current !== updatedAt) {
      revision.current = updatedAt;
      void replaceFirst();
    }
  }, [updatedAt, replaceFirst]);
  return page;
}

export default function FilmArtifactBrowser({ workId, development, adapter, currentShot, onOpen, onUpload, onStudy, importLinks, renderLinks }) {
  const { library, busy } = development;
  const { stats, shotCounts } = library;
  const [scope, setScope] = useState('all');
  const [text, setText] = useState('');
  const [q, setQuery] = useState('');
  const [debounce, cancel] = useCancelableDebounce();
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [sort, setSort] = useState('recent');
  const removed = scope === 'removed';
  const shotId = scope === 'shot' ? currentShot : null;
  const query = useMemo(() => ({ q, kind, status, sort, shotId, removed: removed ? '1' : '' }), [q, kind, status, sort, shotId, removed]);
  const page = useArtifactPages(workId, library.updatedAt, query);
  const filtering = !!(text || kind || status);
  const clear = () => { cancel(); setText(''); setQuery(''); setKind(''); setStatus(''); };
  const shotLabel = currentShot ? 'Shot ' + currentShot + ' · ' + formatCount(shotCounts[currentShot] ?? 0) : 'This shot';
  const toolbar = (
    <div className="space-y-1.5 text-xs">
      <p className="text-port-text-muted" title="Recorded size of all saved versions, including files missing on this machine">
        {removed ? formatBytes(stats.removedBytes) + ' in Removed · Files stay on disk' :
          plural(stats.versions, 'version') + ' · ' + formatBytes(stats.bytes) + ' across all active files'}
      </p>
      <div role="group" aria-label="Show files" className="flex flex-wrap gap-1.5">
        <button type="button" className={toggle} aria-pressed={!removed && !shotId} onClick={() => setScope('all')}>All · {formatCount(stats.total)}</button>
        <button type="button" className={toggle} aria-pressed={!!shotId} disabled={!currentShot} onClick={() => setScope('shot')}
          title={currentShot ? shotLabel : 'Select a named shot to filter its materials'} aria-label={shotLabel}>
          {currentShot ? 'Shot · ' + formatCount(shotCounts[currentShot] ?? 0) : 'This shot'}
        </button>
        <button type="button" className={toggle} aria-pressed={removed} onClick={() => setScope('removed')}>Removed · {formatCount(stats.removed)}</button>
      </div>
      <input className={field + ' w-full'} type="search" aria-label="Search artifacts" maxLength={200}
        placeholder="Search titles, drafts, shots and notes" value={text} onChange={e => {
          const value = e.target.value;
          setText(value);
          debounce(() => setQuery(value.trim()), 200);
        }} />
      <div className="flex flex-wrap items-start gap-2">
        <details className="min-w-0">
          <summary className="cursor-pointer py-1 text-port-accent pointer-coarse:min-h-11">Filter &amp; sort{(kind || status || sort !== 'recent') && ' •'}</summary>
          <div className="flex flex-wrap gap-1.5">
            <select className={field} aria-label="Filter by kind" value={kind} onChange={e => setKind(e.target.value)}>
              <option value="">All kinds</option>
              {Object.entries(adapter.kindLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
            <select className={field} aria-label="Filter by review" value={status} onChange={e => setStatus(e.target.value)}>
              <option value="">All reviews</option><option value="pending">Pending review</option>
              <option value="approved">Approved</option><option value="changes-requested">Changes requested</option>
            </select>
            <select className={field} aria-label="Sort artifacts" value={sort} onChange={e => setSort(e.target.value)}>
              <option value="recent">Recent first</option><option value="largest">Largest first</option>
            </select>
          </div>
        </details>
        {filtering && <button type="button" onClick={clear} className="text-port-accent py-1 pointer-coarse:min-h-11">Clear filters</button>}
        {!removed && <details className="min-w-0">
          <summary className="cursor-pointer py-1 text-port-accent pointer-coarse:min-h-11">Import</summary>
          <div className="space-y-2 rounded border border-port-border p-2">
            <p className="text-port-text-muted">For a whole folder, import a ZIP up to 512 MiB. Download a version to inspect its files.</p>
            {importLinks}
            <DevArtifactImport owner={adapter} idPrefix={adapter.idPrefix + '-' + workId} onUpload={onUpload} busy={busy} />
          </div>
        </details>}
        {!removed && onStudy && <button type="button" className="text-port-accent py-1 pointer-coarse:min-h-11" onClick={onStudy}>Scene Study</button>}
      </div>
    </div>
  );
  const empty = filtering ? 'No matching artifacts' : shotId ? 'No files linked to shot ' + shotId : 'Maps, plans, references, comparisons and viewers';
  return (
    <>
      <DevArtifactsPanel project={{ id: workId }} adapter={adapter} busy={busy} onOpen={onOpen} compact
        title="Development" artifacts={removed ? [] : page.items} total={page.total}
        emptyText={!page.loaded ? '' : removed ? plural(page.total, 'removed file') : empty}
        toolbar={toolbar}
        renderCardExtra={artifact => <>
          <p className="text-xs text-port-text-muted">{formatBytes(artifact.totalBytes)} · {plural(artifact.versionCount, 'version')}</p>
          {renderLinks(artifact)}
        </>}
        gridClassName="grid grid-cols-[repeat(auto-fill,minmax(min(100%,16rem),1fr))] gap-2"
      />
      {removed && <ul className="divide-y divide-port-border">
        {page.items.map(item => <li key={item.id} className="flex flex-wrap items-center gap-2 p-2 text-xs">
          <div className="min-w-0 flex-1 break-words">{item.title}
            <p className="text-port-text-muted">{formatBytes(item.totalBytes)} · {plural(item.versionCount, 'version')}</p>
          </div>
          <button type="button" className="port-btn port-btn-secondary" aria-label={'Restore ' + item.title} disabled={busy}
            onClick={() => development.recover(item.id)}>Restore</button>
        </li>)}
      </ul>}
      <InfiniteScrollFooter hasMore={page.hasMore} loading={page.loading} error={page.error} onLoadMore={page.loadMore} label="Load more artifacts" />
    </>
  );
}
