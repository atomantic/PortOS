import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { X, Search, Activity, Trash2 } from '../../icons';
import AccessibleVideo from '../../AccessibleVideo.jsx';
import Modal from '../../ui/Modal.jsx';
import TabPills, { TabPanel } from '../../ui/TabPills.jsx';
import InfiniteScrollFooter from '../../ui/InfiniteScrollFooter.jsx';
import TakeReasonChips from '../../media/TakeReasonChips.jsx';
import DeleteConfirm from '../pool/DeleteConfirm.jsx';
import PoolMarkButtons from '../pool/PoolMarkButtons.jsx';
import PoolTile from '../pool/PoolTile.jsx';
import { ACTION, CHIP, filterPool, poolKey, usedLabel } from '../pool/poolItems.js';
import usePoolActions from '../pool/usePoolActions.jsx';
import usePoolSearch from '../pool/usePoolSearch.js';
import { getMusicVideoMediaPool } from '../../../services/apiMusicVideo.js';
import { takeImageUrl, takeThumbUrl, takeClipUrl } from '../../../lib/musicVideoTakes.js';
import { capitalize, formatCount } from '../../../lib/formatters.js';
import { onRovingGridKeyDown } from '../../../lib/a11yKeyboard.js';

const PAGE = 60;
const SLOT_NOUN = { image: 'still', video: 'clip', endImage: 'end frame' };
// An end frame is picked from the same stills as a start frame.
const POOL_KIND = { image: 'image', video: 'video', endImage: 'image' };
const SLOT_FIELD = { image: 'referenceImageId', video: 'videoHistoryId', endImage: 'endImageId' };

/** Which tab a pool item belongs on for this shot: its own takes, another shot's, or the floor. */
const poolGroup = (item, sceneId) => (!item.sceneId ? 'floor' : item.sceneId === sceneId ? 'shot' : 'others');

// The director's sort of the video's assets: ★ ingredients (good, not placed), unsorted, ✕ bad (to clean up).
const MARK_FILTERS = [
  { id: 'all', label: 'All' }, { id: 'ingredient', label: '★ Ingredients' }, { id: 'unsorted', label: 'Unsorted' }, { id: 'bad', label: '✕ Bad' },
];
const markOf = (item) => item.mark || 'unsorted';
// The shot's own frame in the other slot: its end frame when swapping the start, its start when swapping the end.
const OTHER_FRAME = { image: { field: 'endImageId', takeKind: 'endImage', prompt: 'endFramePrompt', label: 'End frame' },
  endImage: { field: 'referenceImageId', takeKind: 'image', prompt: 'framePrompt', label: 'Start frame' } };

/**
 * The shot's frame in the other slot as a pool item, or null: labeled and listed
 * first on This shot, in place of its plain pool entry.
 */
function otherFrameItem(scene, kind) {
  const other = OTHER_FRAME[kind];
  const assetId = other && scene?.[other.field];
  if (!assetId) return null;
  const take = scene.takes?.find((t) => t.kind === other.takeKind && t.assetId === assetId);
  return { kind: 'image', assetId, sceneId: scene.sceneId, prompt: take?.prompt || scene[other.prompt] || null, clipIds: [], ownFrame: other.label };
}

/**
 * "Swap": every still (or clip) generated for this video, as a searchable
 * contact sheet in three tabs: this shot's other takes, other shots' takes
 * (one another shot uses is marked "In use"), and the floor (takes a cut shot, a
 * re-plan or a merge left behind). Tap one to see it full size, then use it,
 * or use it with its partner: a still's rendered clip, or a clip's still.
 * `kind: 'endImage'` picks a still for the shot's end frame, on its own.
 * `onPlace({ kind, assetId, withAssetId? })` puts it on the shot.
 *
 * It is also where the video's assets are sorted: mark one ★ ingredient (good,
 * not placed yet) or ✕ bad, filter by mark, and delete bad ones from the
 * media library (the server refuses anything a shot uses). `takes` takes the
 * shots a mark (or its Undo) changes into the board.
 */
