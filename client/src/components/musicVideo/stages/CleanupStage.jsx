import { useEffect, useRef, useState } from 'react';
import CollapsibleListItem from '../../ui/CollapsibleListItem.jsx';
import { RefreshCw, Trash2 } from '../../icons';
import useMounted from '../../../hooks/useMounted.js';
import { cleanupMusicVideoRenders, getMusicVideoRenderCleanup } from '../../../services/apiMusicVideo.js';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../../../hooks/useSocketEvent';
import { formatBytes, formatCount, formatDateTime } from '../../../lib/formatters.js';
import { unusedMediaPath } from '../../../lib/unusedMediaPath.js';
import { Link } from '../../../lib/router/index.js';

const ACTION = 'inline-flex min-h-[44px] items-center gap-2 rounded border border-port-border px-3 py-2 text-sm disabled:opacity-50';
const bytes = files => files.reduce((sum, file) => sum + file.bytes, 0);

export default function CleanupStage({ board }) {
  const { project } = board;
  const [inventory, setInventory] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [mutationError, setMutationError] = useState(null);
  const error = mutationError || loadError;
  const [busy, setBusy] = useState(false);
  // Which removal is waiting on its confirm row: 'renders', 'looks' or 'previous'. Nothing is removed before the confirm.
  const [confirming, setConfirming] = useState(null);
  const generation = useRef(0);
  const identityGeneration = useRef(0);
  // Holds the project identity that owns the in-flight cleanup, so another project is never blocked by it.
  const cleaning = useRef(null);
  const refreshQueued = useRef(false);
  const mounted = useMounted();
  const refresh = useRef(null);
  refresh.current = () => {
    // A newer read would supersede the cleanup reply, so defer it until cleanup settles.
    if (cleaning.current === identityGeneration.current) { refreshQueued.current = true; return; }
    const ticket = ++generation.current;
    getMusicVideoRenderCleanup(project.id, { silent: true }).then(next => {
      if (ticket === generation.current) { setInventory(next); setLoadError(null); }
    }).catch(err => { if (ticket === generation.current) setLoadError(err.message); });
  };
  useEffect(() => {
    identityGeneration.current += 1;
    refreshQueued.current = false;
    setBusy(false);
    setConfirming(null);
    setMutationError(null);
    setInventory(null);
    setLoadError(null);
    refresh.current();
    const onChange = event => { if (event.projectId === project.id) refresh.current(); };
    const onShotSettled = event => { if (event.state !== 'rendering') onChange(event); };
    const onConnect = () => refresh.current();
    const stopRenderCleanup = subscribeSocketEvent('music-video:render-cleanup', onChange);
    const stopShotRender = subscribeSocketEvent('music-video:shot-render', onShotSettled);
    const stopReconcile = subscribeSocketReconcile(onConnect);
    return () => {
      identityGeneration.current += 1;
      generation.current += 1;
      stopRenderCleanup();
      stopShotRender();
      stopReconcile();
    };
  }, [project.id]);
  // Record edits refresh in place; identity changes are handled by the reset above.
  const version = JSON.stringify([project.renderHistoryId, project.updatedAt]);
  const seen = useRef({ id: project.id, version });
  useEffect(() => {
    const previous = seen.current;
    seen.current = { id: project.id, version };
    if (previous.id === project.id && previous.version !== version) refresh.current();
  }, [project.id, version]);

  const clean = (unusedLooks, previousFinal = false) => {
    setConfirming(null);
    const identity = identityGeneration.current;
    if (cleaning.current === identity) return;
    cleaning.current = identity;
    setBusy(true);
    setMutationError(null);
    const ticket = ++generation.current;
    cleanupMusicVideoRenders(project.id, { unusedLooks, ...(previousFinal && { previousFinal }) }, { silent: true }).then(next => {
      if (ticket === generation.current) { setInventory(next); setLoadError(null); }
    }).catch(err => { if (identity === identityGeneration.current) setMutationError(err.message); })
      .finally(() => {
        if (!mounted.current || identity !== identityGeneration.current) return;
        cleaning.current = null;
        setBusy(false);
        if (refreshQueued.current) { refreshQueued.current = false; refresh.current(); }
      });
  };
  const allFinals = inventory?.finals || [];
  const previousFinal = allFinals.find(file => file.previous);
  const finals = allFinals.filter(file => !file.previous);
  const eligible = finals.filter(file => !file.reason);
  const recoverable = finals.filter(file => file.recoverable);
  const stale = inventory?.segments.stale || [];
  const looks = inventory?.segments.unusedLooks || [];
  return (
    <section className="space-y-4" aria-label="Production cleanup">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-2xl">
          <h3 className="font-semibold">Production cleanup</h3>
          <p className="text-sm text-port-text-muted">Successful rerenders keep the previous final video and replace older finals and superseded shot segments. Source takes, stills, and cutting-room content stay in Assets.</p>
          <p className="mt-2 text-sm text-port-text-muted">Cleanup permanently removes derived render files. The current and previous finals, current shot renders, and referenced composites stay. Film-look comparisons stay until you remove unused looks below.</p>
          {recoverable.length > 0 && <p className="mt-2 text-sm text-port-text-muted">Cleanup can restore retained upscales ({formatCount(recoverable.length)}) to video history without removing their files.</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          <Link to={unusedMediaPath('music-video', project.id)} className={ACTION}>Unused stills and clips</Link>
          <button type="button" className={ACTION} disabled={busy} onClick={() => refresh.current()}><RefreshCw size={16} />Refresh</button>
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
      {!inventory && !error && <p role="status">Inspecting render files…</p>}
      {inventory && <>
        {inventory.segments.error && <p role="alert" className="text-sm text-port-warning">Shot cleanup unavailable: {inventory.segments.error.message}. Fix the shot plan to inspect its cache safely.</p>}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <InventoryCard title="Superseded finals" files={eligible} noun="renders" />
          <InventoryCard title="Stale segments and previews" files={stale} />
          <InventoryCard title="Unused film-look versions" files={looks} />
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={ACTION} disabled={busy || !(eligible.length + stale.length + recoverable.length)} onClick={() => setConfirming('renders')}><Trash2 size={16} />{recoverable.length ? 'Recover upscales and remove superseded renders' : 'Remove superseded renders'}</button>
          <button type="button" className={ACTION} disabled={busy || !looks.length} onClick={() => setConfirming('looks')}><Trash2 size={16} />Remove superseded renders and unused looks</button>
        </div>
        {confirming === 'renders' && <ConfirmRow count={eligible.length + stale.length} recovering={recoverable.length > 0} onCancel={() => setConfirming(null)} onConfirm={() => clean(false)} />}
        {confirming === 'looks' && <ConfirmRow count={eligible.length + stale.length + looks.length} onCancel={() => setConfirming(null)} onConfirm={() => clean(true)} />}
        {busy && <p role="status" className="text-sm">Cleaning render files…</p>}
        <CleanupFinalList key={project.id} files={finals} />
        {previousFinal && <section aria-label="Previous final" className="space-y-2">
          <h4 className="text-sm text-port-text-muted">Previous final</h4>
          <article className="break-words rounded border border-port-border p-3 text-sm">
            <p>{previousFinal.createdAt ? formatDateTime(previousFinal.createdAt) : 'Previous final'} · {formatBytes(previousFinal.bytes)}</p>
            <p className="text-port-text-muted">Kept so you can switch back to it from the final render panel. Removing it is permanent.</p>
          </article>
          <button type="button" className={ACTION} disabled={busy} onClick={() => setConfirming('previous')}><Trash2 size={16} />Remove previous final</button>
          {confirming === 'previous' && <ConfirmRow count={1} onCancel={() => setConfirming(null)} onConfirm={() => clean(false, true)} />}
        </section>}
      </>}
    </section>
  );
}

function ConfirmRow({ count, recovering = false, onCancel, onConfirm }) {
  const label = count > 0 ? `Remove ${formatCount(count)} ${count === 1 ? 'file' : 'files'}` : recovering ? 'Recover upscales' : 'Remove 0 files';
  return <div role="group" aria-label="Confirm removal" className="flex flex-wrap items-center gap-2 text-sm">
    <span className="text-port-text-muted">This permanently removes derived render files.</span>
    <button type="button" className={ACTION} onClick={onCancel}>Cancel</button>
    <button type="button" className={`${ACTION} border-port-error text-port-error`} onClick={onConfirm}>{label}</button>
  </div>;
}

function InventoryCard({ title, files, noun = 'files' }) {
  const missingVideos = files.filter(file => file.videoStatus === 'missing').length;
  return <div className="min-w-0 rounded border border-port-border p-3">
    <h4 className="text-sm text-port-text-muted">{title}</h4>
    <p className="mt-1 font-semibold">{formatCount(files.length)} {noun} · {formatBytes(bytes(files))}{missingVideos > 0 && ' on this PortOS server'}</p>
    {missingVideos > 0 && <p className="mt-1 text-sm text-port-text-muted">{formatCount(missingVideos)} video {missingVideos === 1 ? 'file is' : 'files are'} not on this PortOS server</p>}
  </div>;
}

function CleanupFinalList({ files }) {
  const [rows, setRows] = useState(() => files.map(file => ({ file, removing: false })));
  useEffect(() => {
    setRows(previous => {
      const latest = new Map(files.map(file => [file.id, file]));
      const known = new Set(previous.map(row => row.file.id));
      return [...previous.map(row => latest.has(row.file.id)
        ? { file: latest.get(row.file.id), removing: false } : { ...row, removing: true }),
      ...files.filter(file => !known.has(file.id)).map(file => ({ file, removing: false }))];
    });
  }, [files]);
  return <div role="list" aria-label="Older final renders" tabIndex={-1}>
    {rows.map(({ file, removing }) => <CollapsibleListItem key={file.id} removing={removing}
      onExited={() => setRows(previous => previous.filter(row => row.file.id !== file.id || !row.removing))}>
      <article role="listitem" className="break-words rounded border border-port-border p-3 text-sm">
        <p>{file.createdAt ? formatDateTime(file.createdAt) : 'Older final'} · {formatBytes(file.bytes)}{file.videoStatus === 'missing' && ' on this PortOS server'}</p>
        {file.videoStatus === 'missing' && <p className="text-port-text-muted">Video file not on this PortOS server</p>}
        {file.videoStatus === 'invalid' && <p className="text-port-text-muted">Video location unavailable</p>}
        <p className="text-port-text-muted">{file.reason ? `Kept: ${file.reason}` : file.pending ? 'Cleanup incomplete — retry to remove remaining files' : 'Superseded — safe to remove'}</p>
      </article>
    </CollapsibleListItem>)}
  </div>;
}
