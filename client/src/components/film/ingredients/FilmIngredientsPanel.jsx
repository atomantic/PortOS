// Browse, rate and place clips and frames from the film's ingredient pool.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { FRAME_ASPECTS, normalizeFrame } from '../../../../../server/lib/film/filmFrame.js';
import { useLocation, useSearchParams } from '../../../lib/router/index.js';
import { filmIngredientKey, filmIngredients, filterFilmIngredients, formatFilmSize, ingredientGroups } from '../../../lib/filmIngredients.js';
import { isRejectedFilmTake } from '../../../lib/filmScript.js';
import { formatCount, plural } from '../../../lib/formatters.js';
import useMounted from '../../../hooks/useMounted.js';
import { useSocketResource } from '../../../hooks/useSocketResource.js';
import { useSurfaceVisible } from '../../../hooks/useSurfaceVisibility.js';
import { getFilmIngredients, rateFilmIngredient } from '../../../services/apiFilm.js';
import { Image as ImageIcon, Play } from '../../icons';
import MediaImage from '../../MediaImage.jsx';
import MediaLightbox from '../../media/MediaLightbox.jsx';
import RatingButtons from '../../media/RatingButtons.jsx';
import MediaHistoryGrid from '../../media/MediaHistoryGrid.jsx';
import ListLoadError from '../../ui/ListLoadError.jsx';
import TabPills from '../../ui/TabPills.jsx';

const EVENTS = ['writers-room:work-changed', 'catalog:refs-changed', 'catalog:primitive-changed', 'catalog:assets-changed', 'catalog:identity-changed', 'media-collection:changed'];
const FIELD = 'min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs pointer-coarse:min-h-11';
const TITLES = { good: 'Keep for consideration', bad: 'Move to the cutting room floor without changing any shots' };
const FORMATS = ['project', ...FRAME_ASPECTS, 'other', 'unknown'];
const numberOf = ({ number }) => formatCount(number);

function previewItem(item) {
  const { kind, filename } = item;
  const video = kind === 'video';
  // File stems aren't gallery ids. With no verified poster, MediaImage uses the clip's first frame.
  const downloadUrl = `/data/${video ? 'videos' : 'images'}/${encodeURIComponent(filename)}`;
  const previewUrl = item.thumbnail ? `/data/video-thumbnails/${encodeURIComponent(item.thumbnail)}`
    : video ? null : downloadUrl;
  const key = video && item.assetId ? `video:${item.assetId}` : item.key;
  return { kind, key, id: item.assetId, filename: video && !item.assetId ? undefined : filename, label: item.name, downloadUrl, previewUrl };
}

function IngredientUse({ item, shot, onUse }) {
  if (!shot || item.rating === 'bad') return null;
  const active = item.shots.some(row => row.used && row.shot.sceneId === shot.sceneId);
  const rejected = shot.takes.some(take => take.filename === item.filename && isRejectedFilmTake(take));
  const action = active ? 'Active in' : rejected ? 'Rejected in' : 'Use in';
  const label = `${action} shot ${numberOf(shot)}`;
  return (
    <button type="button" disabled={active || rejected || !onUse}
      className="port-btn port-btn-tint w-full whitespace-normal px-1 text-xs pointer-coarse:min-h-11"
      aria-label={`${label}, ${item.name}`}
      title={rejected ? 'Clear the rejection in Takes & Prompt first.' : active ? label : `Approve and use ${item.name} in shot ${numberOf(shot)}`}
      onClick={() => onUse(item)}>{label}</button>
  );
}

