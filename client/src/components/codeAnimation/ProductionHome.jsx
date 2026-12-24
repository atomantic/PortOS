import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from '../../lib/router/index.js';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import { useSocketSubscription } from '../../hooks/useSocketSubscription';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import {
  createFilm, importProductionFilmBundle, listCodeAnimationProjects, createCodeAnimationProject,
  getCodeAnimationBlenderStarter, importCodeAnimationPackage,
} from '../../services/apiCodeAnimation';
import { timeAgo } from '../../lib/formatters';
import { Film, FileCode2, Plus, Upload } from '../icons';
import FilePickerButton from '../ui/FilePickerButton';
import OverflowMenu from '../ui/OverflowMenu';
import Pill from '../ui/Pill';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import ProductionContainment from './ProductionContainment';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { useAnnotationMap } from '../../hooks/useMediaAnnotations';
import useRatedViewReconcile from '../../hooks/useRatedViewReconcile';
import { CREATIVE_ANNOTATION_KINDS, productionAnnotationKey } from '../../lib/creativeAnnotationKeys.js';
import CreativeRating from '../media/CreativeRating';
import RatingFilterChips from '../media/RatingFilterChips';

const PRODUCTION_RATING_KINDS = [CREATIVE_ANNOTATION_KINDS.production];

export const NEW_PACKAGE_PATH = '/code-animation/production?new=package';
const DEFAULT_FILM_SECONDS = 60;
const filmPath = id => `/code-animation/production/films/${id}/shots`;
const projectPath = item => (item.kind === 'film' ? filmPath(item.id) : `/code-animation/production/${item.id}`);

/** Names the film inline, then opens its workspace. Nothing renders and no AI is called. */
function NewFilmForm({ busy, onCreate, onCancel, ref }) {
  const [title, setTitle] = useState('');
  return <form aria-label="New film" className="flex min-w-0 flex-wrap items-end gap-2 rounded-lg border border-port-accent/50 bg-port-bg p-3"
    onSubmit={event => { event.preventDefault(); onCreate(title.trim() || 'Untitled film'); }}>
    <div className="min-w-0 flex-1 basis-56">
      <label htmlFor="new-film-title" className="mb-1 block text-xs text-port-text-muted">Film title</label>
      <input ref={ref} id="new-film-title" value={title} maxLength={200} disabled={busy} placeholder="Untitled film"
        onChange={event => setTitle(event.target.value)} className="min-h-[44px] w-full rounded border border-port-border bg-port-card px-3 py-2 text-sm" />
    </div>
    <button type="submit" className="port-btn port-btn-primary min-h-[44px]" disabled={busy}>{busy ? 'Creating…' : 'Create film'}</button>
    {onCancel && <button type="button" className="port-btn port-btn-secondary min-h-[44px]" disabled={busy} onClick={onCancel}>Cancel</button>}
    <p className="w-full text-xs text-port-text-muted">A multi-shot Blender film. Add a soundtrack and write the shots next; nothing renders until you ask.</p>
  </form>;
}

const productionKeyOf = (item) => productionAnnotationKey(item.id);

function ProjectCard({ item, ratings }) {
  const film = item.kind === 'film';
  const Icon = film ? Film : FileCode2;
  const title = item.title || (film ? 'Untitled film' : 'Untitled package');
  return <div className="min-w-0">
  <Link to={projectPath(item)} className="group flex min-w-0 items-start gap-3 rounded-lg border border-port-border bg-port-bg p-3 hover:border-port-accent">
    <Icon size={20} aria-hidden="true" className="mt-0.5 shrink-0 text-port-text-muted group-hover:text-port-accent" />
    <span className="min-w-0 flex-1">
      <span className="block truncate font-medium">{title}</span>
      <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-port-text-muted">
        <Pill size="xs" tone={film ? 'accent' : 'muted'}>{film ? 'Film' : 'Package'}</Pill>
        {!film && <span>{item.acceptedRevisionId ? 'Accepted source' : 'No accepted source'}</span>}
        <span>{timeAgo(item.updatedAt || item.createdAt)}</span>
      </span>
    </span>
  </Link>
  <div className="mt-1 flex flex-wrap items-center gap-1">
    <CreativeRating annotationKey={productionAnnotationKey(item.id)} annotations={ratings.annotations} onUpdate={ratings.updateAnnotation} label={title} />
  </div>
  </div>;
}

/**
 * The Production index: one primary action (New film), the projects as cards,
 * and the rarer starts (bundle import, package projects, the Blender starter)
 * behind Import and the overflow menu. Machine-wide Blender setup sits last.
 */
