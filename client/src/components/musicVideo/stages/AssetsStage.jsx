import TakeMediaImage from '../TakeMediaImage.jsx';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from '../../../lib/router/index.js';
import { Activity, Ban, Bookmark, Check, Film, FolderInput, Image as ImageIcon, Library, Pencil, Search, Star, Trash2, Undo2 } from '../../icons';
import AccessibleVideo from '../../AccessibleVideo.jsx';
import { findCapturedMakingOfItem } from '../MakingOfCaptureContext.js';
import { useSocketResource } from '../../../hooks/useSocketResource.js';
import ListLoadError from '../../ui/ListLoadError.jsx';
import TabPills, { TabPanel } from '../../ui/TabPills.jsx';
import InfiniteScrollFooter from '../../ui/InfiniteScrollFooter.jsx';
import TakeReasonChips from '../../media/TakeReasonChips.jsx';
import toast from '../../ui/Toast.jsx';
import { DeleteConfirm, applyPoolDelete, filterPool, poolInUseFor, poolInUseRefusal, poolKey, settlePoolDelete, usedLabel } from '../scene/SceneTakePicker.jsx';
import { shotNumbers as numberShots } from '../shot/ShotStepper.jsx';
import { addMusicVideoLibraryMedia, deleteMusicVideoPoolAssets, getMusicVideoMediaPool, importMusicVideoPool, listMusicVideoProjectPicker, markMusicVideoPoolAssets, searchMusicVideoLibrary, searchMusicVideoMediaPool, selectMusicVideoSceneTake } from '../../../services/apiMusicVideo.js';
import { takeImageUrl, takeThumbUrl, takeClipUrl } from '../../../lib/musicVideoTakes.js';
import { formatCount } from '../../../lib/formatters.js';
import { unusedMediaPath } from '../../../lib/unusedMediaPath.js';
import useMounted from '../../../hooks/useMounted.js';
import { ownWrite } from '../../../services/socketWriteOrigin.js';

const PROJECT_CHANGED = 'music-video:project:changed';
const POOL_CHANGED = 'music-video:media-pool:changed';
const POOL_EVENTS = [PROJECT_CHANGED, POOL_CHANGED, 'image-gen:completed', 'video-gen:completed'];
const RECONCILE_PENDING = { reconcilePending: true };
const PAGE = 60;
const KINDS = { stills: 'image', clips: 'video' };
const NOUN = { image: 'still', video: 'clip' };
// Unsorted is the sorting queue: not on a shot and not marked yet.
const FILTERS = [
  { id: 'all', label: 'All' }, { id: 'used', label: 'In use' }, { id: 'ingredient', label: '★ Ingredients' },
  { id: 'unsorted', label: 'Unsorted' }, { id: 'bad', label: '✕ Bad' },
];
const inUse = (item) => item.inUseBy?.length > 0;
const MATCHES = {
  all: () => true,
  used: inUse,
  ingredient: (item) => item.mark === 'ingredient',
  unsorted: (item) => !item.mark && !inUse(item),
  bad: (item) => item.mark === 'bad',
};
const CHIP = 'min-h-[44px] rounded border px-2 text-xs pointer-fine:sm:min-h-[28px]';
const ACTION = 'inline-flex min-h-[44px] items-center gap-1 rounded border border-port-border px-3 text-xs disabled:opacity-50 pointer-fine:sm:min-h-[32px]';

/**
 * Assets: every still and clip made for this video on one page, in shot order
 * with the floor (takes a cut shot or a re-plan left behind) last. Search the
 * prompts or a shot number, sort them ★ ingredient or ✕ bad, delete bad ones
 * from the media library (the server refuses anything a shot uses), and jump
 * to the shot a file was made for. "Add media from another video" files an
 * earlier draft's stills and clips in too (they land on the floor). The open tab and file are in the URL
 * (`?kind=clips&asset=<id>`).
 */