function IngredientCard({ item, rating, onPreview, failure, children }) {
  const { kind, previewUrl, downloadUrl, label } = previewItem(item);
  const video = kind === 'video';
  const Icon = video ? Play : ImageIcon;
  const shots = item.used ? item.shots.filter(row => row.used) : item.shots;
  const size = formatFilmSize(item);
  return (
    <div role="listitem" className="min-w-0 overflow-hidden rounded-lg border border-port-border bg-port-card">
      <button type="button" onClick={onPreview} aria-label={`Preview ${label}`} aria-description={size} title={`${label} · ${size}`}
        className="block w-full text-left focus-visible:-outline-offset-2!">
        <span className="relative block aspect-video bg-port-bg"
          style={FRAME_ASPECTS.includes(item.format) ? { aspectRatio: `${item.width} / ${item.height}` } : undefined}>
          <MediaImage thumbnail src={previewUrl} assetSrc={downloadUrl} fallbackVideoSrc={video ? downloadUrl : null}
            loading="lazy" className="h-full w-full object-contain" alt="" />
          <span className="port-media-overlay absolute bottom-1 left-1 flex items-center gap-1 rounded px-1.5 py-1 text-[10px]">
            <Icon size={12} aria-hidden="true" />{video ? 'Clip' : 'Frame'}
          </span>
        </span>
        <span className="block truncate px-2 pt-1.5 font-medium">{label}</span>
        <span className="block truncate px-2 text-[11px] text-port-text-muted">{size}</span>
      </button>
      <div className="flex flex-wrap items-center gap-1 px-2 py-1">
        <span className={`min-w-0 flex-1 truncate text-[11px] ${!item.used ? 'text-port-text-muted' : item.rating === 'bad' ? 'text-port-warning' : 'text-port-accent'}`}>
          {item.used === null ? 'Usage pending' : item.used ? 'Used' : shots.length ? 'Unused' : 'Unassigned'}
          {shots.length > 0 && ` · ${shots.map(numberOf).join(', ')}`}
        </span>
        <RatingButtons label={label} rating={rating} dense />
      </div>
      {!item.saved && <p className="px-2 pb-1 text-port-text-muted">Save the script to rate this take.</p>}
      {failure}
      {children}
      {item.rating === 'bad' && (
        <button type="button" disabled={rating.busy} onClick={() => rating.onRate(null)}
          className="port-btn port-btn-secondary w-full text-xs">Restore</button>
      )}
    </div>
  );
}

function IngredientDetails({ item, onShot, failure, children }) {
  return (
    <div className="space-y-2 text-xs [overflow-wrap:anywhere]">
      <p className="font-medium text-port-text">{item.name}</p>
      <p>{formatFilmSize(item)}</p>
      {item.tags?.length > 0 && <p>{item.tags.join(' · ')}</p>}
      {item.rating === 'bad' && <p className="text-port-warning">
        On the cutting room floor. {item.used && 'Still used in the cut. '}Tap the thumbs down again to restore.
      </p>}
      {!item.saved && <p>Save the script to rate this take.</p>}
      {failure}
      {children}
      <div className="flex flex-wrap gap-1">
        {item.shots.map(row => (
          <button key={row.number} type="button" disabled={!onShot} className="port-btn port-btn-secondary"
            onClick={() => onShot(row.shot)}>Shot {numberOf(row)} · {row.used ? 'Used' : 'Alternate'}</button>
        ))}
      </div>
    </div>
  );
}

