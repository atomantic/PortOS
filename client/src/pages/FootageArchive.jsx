import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from '../lib/router/index.js';
import { Film, Play } from '../components/icons';
import { formatCount } from '../lib/formatters.js';
import { useSocketEvent } from '../hooks/useSocketEvent.js';
import { copyFootageToGallery, getFootageSync, replaceFootageArchive, searchFootageArchive, startFootageSync, stopFootageSync } from '../services/apiMedia.js';
import JobProgress from '../components/ui/JobProgress.jsx';

const FIELD = 'min-w-0 rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm';
const BUTTON = 'rounded-lg border border-port-border px-3 py-2 text-sm hover:border-port-accent disabled:opacity-50';
const PAGE_SIZE = 24;
const MAX_MANIFEST_BYTES = 24 * 1024 * 1024;

function ArchiveShot({ shot, selected, onSelect, onDownload, busy }) {
  const [galleryId, setGalleryId] = useState(null);
  const [copying, setCopying] = useState(false);

  async function copy() {
    setCopying(true);
    try {
      const result = await copyFootageToGallery(shot.id);
      setGalleryId(result.id);
    } catch {
      // Shared API notifications own errors for this action.
    } finally {
      setCopying(false);
    }
  }

  return (
    <article className="min-w-0 overflow-hidden rounded-xl border border-port-border bg-port-card">
      <div className="relative grid aspect-video place-items-center overflow-hidden bg-black text-white">
        {selected && shot.localVideoUrl ? <video aria-label="Footage archive shot video" className="h-full w-full" src={shot.localVideoUrl} controls playsInline preload="metadata" />
          : <>
            {shot.posterUrl ? <img className="absolute inset-0 h-full w-full object-contain" src={shot.posterUrl} alt="" loading="lazy" />
              : <Film size={36} aria-hidden="true" />}
            {shot.localVideoUrl && <button type="button" className="absolute inset-0 grid min-h-[44px] min-w-[44px] place-items-center" onClick={onSelect} aria-label="Preview locally">
              <span className="rounded-full bg-black/70 p-3"><Play size={24} aria-hidden="true" /></span>
            </button>}
          </>}
      </div>
      <div className="space-y-2 p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-port-muted">
        <span>{shot.collection}</span>
        {shot.year && <span>{shot.year}</span>}
        <span>{shot.durationSeconds}s</span>
        <span>{shot.localVideoUrl ? 'Stored here' : 'Metadata only'}</span>
      </div>
      <h3 className="break-words text-base font-semibold">{shot.title}</h3>
      {shot.description && shot.description !== shot.title && <p className="break-words text-sm text-port-muted">{shot.description}</p>}
      {shot.visualNotes && <p className="break-words text-sm">Visual notes: {shot.visualNotes}</p>}
      {!!shot.tags.length && <ul className="flex flex-wrap gap-2 text-xs text-port-muted" aria-label="Tags">
        {shot.tags.map((tag, i) => <li key={`${i}-${tag}`} className="rounded bg-port-bg px-2 py-1">{tag}</li>)}
      </ul>}
      <p className="break-words text-xs text-port-muted">
        {shot.rights === 'public-domain' ? 'Listed as public domain' : 'Rights need review'}
        {shot.credit ? ` · ${shot.credit}` : ''}
      </p>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        {selected && <button type="button" className={BUTTON} onClick={onSelect}>Close preview</button>}
        {!shot.localVideoUrl && <button type="button" className={BUTTON} disabled={busy} onClick={onDownload}>Save to archive</button>}
        {shot.localVideoUrl && (galleryId
          ? <Link className="text-port-accent" to={`/media/history?preview=${encodeURIComponent(`video:${galleryId}`)}`}>Open gallery copy</Link>
          : <button type="button" className={BUTTON} disabled={copying} onClick={copy}>{copying ? 'Copying…' : 'Copy to gallery'}</button>)}
        <a className="text-port-accent" href={shot.sourceUrl} target="_blank" rel="noreferrer">Source record</a>
        {shot.archiveUrl && shot.sourceUrl !== shot.archiveUrl && <a className="text-port-accent" href={shot.archiveUrl} target="_blank" rel="noreferrer">View on Public Footage</a>}
        {shot.localVideoUrl && <a className="text-port-accent" href={shot.localVideoUrl} download={`${shot.id}.mp4`}>Export MP4</a>}
      </div>
      </div>
    </article>
  );
}

const SYNC_STAGES = { catalog: 'Fetching the film index…', discover: 'Finding clips…', posters: 'Saving preview images…' };