export default function ProductionHome() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const ratingParam = searchParams.get('rating');
  const ratingFilter = ratingParam === 'good' || ratingParam === 'bad' ? ratingParam : null;
  const setRatingFilter = next => {
    const params = new URLSearchParams(searchParams);
    if (next) params.set('rating', next); else params.delete('rating');
    setSearchParams(params, { replace: true });
  };
  const ratings = useAnnotationMap({ kinds: PRODUCTION_RATING_KINDS });
  // The server filters by rating, so a rated view pages through every match.
  const loadProjects = useCallback(({ cursor, signal }) => listCodeAnimationProjects({ cursor, signal, rating: ratingFilter }), [ratingFilter]);
  const projects = usePagedCollection(loadProjects);
  const rate = useRatedViewReconcile({
    filter: ratingFilter, annotations: ratings.annotations, loaded: ratings.loaded,
    keyOf: productionKeyOf, items: projects.items, setItems: projects.setItems, reconcile: projects.reconcileFirst,
    update: ratings.updateAnnotation,
  });
  const cardRatings = { annotations: ratings.annotations, updateAnnotation: rate };
  useSocketSubscription('code-animation', { onResubscribe: () => projects.refreshFirst() });
  useEffect(() => subscribeSocketEvent('code-animation:changed', event => {
    if (event?.kind === 'deleted') projects.removeItem(event.id);
    else projects.refreshFirst();
  }), [projects.refreshFirst, projects.removeItem]);
  const [act, busy] = useAsyncAction(async operation => operation());
  const [creating, setCreating] = useState(false);
  const listEmpty = projects.loaded && !projects.loading && !projects.error && projects.items.length === 0;
  const showForm = creating || (listEmpty && !ratingFilter);
  const newFilmRef = useSwapFocus(showForm);

  const newFilm = title => act(async () => {
    const film = await createFilm({ title, timeline: { durationSec: DEFAULT_FILM_SECONDS, fps: 24 } }, { silent: true });
    navigate(filmPath(film.id));
  });
  const importBundle = event => {
    const file = event.target.files?.[0];
    if (!file) return;
    return act(async () => {
      const result = await importProductionFilmBundle(file, { silent: true });
      navigate(filmPath(result.project.id));
    });
  };
  const createBlenderStarter = () => act(async () => {
    const pkg = await getCodeAnimationBlenderStarter({ silent: true });
    const created = await createCodeAnimationProject({ manifest: pkg.manifest, budgets: { timeSeconds: 14400, renderSeconds: 14000, diskBytes: 4000000000 } }, { silent: true });
    await importCodeAnimationPackage(created.id, pkg, { silent: true });
    navigate(`/code-animation/production/${created.id}`);
  });
  const moreItems = [
    { id: 'package', label: 'New package project', icon: FileCode2, to: NEW_PACKAGE_PATH },
    { id: 'starter', label: 'Painterly Blender starter', icon: Plus, onSelect: createBlenderStarter, disabled: busy },
  ];

  return <div className="space-y-4">
    <section className="min-w-0 space-y-3 rounded-xl border border-port-border bg-port-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-base font-semibold">Productions</h2>
        {!showForm && <button ref={newFilmRef} type="button" className="port-btn port-btn-primary min-h-[44px]" disabled={busy} onClick={() => setCreating(true)}>
          <Plus size={16} aria-hidden="true" /> New film
        </button>}
        <FilePickerButton accept=".zip,application/zip" disabled={busy} onChange={importBundle} ariaLabel="Import Production Film bundle"
          className="port-btn port-btn-secondary min-h-[44px]">
          <Upload size={16} aria-hidden="true" /> Import
        </FilePickerButton>
        <OverflowMenu label="More ways to start" items={moreItems} />
      </div>
      <div className="flex items-center gap-1" role="group" aria-label="Filter by rating">
        <RatingFilterChips value={ratingFilter} onChange={setRatingFilter} />
      </div>
      {showForm && <NewFilmForm ref={newFilmRef} busy={busy} onCreate={newFilm} onCancel={listEmpty ? null : () => setCreating(false)} />}
      {listEmpty && <p className="text-sm text-port-text-muted">{ratingFilter ? `No productions rated ${ratingFilter} yet.` : 'No productions yet. Start a film above, or import a film bundle.'}</p>}
      {projects.items.length > 0 && <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {projects.items.map(item => <ProjectCard key={item.id} item={item} ratings={cardRatings} />)}
      </div>}
      {(projects.hasMore || projects.error || projects.loading) && <InfiniteScrollFooter hasMore={projects.hasMore} loading={projects.loading} error={projects.error} onLoadMore={projects.loadMore} autoLoad={false} label="Load older projects" />}
    </section>
    <ProductionContainment />
  </div>;
}