export default function SceneTakePicker({ open, onClose, projectId, scene, kind, shotNumbers = new Map(), onPlace, takes = null, busy = false }) {
  const tabPrefix = useId();
  const [pool, setPool] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [group, setGroup] = useState('shot');
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState(PAGE);
  const [choice, setChoice] = useState(null);
  const [markFilter, setMarkFilter] = useState('all');
  const [confirmDelete, setConfirmDelete] = useState(null);
  const pickedDeleteRef = useRef(null);
  const badDeleteRef = useRef(null);
  // The tile the keyboard is on, while it is in the grid.
  const [cursor, setCursor] = useState(null);
  // The pick is the latest thing to announce, until the search text changes.
  const [announcePick, setAnnouncePick] = useState(false);
  // Set after the first paint, so the loading text arrives in a live region that is already there.
  const [loading, setLoading] = useState(false);
  // The picked file as the pool has it now, so a mark, its Undo or a delete shows in the preview.
  const picked = choice && (choice.ownFrame ? choice : pool?.find((item) => poolKey(item) === poolKey(choice)) || null);
  const { working, error: actionError, setError: setActionError, toggleMark, setReasons, remove, inUseFor } = usePoolActions({
    projectId, shotNumbers, takes, picked,
    updatePool: (update) => setPool((prev) => prev && update(prev)),
    onGone: () => setConfirmDelete(null),
  });
  const error = loadError || actionError;

  // The shot's frame in the other slot always sits on This shot, so the picker opens there when it has one.
  const hasOwnFrame = !!otherFrameItem(scene, kind);
  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    setPool(null); setLoadError(null); setActionError(null); setChoice(null); setQuery(''); setShown(PAGE); setMarkFilter('all'); setConfirmDelete(null);
    setCursor(null); setAnnouncePick(false); setLoading(true);
    getMusicVideoMediaPool(projectId, { silent: true })
      .then((res) => {
        if (!active) return;
        const items = (res.items || []).filter((item) => !item.referenceOnly);
        setPool(items);
        // Open on the first tab that has anything in it.
        const groups = new Set(items.filter((item) => item.kind === POOL_KIND[kind]).map((item) => poolGroup(item, scene.sceneId)));
        setGroup(hasOwnFrame ? 'shot' : ['shot', 'others', 'floor'].find((g) => groups.has(g)) || 'shot');
      })
      .catch((err) => { if (active) setLoadError(err?.message || 'Could not load the takes'); });
    return () => { active = false; setLoading(false); };
  }, [open, projectId, scene.sceneId, kind, hasOwnFrame, setActionError]);

  // Typing searches the prompts each still and clip was made from, after a short pause.
  const matches = usePoolSearch(projectId, query, open);
  const own = pool ? otherFrameItem(scene, kind) : null;
  // What already fills this slot isn't offered back; a frame other shots use is, marked with where it's used.
  const current = scene[SLOT_FIELD[kind]];
  const offered = pool ? pool.filter((item) => (!own || poolKey(item) !== poolKey(own)) && !(item.kind === POOL_KIND[kind] && item.assetId === current)) : [];
  const ofKind = pool ? filterPool([...(own ? [own] : []), ...offered],
    { kind: POOL_KIND[kind], query, shotNumbers, matches }) : [];
  const counts = { shot: 0, others: 0, floor: 0 };
  for (const item of ofKind) counts[poolGroup(item, scene.sceneId)] += 1;
  const activeGroup = group;
  const inGroup = ofKind.filter((item) => poolGroup(item, scene.sceneId) === activeGroup);
  const markCounts = { all: inGroup.length, ingredient: 0, unsorted: 0, bad: 0 };
  for (const item of inGroup) markCounts[markOf(item)] += 1;
  const items = markFilter === 'all' ? inGroup : inGroup.filter((item) => markOf(item) === markFilter);
  const noun = SLOT_NOUN[kind];
  const itemNoun = SLOT_NOUN[POOL_KIND[kind]];
  const shotName = shotNumbers.get(scene.sceneId) ? `Shot ${shotNumbers.get(scene.sceneId)}` : 'this shot';
  const visible = items.slice(0, shown);
  // The grid's one Tab stop: the tile the keyboard is on, else the picked one, else the first.
  const tabStop = [cursor, picked?.assetId].find((id) => visible.some((item) => item.assetId === id)) ?? visible[0]?.assetId;
  const tileName = (item) => {
    if (item.ownFrame) return `this shot's ${item.ownFrame.toLowerCase()}`;
    const number = item.sceneId ? shotNumbers.get(item.sceneId) : null;
    return `${itemNoun}${number ? ` from shot ${number}` : ''}`;
  };
  let status = '';
  if (!pool) status = loading && !error ? `Gathering every ${itemNoun} made for this video…` : '';
  else if (picked && announcePick) status = `Selected ${tileName(picked)}. Use it with the buttons before the list.`;
  else if (matches) {
    status = items.length === 0 ? `No ${itemNoun}s match`
      : `${formatCount(items.length)} ${items.length === 1 ? `${itemNoun} matches` : `${itemNoun}s match`}`;
  }
  const partner = picked && (kind === 'image' ? picked.clipIds?.[0] : kind === 'video' ? picked.sourceImageId : null) || null;
  // Stays open when the shot refuses the pick (onPlace resolves false), so another can be tried.
  const place = (withAssetId) => Promise.resolve(onPlace?.({ kind, assetId: picked.assetId, ...(withAssetId ? { withAssetId } : {}) }))
    .then((placed) => { if (placed !== false) onClose?.(); });

  // A shot using it keeps it: the server refuses to delete it, so it's never offered.
  const badHere = markFilter === 'bad' ? items.filter((item) => !item.inUseBy?.length) : [];
  // The next page loads when the bottom of the grid scrolls into view.
  const showMore = useCallback(() => setShown((n) => n + PAGE), []);

  return (
    // Full height at every width, and nearly the full width on a desktop, so more of the contact sheet is in view.
    <Modal open={open} onClose={onClose} size="none" usePortal ariaLabel={`Swap ${noun} for ${shotName}`}
      panelClassName="w-full max-w-4xl lg:max-w-[min(100%,1600px)] min-h-dvh-cap bg-port-card border border-port-border rounded-lg p-3 space-y-2">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-sm font-medium">Swap {noun} · {shotName}</h3>
        <button type="button" onClick={onClose} aria-label="Close" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 sm:p-1">
          <X size={16} />
        </button>
      </div>
      {/* The key replaces the text node, so a second pick with the same wording is announced too. */}
      <p role="status" className="sr-only"><span key={announcePick && picked ? poolKey(picked) : 'list'}>{status}</span></p>
      <TabPills ariaLabel="Take groups" controlsIdPrefix={tabPrefix} activeTab={activeGroup} onChange={(id) => { setGroup(id); setShown(PAGE); setChoice(null); setConfirmDelete(null); }}
        tabs={[{ id: 'shot', label: 'This shot', count: counts.shot }, { id: 'others', label: 'Other shots', count: counts.others }, { id: 'floor', label: 'Floor', count: counts.floor }]} />
      <label htmlFor={`mv-pool-search-${scene.sceneId}`} className="flex items-center gap-2 rounded border border-port-border bg-port-bg px-2">
        <Search size={14} aria-hidden="true" className="shrink-0 text-port-text-muted" />
        <span className="sr-only">Search prompts or shot number</span>
        <input id={`mv-pool-search-${scene.sceneId}`} type="search" value={query} onChange={(e) => { setQuery(e.target.value); setShown(PAGE); setAnnouncePick(false); }}
          placeholder="Search prompts or shot #" className="min-h-[44px] min-w-0 flex-1 bg-transparent text-sm outline-hidden pointer-fine:sm:min-h-[32px]" />
      </label>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Show by mark">
        {MARK_FILTERS.map((filter) => (
          <button key={filter.id} type="button" aria-pressed={markFilter === filter.id}
            onClick={() => { setMarkFilter(filter.id); setShown(PAGE); setConfirmDelete(null); }}
            className={`${CHIP} ${markFilter === filter.id ? 'border-port-accent text-port-accent' : 'border-port-border'} ${filter.id === 'bad' ? 'text-port-error' : ''}`}>
            {filter.label} {formatCount(markCounts[filter.id], { fallback: '0' })}
          </button>
        ))}
      </div>
      <TabPanel prefix={tabPrefix} tabId={activeGroup} className="space-y-2">
        {picked && (
          <div className="space-y-2 rounded border border-port-border p-2">
            {kind === 'video'
              ? <AccessibleVideo aria-label="Selected take video" key={picked.assetId} src={takeClipUrl(picked)} poster={takeThumbUrl(picked)} controls autoPlay muted loop playsInline className="w-full aspect-video rounded bg-black object-contain" />
              : <img src={takeImageUrl(picked)} alt="" className="w-full aspect-video rounded bg-black object-contain" />}
            {!picked.ownFrame && usedLabel(picked, shotNumbers) && <p className="text-[11px] text-port-text-muted">{usedLabel(picked, shotNumbers)}</p>}
            {picked.prompt && <p className="line-clamp-2 text-[11px] text-port-text-muted">{picked.prompt}</p>}
            {!picked.ownFrame && (
              <div className="flex flex-wrap gap-2">
                <PoolMarkButtons item={picked} working={working} onToggle={toggleMark} />
                {!picked.inUseBy?.length && (
                  <button ref={pickedDeleteRef} type="button" disabled={working} onClick={() => setConfirmDelete('picked')} className={ACTION}>
                    <Trash2 size={14} aria-hidden="true" />Delete
                  </button>
                )}
              </div>
            )}
            {!picked.ownFrame && picked.mark === 'bad' && picked.takeStatus && <TakeReasonChips reasons={picked.reasons} onChange={setReasons} disabled={working} />}
            {confirmDelete === 'picked' && (
              <DeleteConfirm count={1} noun={itemNoun} working={working} inUse={inUseFor([picked])} returnFocusRef={pickedDeleteRef} onConfirm={() => remove([picked])} onCancel={() => setConfirmDelete(null)} />
            )}
            {/* Last in the preview: Shift+Tab from the grid reaches these first, however many controls sit above. */}
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy} onClick={() => place(null)}
                className="port-studio-btn port-studio-btn-primary min-h-[44px] gap-1 pointer-fine:sm:min-h-[32px]">
                {busy && <Activity size={14} className="animate-spin" />}Use {noun}
              </button>
              {partner && (
                <button type="button" disabled={busy} onClick={() => place(partner)} className={ACTION}>
                  Use {noun} + its {kind === 'image' ? 'clip' : 'still'}
                </button>
              )}
            </div>
          </div>
        )}
        {badHere.length > 0 && (confirmDelete === 'bad'
          ? <DeleteConfirm count={badHere.length} noun={itemNoun} working={working} inUse={inUseFor(badHere)} returnFocusRef={badDeleteRef} onConfirm={() => remove(badHere)} onCancel={() => setConfirmDelete(null)} />
          : (
            <button ref={badDeleteRef} type="button" disabled={working} onClick={() => setConfirmDelete('bad')}
              className="inline-flex min-h-[44px] w-full items-center justify-center gap-1 rounded border border-port-error text-xs text-port-error disabled:opacity-50 pointer-fine:sm:min-h-[32px]">
              <Trash2 size={14} aria-hidden="true" />Delete {formatCount(badHere.length)} bad
            </button>
          ))}
        {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
        {!pool && !error && <p className="flex items-center gap-2 text-xs text-port-text-muted"><Activity size={14} className="animate-spin" />Gathering every {itemNoun} made for this video…</p>}
        {pool && items.length === 0 && (
          <p className="text-xs text-port-text-muted">{query ? (matches ? `No ${itemNoun}s match.` : 'Searching prompts…') : `No ${itemNoun}s here.`}</p>
        )}
        <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-8" aria-label={`${capitalize(itemNoun)}s: the arrow keys move between them`}
          onKeyDown={onRovingGridKeyDown} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setCursor(null); }}>
          {visible.map((item) => {
            const number = item.sceneId ? shotNumbers.get(item.sceneId) : null;
            return (
              <li key={item.assetId}>
                <PoolTile item={item} selected={picked?.assetId === item.assetId}
                  onClick={() => { setChoice(item); setAnnouncePick(true); setConfirmDelete((asking) => (asking === 'picked' ? null : asking)); }}
                  tabIndex={item.assetId === tabStop ? 0 : -1} onFocus={() => setCursor(item.assetId)}
                  name={item.ownFrame ? capitalize(tileName(item)) : tileName(item)}
                  badge={item.ownFrame || (number ? `#${number}` : null)}
                  used={!item.ownFrame && usedLabel(item, shotNumbers)}
                  clip={kind === 'video' ? 'clip' : item.clipIds?.length > 0 ? 'has clip' : null} />
              </li>
            );
          })}
        </ul>
        {items.length > PAGE && (
          <InfiniteScrollFooter hasMore={items.length > shown} loading={false} error={null} onLoadMore={showMore}
            label={`Show more (${formatCount(items.length - shown)} left)`} endLabel={`All ${formatCount(items.length)} shown`} />
        )}
      </TabPanel>
    </Modal>
  );
}