export default function FilmIngredientsPanel({ workId, scenes, onShot, frameAspect, currentShot, onUse }) {
  const visible = useSurfaceVisible();
  const { data, error, loading, refetch, updateData } = useSocketResource(
    async ({ signal }) => {
      const result = await getFilmIngredients(workId, { silent: true, signal });
      if (!Array.isArray(result?.items) || !Array.isArray(result.ingredientIds)) throw new Error('Invalid film ingredients response');
      return result;
    },
    {
      events: EVENTS, resourceKey: workId, enabled: visible, coalesceMs: 100,
      matchesEvent: (payload, event) => {
        if (event === 'catalog:refs-changed') return payload?.refKind === 'work' && payload.refId === workId;
        if (event === 'media-collection:changed') return !data || payload?.id === data.mediaCollectionId;
        if (event === 'catalog:identity-changed') return !data || data.ingredientIds.some(id => id === payload?.sourceId || id === payload?.survivorId);
        if (event === 'catalog:primitive-changed' || event === 'catalog:assets-changed') return !data || data.ingredientIds.includes(payload?.ingredientId);
        return payload?.workId === workId && ['body', 'meta', 'all', 'ingredients', 'take-skipped', 'spend'].includes(payload.part);
      },
    },
  );
  const mounted = useMounted();
  const writing = useRef(false);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const { state: locationState } = useLocation();
  const [params, setParams] = useSearchParams();
  const selected = params.get('ingredient');
  // Restore focus after the viewer's own focus trap returns to the opening card.
  const returnTo = useRef(null);
  const [reveal, setReveal] = useState(null);
  useEffect(() => {
    if (selected || !returnTo.current) return;
    setReveal(returnTo.current);
    returnTo.current = null;
  }, [selected]);
  const id = useId();
  const items = useMemo(() => data && filmIngredients(data.items, scenes), [data, scenes]);

  if (!visible) return null;
  if (loading) return <p role="status" className="p-3 text-xs text-port-text-muted">Loading ingredients…</p>;
  const failure = error && <ListLoadError what="ingredients" error={error} onRetry={refetch} />;
  if (!items) return failure;

  const kind = params.get('kind') || '';
  const usage = scenes ? params.get('usage') || '' : '';
  const tag = params.get('tag') || '';
  const query = params.get('q') || '';
  const projectAspect = normalizeFrame({ aspect: frameAspect }).aspect;
  const format = FORMATS.includes(params.get('format')) ? params.get('format') : '';
  const group = ingredientGroups.find(g => g.id === params.get('group')) ?? ingredientGroups[0];
  const hasFilters = Boolean(kind || usage || format || tag || query || group.id !== ingredientGroups[0].id);
  const setView = changes => setParams(prev => {
    const next = new URLSearchParams(prev);
    next.set('panel', 'ingredients');
    for (const field of ['dev', 'v', 'vs']) next.delete(field);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    return next;
  }, { replace: true, state: locationState });
  const filter = changes => setView({ ...changes, ingredient: null });
  const clearFilters = () => filter({ kind: null, usage: null, format: null, tag: null, q: null, group: null });
  const preview = item => setView({ ingredient: item?.key });
  const jumpToShot = onShot ? shot => onShot(shot, { omitParams: ['ingredient', 'panel'] }) : null;
  const tags = [...new Set(items.flatMap(item => item.tags ?? []))].sort();
  const matches = filterFilmIngredients(items, { kind, usage, query, tag, format: format === 'project' ? projectAspect : format });
  const groups = ingredientGroups.map(g => ({ ...g, count: matches.filter(g.matches).length }));
  const displayed = matches.filter(group.matches);
  const flagged = matches.filter(item => item.used && item.rating === 'bad').length;
  const picked = selected && items.find(item => item.key === selected);
  // Keep the current preview open and reversible when rating it moves it out of the group.
  const sequence = picked ? matches.filter(item => group.matches(item) || item === picked) : [];
  const index = sequence.indexOf(picked);
  const closePreview = () => {
    // If the rating removed this file from the grid, return to its successor or the last card.
    const card = index >= 0 && displayed[Math.min(index, displayed.length - 1)];
    if (card) returnTo.current = { key: card.key };
    preview(null);
  };
  const rate = async (item, rating) => {
    const { kind, filename } = item;
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setSaveError(null);
    try {
      const result = await rateFilmIngredient(workId, { kind, filename, rating }, { silent: true });
      const key = filmIngredientKey(result);
      updateData(prev => prev && ({ ...prev, items: prev.items.map(item =>
        filmIngredientKey(item) === key ? { ...item, rating: result.rating } : item) }), { reconcilePending: true });
    } catch (err) {
      if (mounted.current) setSaveError({ key: item.key, rating, error: err });
    } finally {
      writing.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const control = item => ({ value: item.rating, busy: busy || !item.saved, title: TITLES, onRate: value => rate(item, value) });
  const ratingError = item => saveError?.key === item.key
    ? <ListLoadError what="rating" verb="save" error={saveError.error} onRetry={() => rate(item, saveError.rating)} /> : null;
  const clipCount = items.filter(item => item.kind === 'video').length;
  const place = item => {
    const pos = displayed.indexOf(item);
    const neighbor = displayed[pos + 1] ?? displayed[pos - 1];
    const focus = usage === 'unused' || usage === 'unassigned' ? neighbor : item;
    if (picked) {
      returnTo.current = focus;
      preview(null);
    } else if (focus) setReveal({ key: focus.key });
    onUse(item);
  };
  const placementButton = item => <IngredientUse item={item} shot={currentShot} onUse={!busy && onUse ? place : null} />;

  return (
    <div className="h-full min-w-0 space-y-2 overflow-auto p-2 text-xs text-port-text in-data-[dock-single-column]:absolute in-data-[dock-single-column]:inset-0">
      {failure}
      {data.pendingDrafts && <ListLoadError what="every draft yet" onRetry={refetch} />}
      {data.missingVideos > 0 && <ListLoadError what={plural(data.missingVideos, 'linked video')} onRetry={refetch} />}
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="sr-only" htmlFor={`${id}-kind`}>Media type</label>
        <select className={FIELD} id={`${id}-kind`} value={kind} onChange={event => filter({ kind: event.target.value })}>
          <option value="">All media ({formatCount(items.length)})</option>
          <option value="clips">Clips ({formatCount(clipCount)})</option>
          <option value="frames">Frames ({formatCount(items.length - clipCount)})</option>
        </select>
        <label className="sr-only" htmlFor={`${id}-usage`}>Usage in open draft</label>
        <select className={FIELD} id={`${id}-usage`} disabled={!scenes} value={usage} onChange={event => filter({ usage: event.target.value })}>
          <option value="">{scenes ? 'All usage' : 'Usage pending'}</option>
          <option value="used">Used</option>
          <option value="unused">Unused</option>
          <option value="unassigned">Unassigned</option>
        </select>
        <label className="sr-only" htmlFor={`${id}-format`}>Format</label>
        <select className={FIELD} id={`${id}-format`} value={format} onChange={event => filter({ format: event.target.value })}>
          <option value="">All formats</option>
          <option value="project">Project · {projectAspect}</option>
          {FRAME_ASPECTS.map(value => <option key={value} value={value}>{value}</option>)}
          <option value="other">Other</option>
          <option value="unknown">Unknown</option>
        </select>
        {(tags.length > 0 || tag) && <>
          <label className="sr-only" htmlFor={`${id}-tag`}>Tag</label>
          <select className={FIELD} id={`${id}-tag`} value={tag} onChange={event => filter({ tag: event.target.value })}>
            <option value="">All tags</option>
            {tag && !tags.includes(tag) && <option value={tag}>{tag} (missing)</option>}
            {tags.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        </>}
        <label className="sr-only" htmlFor={`${id}-query`}>Search ingredients</label>
        <input type="search" id={`${id}-query`} value={query} placeholder="Search by name, tag or shot"
          className={`${FIELD} flex-1 basis-44`} onChange={event => filter({ q: event.target.value })} />
      </div>
      <TabPills size="xs" variant="filter" activeTab={group.id} tabs={groups} ariaLabel="Ingredient ratings"
        onChange={value => filter({ group: value })} />
      <p className="text-port-text-muted">{scenes ? 'Unused includes alternate takes. Unassigned means no shot in this draft.' : 'Usage will appear when the latest draft arrives.'} Ratings leave the cut unchanged.</p>
      {scenes && !currentShot && <p className="text-port-text-muted">Select a timed shot on the timeline to use an ingredient.</p>}
      {flagged > 0 && <p className="text-port-warning">{plural(flagged, 'item')} on the cutting room floor still in use.</p>}
      {selected && !picked && <p role="alert">Ingredient unavailable. <button type="button" className="port-btn port-btn-secondary" onClick={() => preview(null)}>Clear selection</button></p>}
      {!items.length && (data.pendingDrafts || data.missingVideos > 0) ? null : !items.length ? <p>No clips or frames yet. Add a take to a shot to start your collection.</p>
        : !displayed.length ? (
          <div className="flex flex-wrap items-center gap-2">
            <p>No ingredients match this view.</p>
            {hasFilters && (
              <button type="button" className="port-btn port-btn-secondary" onClick={clearFilters}>Clear filters</button>
            )}
          </div>
        ) : (
          <div role="list" aria-label="Film ingredients">
            <MediaHistoryGrid items={displayed} reveal={reveal} gap={8} estimateExtra={0}
              gridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,11rem),1fr))]">
              {item => <IngredientCard item={item} rating={control(item)} failure={ratingError(item)} onPreview={() => preview(item)}>
                {placementButton(item)}
              </IngredientCard>}
            </MediaHistoryGrid>
          </div>
        )}
      {picked && <MediaLightbox item={previewItem(picked)} onClose={closePreview} paneTitle="Film ingredient"
        hasPrevious={index > 0} onPrevious={() => preview(sequence[index - 1])}
        hasNext={index >= 0 && index + 1 < sequence.length} onNext={() => preview(sequence[index + 1])}
        ratingControl={control(picked)} pageActions={<IngredientDetails item={picked} onShot={jumpToShot} failure={ratingError(picked)}>
          {placementButton(picked)}
        </IngredientDetails>} />}
    </div>
  );
}