export default function FootageArchive() {
  const [params, setParams] = useSearchParams();
  const query = params.get('q') ?? '';
  const collection = params.get('collection') ?? '';
  const local = params.get('local') === '1';
  const rights = params.get('rights') ?? '';
  const minDuration = params.get('minDuration') ?? '';
  const offset = Math.max(0, Number.parseInt(params.get('offset'), 10) || 0);
  const [draft, setDraft] = useState(query);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [selection, setSelection] = useState(null);
  const [update, setUpdate] = useState(0);
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState('');
  const [sync, setSync] = useState(null);
  const [actionPending, setActionPending] = useState(false);
  const [syncError, setSyncError] = useState('');
  const [showMirror, setShowMirror] = useState(false);
  const syncRef = useRef(null);
  const eventRevision = useRef(0);
  const busy = actionPending || sync?.status === 'running';

  function applySync(next) {
    const before = syncRef.current;
    syncRef.current = next;
    setSync(next);
    if (next && (before?.status !== next.status || before?.phase !== next.phase)) setUpdate(value => value + 1);
  }

  useSocketEvent('footageArchive:sync', next => {
    eventRevision.current++;
    applySync(next);
  }, { reconcile: () => {
    const revision = eventRevision.current;
    getFootageSync({ silent: true }).then(result => {
      if (revision === eventRevision.current) applySync(result.sync);
    }).catch(() => {});
  } });

  useEffect(() => {
    const controller = new AbortController();
    const revision = eventRevision.current;
    getFootageSync({ signal: controller.signal, silent: true }).then(result => {
      if (!controller.signal.aborted && revision === eventRevision.current) {
        syncRef.current = result.sync;
        setSync(result.sync);
      }
    }).catch(() => {});
    return () => controller.abort();
  }, []);

  async function runSync(kind, id) {
    setActionPending(true);
    setSyncError('');
    const revision = eventRevision.current;
    try {
      const result = await startFootageSync(kind, id, { silent: true });
      if (eventRevision.current === revision) applySync(result.sync);
    } catch (err) {
      setSyncError(err.message);
    } finally {
      setActionPending(false);
    }
  }

  async function stopSync() {
    try {
      await stopFootageSync({ silent: true });
    } catch (err) {
      setSyncError(err.message);
    }
  }

  useEffect(() => setDraft(query), [query]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    const options = {
      q: query, offset, limit: PAGE_SIZE,
      ...(collection ? { collection } : {}),
      ...(local ? { local: '1' } : {}),
      ...(rights ? { rights } : {}),
      ...(minDuration ? { minDuration } : {}),
    };
    searchFootageArchive(options, { signal: controller.signal, silent: true }).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [query, offset, collection, local, rights, minDuration, update]);

  function filter(values) {
    const next = new URLSearchParams(params);
    next.delete('offset');
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setSelection(null);
    setParams(next);
  }

  async function importManifest(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const file = new FormData(form).get('manifest');
    setImporting(true);
    setImportStatus('');
    try {
      if (!file?.size || file.size > MAX_MANIFEST_BYTES) throw new Error('Choose a non-empty JSON manifest up to 24 MB.');
      const result = await replaceFootageArchive(JSON.parse(await file.text()), { silent: true });
      setImportStatus(`Imported ${result.count} catalog entries. No footage was downloaded.`);
      form.reset();
      setParams({});
      setUpdate(value => value + 1);
    } catch (err) {
      setImportStatus(`Catalog not replaced: ${err.message}`);
    } finally {
      setImporting(false);
    }
  }

  const syncCount = `${sync?.done} / ${sync?.total || '…'}`;
  const syncSkips = [
    sync?.rights > 0 && ` ${sync.rights} skipped because the source did not confirm public-domain rights.`,
    sync?.missing > 0 && ` ${sync.missing} unavailable at the source.`,
  ].filter(Boolean).join('');
  return (
    <section className="mx-auto max-w-6xl space-y-4 py-4" aria-labelledby="footage-heading">
      <div>
        <h2 id="footage-heading" className="text-xl font-semibold">Footage Archive</h2>
        <p className="text-sm text-port-muted">Search the local Public Footage catalog. Browsing never requests media from the source.</p>
      </div>
      <div className="space-y-2 rounded-xl border border-port-border bg-port-card p-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={BUTTON} disabled={busy || importing} onClick={() => runSync('catalog')}>Sync from Public Footage</button>
          {(data?.reportedCount > data?.indexedCount) && <button type="button" className={BUTTON} disabled={busy || importing} onClick={() => runSync('discover')}>Discover more clips</button>}
          {!!data && !data.starter && <button type="button" className={BUTTON} disabled={busy || importing} onClick={() => runSync('posters')}>Cache preview images</button>}
          <button type="button" className={BUTTON} disabled={busy || importing || !data || data.starter} aria-expanded={showMirror} onClick={() => setShowMirror(!showMirror)}>Download catalog videos</button>
          {sync?.status === 'running' && <button type="button" className={BUTTON} onClick={stopSync}>Stop sync</button>}
        </div>
        {data?.starter && <p>Showing one starter clip. Sync to load the source’s published film index and preview images.</p>}
        {data?.reportedCount > 0 && <p>
          The source reports {formatCount(data.reportedCount)} clips. {formatCount(data.indexedCount ?? 0)} found through the source’s index and browse feed.
          {data.indexedCount < data.reportedCount && ' The browse feed returns random batches. Discover more clips continues from what you have without promising full coverage.'}
        </p>}
        {showMirror && <div className="space-y-2">
          <p>Save videos for the {formatCount(data?.catalogCount ?? 0)} indexed clips on this instance. Rights are checked at the source. Existing files are skipped, and you can stop and resume later. This can use substantial disk space.</p>
          <button type="button" className={BUTTON} disabled={busy || importing} onClick={() => { setShowMirror(false); runSync('videos'); }}>Start video download</button>
        </div>}
        {sync?.status === 'running' && <p>
          <JobProgress icon={null} label={SYNC_STAGES[sync.phase] ?? 'Saving videos…'} detail={sync.phase === 'catalog' ? '' : `${syncCount} ${sync.phase === 'discover' ? 'found' : 'checked'}`} />
          {syncSkips}
        </p>}
        {sync && sync.status !== 'running' && <p role="status">
          {sync.status === 'complete' && (sync.phase === 'discover' ? `Discovery pass finished: ${syncCount} found (${sync.saved} new).` : `Sync finished. ${sync.saved} new ${sync.phase === 'posters' ? 'preview' : 'video'}${sync.saved === 1 ? '' : 's'} stored.`)}
          {sync.status === 'stopped' && 'Sync stopped. Completed files were kept.'}
          {sync.status === 'failed' && sync.error}
          {syncSkips}
        </p>}
        {syncError && <p role="alert" className="text-port-error">{syncError}</p>}
      </div>
      <details className="rounded-lg border border-port-border px-3 py-2 text-sm">
        <summary className="cursor-pointer">Import catalog file / export JSON</summary>
        <a className="my-2 inline-block text-port-accent" href="/api/media/archive/manifest" download="public-footage.json">Download catalog JSON</a>
        <p className="my-2 text-port-muted">Import a portable Public Footage JSON manifest. This replaces this instance’s metadata, not its local video files.</p>
        <form className="flex flex-wrap items-center gap-2" onSubmit={importManifest}>
          <input aria-label="Catalog JSON file" type="file" name="manifest" accept=".json,application/json" className="max-w-full" required disabled={importing || busy} />
          <button type="submit" className={BUTTON} disabled={importing || busy}>{importing ? 'Importing…' : 'Replace catalog'}</button>
        </form>
        {importStatus && <p role="status" className="mt-2">{importStatus}</p>}
      </details>
      <form className="flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); filter({ q: draft.trim() }); }}>
        <input className={`${FIELD} flex-1 basis-40`} type="search" aria-label="Search footage" placeholder="e.g. factory wide shot" value={draft} onChange={event => setDraft(event.target.value)} maxLength={240} />
        <button type="submit" className={BUTTON}>Search</button>
      </form>
      <div className="flex flex-wrap items-center gap-2">
        <select className={FIELD} aria-label="Collection" value={collection} onChange={event => filter({ collection: event.target.value })}>
          <option value="">All collections</option>
          {data?.collections.map(name => <option key={name}>{name}</option>)}
        </select>
        <select className={FIELD} aria-label="Rights" value={rights} onChange={event => filter({ rights: event.target.value })}>
          <option value="">All rights statuses</option>
          <option value="public-domain">Listed as public domain</option>
          <option value="review-needed">Needs rights review</option>
        </select>
        <select className={FIELD} aria-label="Minimum duration" value={minDuration} onChange={event => filter({ minDuration: event.target.value })}>
          <option value="">Any duration</option>
          <option value="3">At least 3 seconds</option>
          <option value="5">At least 5 seconds</option>
          <option value="10">At least 10 seconds</option>
          <option value="20">At least 20 seconds</option>
        </select>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={local} onChange={event => filter({ local: event.target.checked ? '1' : '' })} /> Stored on this instance</label>
      </div>
      {error && <p role="alert" className="text-sm text-port-error">{error} <button type="button" className={BUTTON} onClick={() => setUpdate(value => value + 1)}>Retry</button></p>}
      {loading && <p role="status" className="text-sm text-port-muted">Searching local footage…</p>}
      {!loading && !error && data && <>
        <p role="status" className="text-sm text-port-muted">{data.total} of {data.catalogCount} clips{data.localCount != null ? ` · ${data.localCount} stored here` : ''}</p>
        {!data.items.length && <p className="text-sm">No clips match these filters.</p>}
        <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {data.items.map(shot => <ArchiveShot key={shot.id} shot={shot} selected={selection === shot.id}
            busy={busy || importing} onDownload={() => runSync('video', shot.id)}
            onSelect={() => setSelection(selection === shot.id ? null : shot.id)} />)}
        </div>
        {data.total > PAGE_SIZE && <div className="flex gap-2">
          <button type="button" className={BUTTON} disabled={!offset} onClick={() => filter({ offset: Math.max(0, offset - PAGE_SIZE) })}>Previous</button>
          <button type="button" className={BUTTON} disabled={offset + PAGE_SIZE >= data.total} onClick={() => filter({ offset: offset + PAGE_SIZE })}>Next</button>
        </div>}
      </>}
    </section>
  );
}