export default function AssetsStage({ board }) {
  const { project, takes, onEditShot, onCaptureMakingOf } = board;
  const tabPrefix = useId();
  const projectId = project.id;
  const shotNumbers = numberShots(project.scenes);
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get('kind') === 'clips' ? 'clips' : 'stills';
  const kind = KINDS[tab];
  const pickedId = searchParams.get('asset');
  const setParams = (changes) => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    for (const [key, value] of Object.entries(changes)) { if (value) next.set(key, value); else next.delete(key); }
    return next;
  }, { replace: true });

  const { data: pool, loading, error: poolError, refetch, updateData: updatePool } = useSocketResource(
    async ({ signal }) => {
      const result = await getMusicVideoMediaPool(projectId, { silent: true, signal });
      if (!Array.isArray(result?.items)) throw new Error('Invalid media pool response');
      return result.items;
    },
    {
      events: POOL_EVENTS,
      resourceKey: projectId,
      matchesEvent: (payload, event) => {
        if (event === PROJECT_CHANGED) return payload?.id === projectId;
        if (event === POOL_CHANGED) return payload?.projectId === projectId;
        return true;
      },
    },
  );
  const [error, setError] = useState(null);
  const [query, setQuery] = useState('');
  // The server's prompt-search answer, with the query it answers: `{ query, keys }`.
  const [found, setFound] = useState(null);
  const [filter, setFilter] = useState('all');
  const [shown, setShown] = useState(PAGE);
  const [confirmDelete, setConfirmDelete] = useState(null);
  // The server's refusal of a delete (other records use the media), until the user chooses Delete anyway.
  const [refusal, setRefusal] = useState(null);
  const [working, setWorking] = useState(false);
  const mounted = useMounted();
  // Answers a double click that lands before React renders the disabled controls.
  const workingRef = useRef(false);
  const importSeq = useRef(0);

  // Typing searches the prompts each file was made from, after a short pause. It
  // asks again when a file arrives or leaves, since only the server has whole prompts.
  const listed = pool?.map(poolKey).join('|');
  useEffect(() => {
    const q = query.trim();
    if (!q) return undefined;
    let active = true;
    const timer = setTimeout(() => {
      searchMusicVideoMediaPool(projectId, q, { silent: true })
        .then((res) => { if (active) setFound({ query: q, keys: new Set((res.items || []).map(poolKey)) }); })
        .catch(() => { if (active) setFound({ query: q, keys: new Set() }); });
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [projectId, query, listed]);
  // An answer to earlier text is no answer.
  const matches = found?.query === query.trim() ? found.keys : null;

  const order = (item) => (item.sceneId && shotNumbers.get(item.sceneId)) || Infinity;
  const searched = pool ? filterPool(pool, { kind, query, shotNumbers, matches }).sort((a, b) => order(a) - order(b)) : [];
  const kindCounts = { stills: 0, clips: 0 };
  for (const item of pool || []) if (item.kind === 'image') kindCounts.stills += 1; else if (item.kind === 'video') kindCounts.clips += 1;
  const filterCounts = Object.fromEntries(FILTERS.map(({ id }) => [id, searched.filter(MATCHES[id]).length]));
  const items = searched.filter(MATCHES[filter]);
  const picked = pool?.find((item) => item.kind === kind && item.assetId === pickedId) || null;
  const noun = NOUN[kind];
  const pickedShot = picked?.sceneId ? shotNumbers.get(picked.sceneId) : null;

  const run = (work) => {
    if (workingRef.current) return Promise.resolve();
    workingRef.current = true;
    setWorking(true);
    setError(null);
    return work()
      .catch((err) => { if (mounted.current) setError(err?.message || 'That did not work'); })
      .finally(() => { workingRef.current = false; if (mounted.current) setWorking(false); });
  };
  // Tapping the active mark clears it.
  const toggleMark = (mark, options = {}) => run(async () => {
    const previousMark = picked.mark || null;
    const next = previousMark === mark ? null : mark;
    const opt = { ...(options.keepInUse ? { keepInUse: true } : {}), silent: true };
    const result = await markMusicVideoPoolAssets(projectId, [{ kind: picked.kind, assetId: picked.assetId }], next, opt);
    // Bad rejects its takes on the shots not using it; the shots pick that up at once.
    takes?.applyPoolMarks?.(projectId, result);
    updatePool((prev) => prev.map((item) => (poolKey(item) === poolKey(picked) ? { ...item, mark: next } : item)), RECONCILE_PENDING);

    if (next === 'bad' && result?.changes?.length > 0) {
      const summaries = result.changes.map((c) => {
        const shotNum = shotNumbers.get(c.sceneId);
        const name = shotNum ? `Shot ${shotNum}` : (c.label || 'Shot');
        if (c.action === 'moved') return `${name} moved to next take`;
        if (c.reason === 'clip-frame-mismatch') return `${name} kept a clip made from a different start frame`;
        return `${name} flagged (selected take marked bad)`;
      });
      const toastText = summaries.join(' · ');
      let undoing = false;
      toast((t) => (
        <span className="flex items-center gap-3 text-xs">
          <span>{toastText}</span>
          <button
            type="button"
            onClick={async () => {
              if (undoing) return;
              undoing = true;
              const conflicts = [];
              try {
                await markMusicVideoPoolAssets(projectId, [{ kind: picked.kind, assetId: picked.assetId }], previousMark, { expectedMark: 'bad', silent: true })
                  .then((unmark) => {
                    takes?.applyPoolMarks?.(projectId, unmark);
                    updatePool((prev) => prev.map((item) => (poolKey(item) === poolKey(picked) && item.mark === 'bad' ? { ...item, mark: previousMark } : item)), RECONCILE_PENDING);
                  }).catch((err) => {
                    if (err?.code !== 'MUSIC_VIDEO_UNDO_CONFLICT') throw err;
                    conflicts.push('asset mark');
                  });
                for (const change of result.changes) {
                  if (!change.previousTakeId) continue;
                  await selectMusicVideoSceneTake(projectId, change.sceneId, change.previousTakeId, ownWrite({ expectedSelectedAssetId: change.toAssetId ?? null }))
                    .then((placed) => { if (placed?.sceneId) takes?.applySceneEdit?.(projectId, placed); })
                    .catch((err) => {
                      if (err?.code !== 'MUSIC_VIDEO_UNDO_CONFLICT') throw err;
                      conflicts.push(shotNumbers.has(change.sceneId) ? `shot ${shotNumbers.get(change.sceneId)}` : 'shot selection');
                    });
                }
                if (conflicts.length) toast.error(`Kept newer decisions for ${conflicts.join(', ')}. Other unchanged choices were restored.`);
              } catch (err) {
                toast.error(err?.message || 'Failed to undo');
              } finally {
                undoing = false;
                toast.dismiss(t.id);
              }
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-port-border px-2 py-0.5 text-[11px] text-port-accent hover:border-port-accent/40 hover:text-white"
          >
            <Undo2 size={12} aria-hidden="true" /> Undo
          </button>
        </span>
      ), { duration: 8000, label: toastText });
    }
  });
  // Why the picked file is bad, kept on the takes that hold it. The mark itself stays as it is.
  const setReasons = (reasons) => run(async () => {
    const result = await markMusicVideoPoolAssets(projectId, [{ kind: picked.kind, assetId: picked.assetId }], 'bad', { reasons, keepInUse: true, silent: true });
    takes?.applyPoolMarks?.(projectId, result);
    updatePool((prev) => prev.map((item) => (poolKey(item) === poolKey(picked) ? { ...item, reasons } : item)), RECONCILE_PENDING);
  });
  const remove = (targets) => run(async () => {
    const items = targets.map(({ kind: k, assetId }) => ({ kind: k, assetId }));
    const result = await deleteMusicVideoPoolAssets(projectId, items, { silent: true, force: poolInUseFor(refusal, targets) !== null })
      .catch((err) => {
        const refused = poolInUseRefusal(err, targets);
        if (!refused) throw err;
        setRefusal(refused);
        return null;
      });
    if (!result) return;
    setRefusal(null);
    const settled = settlePoolDelete(result, targets);
    const { gone } = settled;
    updatePool((prev) => applyPoolDelete(prev, settled), RECONCILE_PENDING);
    if (picked && gone.has(poolKey(picked))) setParams({ asset: null });
    setConfirmDelete(null);
  });
  // Add media from another video (an earlier draft): its stills and clips join this one's assets and stats outro.
  const [importing, setImporting] = useState(null);
  const [imported, setImported] = useState(null);
  const [librarySearch, setLibrarySearch] = useState(false);
  const openImport = () => {
    const seq = ++importSeq.current;
    const current = () => mounted.current && seq === importSeq.current;
    setImporting({ projects: null, fromId: '' });
    listMusicVideoProjectPicker({ limit: 100 }, { silent: true })
      .then((res) => { if (current()) setImporting((prev) => prev && { ...prev, projects: (res.items || []).filter((p) => p.id !== projectId) }); })
      .catch((err) => { if (current()) { setImporting(null); setError(err?.message || 'Could not list the other videos'); } });
  };
  const runImport = () => run(async () => {
    const from = importing.projects.find((p) => p.id === importing.fromId);
    const result = await importMusicVideoPool(projectId, importing.fromId, { silent: true });
    updatePool(result.items || [], RECONCILE_PENDING);
    setImporting(null);
    setImported(`Added ${formatCount(result.added, { fallback: '0' })} stills and clips from ${from?.name || 'that video'}${result.added < result.total ? ` (${formatCount(result.total - result.added)} were already here)` : ''}.`);
  });
  // A shot using it keeps it: the server refuses to delete it, so it's never offered.
  const badHere = filter === 'bad' ? items.filter((item) => !inUse(item)) : [];
  const showMore = useCallback(() => setShown((n) => n + PAGE), []);

  return (
    <div className="space-y-2">
      <TabPills activeTab={tab} onChange={(id) => { setParams({ kind: id === 'clips' ? 'clips' : null, asset: null }); setShown(PAGE); setConfirmDelete(null); }}
        variant="pills" size="sm" ariaLabel="Asset types" controlsIdPrefix={tabPrefix}
        tabs={[{ id: 'stills', label: 'Stills', icon: ImageIcon, count: kindCounts.stills }, { id: 'clips', label: 'Clips', icon: Film, count: kindCounts.clips }]} />
      <TabPanel prefix={tabPrefix} tabId={tab} className="space-y-2">
        <label htmlFor="mv-assets-search" className="flex items-center gap-2 rounded border border-port-border bg-port-bg px-2">
          <Search size={14} aria-hidden="true" className="shrink-0 text-port-text-muted" />
          <span className="sr-only">Search prompts or shot number</span>
          <input id="mv-assets-search" type="search" value={query} onChange={(e) => { setQuery(e.target.value); setShown(PAGE); }}
            placeholder="Search prompts or shot #" className="min-h-[44px] min-w-0 flex-1 bg-transparent text-sm outline-hidden pointer-fine:sm:min-h-[32px]" />
        </label>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Show">
          {FILTERS.map((entry) => (
            <button key={entry.id} type="button" aria-pressed={filter === entry.id}
              onClick={() => { setFilter(entry.id); setShown(PAGE); setConfirmDelete(null); }}
              className={`${CHIP} ${filter === entry.id ? 'border-port-accent text-port-accent' : 'border-port-border'} ${entry.id === 'bad' ? 'text-port-error' : ''}`}>
              {entry.label} {formatCount(filterCounts[entry.id], { fallback: '0' })}
            </button>
          ))}
        </div>
        {picked && (
          <div className="space-y-2 rounded border border-port-border p-2">
            {kind === 'video'
              ? <AccessibleVideo aria-label="Selected take video" key={picked.assetId} src={takeClipUrl(picked)} poster={takeThumbUrl(picked)} controls autoPlay muted loop playsInline className="max-h-[60vh] w-full aspect-video rounded bg-black object-contain" />
              : <img src={takeImageUrl(picked)} alt="" className="max-h-[60vh] w-full aspect-video rounded bg-black object-contain" />}
            <p className="text-[11px] text-port-text-muted">
              {[pickedShot ? `Made for shot ${pickedShot}` : 'On the floor', usedLabel(picked, shotNumbers)].filter(Boolean).join(' · ')}
            </p>
            {picked.prompt && <p className="line-clamp-3 text-[11px] text-port-text-muted">{picked.prompt}</p>}
            <div className="flex flex-wrap gap-2">
              {pickedShot && onEditShot && (
                <button type="button" onClick={() => onEditShot(picked.sceneId)} className={ACTION}>
                  <Pencil size={14} aria-hidden="true" />Open shot {pickedShot}
                </button>
              )}
              <button type="button" disabled={working} onClick={() => toggleMark('ingredient')} aria-pressed={picked.mark === 'ingredient'}
                title="Good, not placed yet: keep it as an ingredient" className={`${ACTION} ${picked.mark === 'ingredient' ? 'border-port-warning text-port-warning' : ''}`}>
                <Star size={14} aria-hidden="true" />Ingredient
              </button>
              <button type="button" disabled={working} onClick={(e) => toggleMark('bad', { keepInUse: e.shiftKey || e.altKey })} aria-pressed={picked.mark === 'bad'}
                title="Failed or unusable: clean it up later (Shift+click to keep in use)" className={`${ACTION} ${picked.mark === 'bad' ? 'border-port-error text-port-error' : ''}`}>
                <Ban size={14} aria-hidden="true" />Bad
              </button>
              {inUse(picked) && picked.mark !== 'bad' && (
                <button type="button" disabled={working} onClick={() => toggleMark('bad', { keepInUse: true })}
                  title="Mark bad, keep in use without moving selections" className={`${ACTION} text-xs text-port-text-muted hover:text-port-text`}>
                  Mark bad, keep in use
                </button>
              )}
              {onCaptureMakingOf && (() => {
                const captured = findCapturedMakingOfItem(project.makingOfStory, picked.kind, picked.assetId);
                return (
                  <button type="button" disabled={working} aria-pressed={Boolean(captured)}
                    onClick={() => onCaptureMakingOf({
                      kind: picked.kind === 'video' ? 'video' : 'image',
                      assetId: picked.assetId,
                      sceneId: picked.sceneId || null,
                      label: pickedShot ? `Shot ${pickedShot} ${noun}` : (picked.prompt || '').slice(0, 80) || picked.assetId,
                      role: picked.mark === 'bad' ? 'fail' : inUse(picked) ? 'final' : 'process',
                    })}
                    className={`${ACTION} ${captured ? 'border-port-accent text-port-accent' : ''}`}>
                    <Bookmark size={14} aria-hidden="true" />{captured ? 'In Making of' : 'Making of'}
                  </button>
                );
              })()}
              {!inUse(picked) && (
                <button type="button" disabled={working} onClick={() => setConfirmDelete('picked')} className={ACTION}>
                  <Trash2 size={14} aria-hidden="true" />Delete
                </button>
              )}
            </div>
            {picked.mark === 'bad' && picked.takeStatus && <TakeReasonChips reasons={picked.reasons} onChange={setReasons} disabled={working} />}
            {confirmDelete === 'picked' && (
              <DeleteConfirm count={1} noun={noun} working={working} inUse={poolInUseFor(refusal, [picked])} onConfirm={() => remove([picked])} onCancel={() => setConfirmDelete(null)} />
            )}
          </div>
        )}
        {badHere.length > 0 && (confirmDelete === 'bad'
          ? <DeleteConfirm count={badHere.length} noun={noun} working={working} inUse={poolInUseFor(refusal, badHere)} onConfirm={() => remove(badHere)} onCancel={() => setConfirmDelete(null)} />
          : (
            <button type="button" disabled={working} onClick={() => setConfirmDelete('bad')}
              className="inline-flex min-h-[44px] w-full items-center justify-center gap-1 rounded border border-port-error text-xs text-port-error disabled:opacity-50 pointer-fine:sm:min-h-[32px]">
              <Trash2 size={14} aria-hidden="true" />Delete {formatCount(badHere.length)} bad
            </button>
          ))}
        {importing ? (
          <div className="flex flex-wrap items-center gap-2 rounded border border-port-border p-2 text-xs">
            <label htmlFor="mv-assets-import" className="shrink-0">Add media from</label>
            <select id="mv-assets-import" value={importing.fromId} disabled={!importing.projects || working}
              onChange={(e) => setImporting((prev) => ({ ...prev, fromId: e.target.value }))}
              className="min-h-[44px] min-w-0 flex-1 basis-48 rounded border border-port-border bg-port-bg px-2 text-sm pointer-fine:sm:min-h-[32px]">
              <option value="">{importing.projects ? 'Pick a video' : 'Loading videos…'}</option>
              {(importing.projects || []).map((p) => <option key={p.id} value={p.id}>{p.name || 'Untitled'}{p.version > 1 ? ` (v${p.version})` : ''}</option>)}
            </select>
            <button type="button" disabled={!importing.fromId || working} onClick={runImport}
              className="port-btn port-btn-primary min-h-[44px] gap-1 pointer-fine:sm:min-h-[32px]">
              {working && <Activity size={14} className="animate-spin" />}Add
            </button>
            <button type="button" disabled={working} onClick={() => setImporting(null)} className={ACTION}>Cancel</button>
          </div>
        ) : librarySearch ? (
          <LibraryAdd projectId={projectId} onCancel={() => setLibrarySearch(false)}
            onAdded={(result) => { updatePool(result.items || [], RECONCILE_PENDING); setLibrarySearch(false); setImported(`Added ${formatCount(result.added, { fallback: '0' })} from the media library.`); }} />
        ) : (
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => { setImported(null); openImport(); }} className={ACTION}>
              <FolderInput size={14} aria-hidden="true" />Add media from another video
            </button>
            <button type="button" onClick={() => { setImported(null); setLibrarySearch(true); }} className={ACTION}>
              <Library size={14} aria-hidden="true" />Add from the media library
            </button>
            <Link to={unusedMediaPath('music-video', projectId)} title="Every take this video does not use, to look through and delete" className={ACTION}>
              <Trash2 size={14} aria-hidden="true" />Clean up unused
            </Link>
          </div>
        )}
        {imported && <p role="status" className="text-xs text-port-success">{imported}</p>}
        {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
        {poolError && <ListLoadError what="the assets" error={poolError} onRetry={refetch} />}
        {loading && <p className="flex items-center gap-2 text-xs text-port-text-muted"><Activity size={14} className="animate-spin" />Gathering every still and clip made for this video…</p>}
        {pool && !poolError && items.length === 0 && (
          <p className="text-xs text-port-text-muted">{query && !matches ? 'Searching prompts…' : `No ${noun}s here.`}</p>
        )}
        <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-8" aria-label={tab === 'clips' ? 'Clips' : 'Stills'}>
          {items.slice(0, shown).map((item) => {
            const number = item.sceneId ? shotNumbers.get(item.sceneId) : null;
            const selected = picked?.assetId === item.assetId;
            const used = usedLabel(item, shotNumbers);
            return (
              <li key={item.assetId}>
                <button type="button" onClick={() => setParams({ asset: selected ? null : item.assetId })} aria-pressed={selected}
                  aria-label={`${noun}${number ? ` from shot ${number}` : ' on the floor'}${used ? `, ${used.toLowerCase()}` : ''}${item.prompt ? `: ${item.prompt.slice(0, 80)}` : ''}`}
                  className={`relative block w-full overflow-hidden rounded border ${selected ? 'border-port-accent ring-2 ring-port-accent' : 'border-port-border'} ${item.mark === 'bad' ? 'opacity-50' : ''}`}>
                  <TakeMediaImage take={item} alt="" loading="lazy" className="block aspect-video w-full bg-black object-cover" />
                  <span className="port-media-overlay-strong absolute left-1 top-1 rounded px-1 text-[10px] leading-tight">{number ? `#${number}` : 'Floor'}</span>
                  {item.mark && (
                    <span className={`port-media-overlay-strong absolute right-1 top-1 rounded px-0.5 ${item.mark === 'bad' ? 'text-port-error' : 'text-port-warning'}`}>
                      {item.mark === 'bad' ? <Ban size={11} aria-label="bad" /> : <Star size={11} aria-label="ingredient" />}
                    </span>
                  )}
                  {item.pendingDelete && <span className="port-media-overlay-strong absolute bottom-6 left-1 rounded px-1 text-[10px] leading-tight text-port-warning">Delete pending</span>}
                  {inUse(item) && <span className="port-media-overlay-strong absolute bottom-1 left-1 rounded px-1 text-[10px] leading-tight">In use</span>}
                </button>
              </li>
            );
          })}
        </ul>
        {items.length > shown && (
          <InfiniteScrollFooter hasMore loading={false} error={null} onLoadMore={showMore}
            label={`Show more (${formatCount(items.length - shown)} left)`} />
        )}
      </TabPanel>
    </div>
  );
}

/**
 * "Add from the media library": stills and clips made for the video but never
 * filed under it (rendered before renders named their video). Search the
 * prompts, tap to pick (or Pick all), then Add.
 */
function LibraryAdd({ projectId, onAdded, onCancel }) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState(null);
  const [searching, setSearching] = useState(false);
  const [picked, setPicked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const mounted = useMounted();
  const addingRef = useRef(false);

  useEffect(() => {
    const q = query.trim();
    setFound(null);
    setPicked(new Set());
    setError(null);
    setSearching(Boolean(q));
    if (!q) return undefined;
    let active = true;
    const timer = setTimeout(() => {
      searchMusicVideoLibrary(projectId, q, { silent: true })
        .then((res) => { if (active) setFound(res); })
        .catch((err) => { if (active) setError(err?.message || 'Search failed'); })
        .finally(() => { if (active) setSearching(false); });
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [projectId, query]);

  const toggle = (key) => setPicked((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const items = found?.items || [];
  const add = () => {
    if (addingRef.current) return;
    addingRef.current = true;
    setBusy(true); setError(null);
    addMusicVideoLibraryMedia(projectId, items.filter((item) => picked.has(poolKey(item))).map(({ kind, assetId }) => ({ kind, assetId })), { silent: true })
      .then(onAdded)
      .catch((err) => { if (mounted.current) setError(err?.message || 'Could not add them'); })
      .finally(() => { addingRef.current = false; if (mounted.current) setBusy(false); });
  };

  return (
    <div className="space-y-2 rounded border border-port-border p-2">
      <label htmlFor="mv-assets-library" className="flex items-center gap-2 rounded border border-port-border bg-port-bg px-2">
        <Library size={14} aria-hidden="true" className="shrink-0 text-port-text-muted" />
        <span className="sr-only">Search the media library by prompt</span>
        <input id="mv-assets-library" type="search" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus
          placeholder="Search the media library by prompt" className="min-h-[44px] min-w-0 flex-1 bg-transparent text-sm outline-hidden pointer-fine:sm:min-h-[32px]" />
      </label>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="min-w-0 flex-1 text-port-text-muted">
          {!query.trim() ? 'Media not in this video yet.' : searching ? 'Searching…'
            : found && `${formatCount(items.length, { fallback: '0' })}${found.more ? '+' : ''} not in this video yet`}
        </span>
        {items.length > 0 && (
          <button type="button" disabled={busy} onClick={() => setPicked(picked.size === items.length ? new Set() : new Set(items.map(poolKey)))} className={ACTION}>
            {picked.size === items.length ? 'Pick none' : 'Pick all'}
          </button>
        )}
        <button type="button" disabled={!picked.size || busy} onClick={add}
          className="port-btn port-btn-primary min-h-[44px] gap-1 pointer-fine:sm:min-h-[32px]">
          {busy && <Activity size={14} className="animate-spin" />}Add {formatCount(picked.size, { fallback: '0' })}
        </button>
        <button type="button" disabled={busy} onClick={onCancel} className={ACTION}>Cancel</button>
      </div>
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
      {items.length > 0 && (
        <ul className="grid max-h-[60vh] grid-cols-3 gap-2 overflow-y-auto sm:grid-cols-4 lg:grid-cols-6" aria-label="Media library matches">
          {items.map((item) => {
            const key = poolKey(item);
            const on = picked.has(key);
            return (
              <li key={key}>
                <button type="button" onClick={() => toggle(key)} aria-pressed={on} aria-label={`${NOUN[item.kind]}: ${String(item.prompt || '').slice(0, 80)}`}
                  className={`relative block w-full overflow-hidden rounded border ${on ? 'border-port-accent ring-2 ring-port-accent' : 'border-port-border'}`}>
                  <TakeMediaImage take={item} alt="" loading="lazy" className="block aspect-video w-full bg-black object-cover" />
                  {item.kind === 'video' && <span className="port-media-overlay-strong absolute bottom-1 right-1 inline-flex items-center gap-0.5 rounded px-1 text-[10px] leading-tight"><Film size={10} aria-hidden="true" />clip</span>}
                  {on && <span className="port-media-overlay-strong absolute right-1 top-1 rounded p-0.5 text-port-accent"><Check size={12} aria-hidden="true" /></span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
