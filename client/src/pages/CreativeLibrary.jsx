/**
 * CreativeLibrary — the Casting, Environments and Objects pages.
 *
 * One component, three kinds: each page is a type-scoped view over the
 * catalog's character / place / object ingredients (see lib/creativeLibraries).
 * The catalog row is the single record; universes, music videos and other
 * projects link to it. Filters live in the URL so a filtered view is shareable:
 * `scope` is a universe (or the unlinked bucket) and `story` (`<kind>:<id>`)
 * narrows to one storyboard, music video, series or Film screenplay within it.
 * `tag` filters and `sort` orders, both in the server query.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from '../lib/router/index.js';
import { Drama, Mountain, Package, Plus, Loader2, Library, Import, Clapperboard, Film, BookOpen, Wand2, UserPlus, ExternalLink, ScrollText } from '../components/icons';
import PageHeader from '../components/PageHeader';
import RouteTabsHeader from '../components/ui/RouteTabsHeader';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import CardCover, { PICTURE_GRID_CLASS, useCardCover } from '../components/catalog/CardCover';
import OwnershipNote from '../components/catalog/OwnershipNote';
import CharacterCard from '../components/catalog/CharacterCard';
import CatalogImageAction from '../components/catalog/CatalogImageAction';
import StoryDraftDrawer from '../components/catalog/StoryDraftDrawer';
import { CATALOG_RESTORED_EVENT } from '../components/catalog/catalogRestore';
import CatalogFamilyPicker from '../components/catalog/CatalogFamilyPicker';
import { addFamilyItem, familyRelations, removeFamilyItem } from '../lib/catalogFamily';
import IngredientPicker from '../components/IngredientPicker';
import useCatalogCards from '../hooks/useCatalogCards';
import InfiniteScrollFooter from '../components/ui/InfiniteScrollFooter';
import toast from '../components/ui/Toast';
import { listCatalogIngredients, getCatalogFacets, createCatalogIngredient, listCatalogStories, joinCatalogStory } from '../services/apiCatalog';
import { listUniverseNames } from '../services/apiUniverseBuilder';
import useListResource from '../hooks/useListResource';
import ListLoadError from '../components/ui/ListLoadError';
import { FormField } from '../components/ui/FormField';
import LibraryToolbar, { LIBRARY_SELECT_CLASS } from '../components/ui/LibraryToolbar';
import { CATALOG_SORTS, CatalogTagSelect } from '../components/catalog/CatalogListControls';
import useCatalogChanges from '../components/catalog/useCatalogChanges';
import useSortParam from '../hooks/useSortParam';
import { useCatalogTypes } from '../hooks/useCatalogTypes.jsx';
import { usePagedCollection } from '../hooks/usePagedCollection';
import useUrlParams from '../hooks/useUrlParams';
import useCancelableDebounce from '../hooks/useCancelableDebounce';
import { libraryById, ingredientPath, usageSummary, CATALOG_NAV_TABS } from '../lib/creativeLibraries';
import { formatCount } from '../lib/formatters';
import { threadRefUrl } from '../lib/threadRefKinds';
import { VideoCastLinksDisclosure } from '../components/musicVideo/cast/VideoCastLinks.jsx';

const PAGE_SIZE = 48;
// The most entries the API returns in one request.
const MAX_REQUEST = 200;
const LIBRARY_ICONS = { casting: Drama, environments: Mountain, objects: Package };
const UNLINKED = '__unlinked';
const STORY_KINDS = {
  storyboard: { label: 'Storyboard', icon: Clapperboard },
  'music-video': { label: 'Music video', icon: Film },
  series: { label: 'Series', icon: BookOpen },
  // Only Film screenplays are listed as `work` stories.
  work: { label: 'Film', icon: ScrollText },
};
const storyKey = (story) => `${story.kind}:${story.id}`;

function parseStoryParam(value) {
  const at = value.indexOf(':');
  return at > 0 ? { kind: value.slice(0, at), id: value.slice(at + 1) } : null;
}

const sideItemClass = (active) => `w-full min-h-[36px] flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-sm ${
  active ? 'bg-port-accent/20 text-port-text' : 'text-gray-300 hover:bg-port-border/40 hover:text-white'}`;
const chipClass = (active) => `shrink-0 inline-flex items-center gap-1.5 whitespace-nowrap text-xs px-3 py-2 rounded-full border ${
  active ? 'bg-port-accent border-port-accent text-port-on-accent' : 'border-port-border text-gray-300 hover:text-white'}`;

function StoryHeader({ story, library, onDraft, onAddExisting, onLinked }) {
  const kind = STORY_KINDS[story.kind] || STORY_KINDS.storyboard;
  const Icon = kind.icon;
  const url = threadRefUrl(story.kind, story.id, { workKind: 'screenplay' });
  return (
    <section aria-label="Story" className="p-3 bg-port-card border border-port-border rounded-lg flex flex-wrap items-center gap-2">
      <Icon size={18} className="text-port-accent shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <h2 className="text-sm text-white font-medium break-words">{story.name}</h2>
        <p className="text-[11px] text-gray-500">{kind.label} · {formatCount(story.count)} {story.count === 1 ? library.singular : library.label.toLowerCase()}</p>
      </div>
      {url && (
        <Link to={url} className="inline-flex items-center gap-1 min-h-[40px] px-2 text-xs text-port-accent hover:underline">
          Open <ExternalLink size={12} aria-hidden="true" />
        </Link>
      )}
      {story.joinable ? (
        <div className="flex gap-2 w-full sm:w-auto">
          <button type="button" onClick={onAddExisting} className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3 min-h-[40px] rounded-lg border border-port-border text-sm text-gray-200 hover:text-white">
            <UserPlus size={15} aria-hidden="true" /> Add existing
          </button>
          <button type="button" onClick={onDraft} className="port-btn port-btn-tint flex-1 sm:flex-none gap-1.5 px-3 min-h-[40px] rounded-lg text-sm text-port-text">
            <Wand2 size={15} aria-hidden="true" /> New from prompt
          </button>
        </div>
      ) : null}
      {story.kind === 'music-video' && (
        <VideoCastLinksDisclosure summary={`Link the video’s ${library.label.toLowerCase()} to the catalog`}
          summaryClassName="min-h-[40px] flex items-center cursor-pointer text-xs text-port-accent"
          projectId={story.id} type={library.type} onLinked={onLinked} idPrefix="story-cast" />
      )}
    </section>
  );
}

function LibraryTile({ ingredient, to = ingredientPath(ingredient) }) {
  const name = ingredient.name || '(untitled)';
  const [cover, onCover] = useCardCover(ingredient);
  const usage = usageSummary(ingredient.usage);
  return (
    <li className="min-w-0 flex flex-col bg-port-card border border-port-border rounded-lg overflow-hidden hover:border-port-accent/60">
      <Link
        to={to}
        className="group flex flex-col flex-1 min-w-0"
      >
        <CardCover src={cover} alt={name} />
        <span className="flex flex-col gap-0.5 px-2.5 py-2 min-w-0">
          <span className="text-sm text-port-text font-medium truncate">{name}</span>
          <OwnershipNote ingredient={ingredient} className="text-[11px] break-words" />
          <span className="text-[11px] text-port-text-muted truncate">{usage || 'Not used yet'}</span>
        </span>
      </Link>
      <div className="p-2 border-t border-port-border">
        <CatalogImageAction ingredient={ingredient} onCover={onCover} />
      </div>
    </li>
  );
}

export default function CreativeLibrary({ libraryId }) {
  const library = libraryById(libraryId);
  const navigate = useNavigate();
  const { getType } = useCatalogTypes();
  const typeMeta = getType(library.type);
  const Icon = LIBRARY_ICONS[library.id] || Library;

  const [searchParams, updateParams] = useUrlParams();
  const scope = searchParams.get('scope') || '';
  const storyParam = parseStoryParam(searchParams.get('story') || '');
  const drafting = searchParams.get('create') === 'prompt';
  const urlQ = searchParams.get('q') || '';
  const tag = searchParams.get('tag') || '';
  const [sort, setSort] = useSortParam(CATALOG_SORTS);
  const [searchInput, setSearchInput] = useState(urlQ);
  const [scheduleQMirror] = useCancelableDebounce();
  useEffect(() => {
    scheduleQMirror(() => updateParams({ q: searchInput.trim() }, { replace: true }), 300);
  }, [searchInput, updateParams, scheduleQMirror]);

  const [facets, setFacets] = useState(null);
  const [facetsVersion, setFacetsVersion] = useState(0);
  useEffect(() => {
    let active = true;
    getCatalogFacets({ silent: true }).then((f) => { if (active && f) setFacets(f); }).catch(() => {});
    return () => { active = false; };
  }, [facetsVersion]);
  const totalForType = facets?.types?.find((t) => t.type === library.type)?.count;

  const fetchUniverseNames = useCallback(() => listUniverseNames({ silent: true }), []);
  const universes = useListResource(fetchUniverseNames);
  const universeNames = universes.items;

  const fetchStories = useCallback(() => listCatalogStories(library.type, { silent: true }).then((data) => (Array.isArray(data?.stories) ? data.stories : [])), [library.type]);
  const storiesResource = useListResource(fetchStories, { retainOnRetry: true });
  const stories = storiesResource.items;
  const storiesFailed = storiesResource.state === 'error';
  const scopeStories = useMemo(() => (scope && scope !== UNLINKED ? stories.filter((st) => st.universeIds.includes(scope)) : []), [stories, scope]);
  const story = storyParam && !storiesFailed
    ? stories.find((st) => st.kind === storyParam.kind && st.id === storyParam.id) || { ...storyParam, name: 'Story', count: 0, universeIds: [], joinable: false }
    : null;

  const queryKey = JSON.stringify([library.type, urlQ, tag, sort, scope, storyParam?.kind, storyParam?.id]);
  // How far the list of one query has been read, so re-reading it in place keeps every loaded row.
  const loadedRows = useRef({ key: null, count: 0 });
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const offset = cursor || 0;
    const wanted = !offset && loadedRows.current.key === queryKey ? Math.max(PAGE_SIZE, loadedRows.current.count) : PAGE_SIZE;
    const filter = storyParam ? { refKind: storyParam.kind, refId: storyParam.id }
      : scope === UNLINKED ? { unlinked: true } : scope ? { refKind: 'universe', refId: scope } : {};
    const items = [];
    let more = true;
    while (more && items.length < wanted) {
      const limit = Math.min(MAX_REQUEST, wanted - items.length);
      const data = await listCatalogIngredients({ type: library.type, q: urlQ, tag, sort: sort === CATALOG_SORTS[0][0] ? undefined : sort, ...filter, limit, offset: offset + items.length, signal, silent: true });
      const rows = Array.isArray(data?.items) ? data.items : [];
      items.push(...rows);
      more = rows.length === limit;
    }
    if (!signal?.aborted) loadedRows.current = { key: queryKey, count: offset + items.length };
    return { items, nextCursor: more ? offset + items.length : null };
  }, [queryKey]);
  const page = usePagedCollection(fetchPage);
  useCatalogChanges(() => {
    page.replaceFirst();
    setFacetsVersion((version) => version + 1);
  });
  // The Undo on a delete toast can restore an item after its record page returned here.
  const { reconcileFirst } = page;
  useEffect(() => {
    window.addEventListener(CATALOG_RESTORED_EVENT, reconcileFirst);
    return () => window.removeEventListener(CATALOG_RESTORED_EVENT, reconcileFirst);
  }, [reconcileFirst]);
  const cards = useCatalogCards(library.type === 'character' ? page.items.map(item => item.id) : [], { initial: page.items });

  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ name: '', content: '', universeId: '' });
  const [family, setFamily] = useState([]);
  const ownerChoices = universes.state === 'ready' ? universeNames : null;
  const ownerLoadError = universes.state === 'error';
  const joinStory = story?.joinable && story.universeIds.includes(form.universeId) ? story : null;
  const openForm = () => {
    if (!showForm && !form.universeId && scope && scope !== UNLINKED) setForm((f) => ({ ...f, universeId: scope }));
    setShowForm(!showForm);
  };
  const [picking, setPicking] = useState(false);
  const refreshAfterJoin = () => {
    page.reload();
    storiesResource.retry();
  };
  const addExisting = async (picked) => {
    setPicking(false);
    const items = Array.isArray(picked) ? picked : [picked];
    let joined = 0;
    for (const item of items) {
      const ok = await joinCatalogStory(story.kind, story.id, item.id, { silent: true }).then(() => true)
        .catch((err) => { toast.error(`${item.name} could not join ${story.name}: ${err?.message || 'unknown error'}`); return false; });
      if (ok) joined++;
    }
    if (joined) toast.success(`${formatCount(joined)} joined ${story.name}`);
    refreshAfterJoin();
  };
  const [creating, setCreating] = useState(false);
  const contentKey = typeMeta?.primaryContentKey || 'description';

  const handleCreate = async (e) => {
    e.preventDefault();
    const name = form.name.trim();
    if (!name || !form.universeId) return;
    const content = form.content.trim();
    setCreating(true);
    const created = await createCatalogIngredient(
      { type: library.type, name, universeId: form.universeId, payload: content ? { [contentKey]: content } : {}, tags: [],
        ...(family.length ? { relations: familyRelations(family) } : {}) },
      { silent: true },
    ).catch((err) => { toast.error(err?.message || `Failed to create ${library.singular}`); return null; });
    if (created && joinStory) {
      await joinCatalogStory(joinStory.kind, joinStory.id, created.id, { silent: true })
        .catch((err) => toast.error(`${name} was saved but could not join ${joinStory.name}: ${err?.message || 'unknown error'}`));
    }
    setCreating(false);
    if (!created) return;
    navigate(ingredientPath(created));
  };


  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        icon={Icon}
        title={(
          <span className="inline-flex items-baseline gap-2">
            {library.label}
            {totalForType != null && (
              <span className="text-sm font-normal text-gray-500 whitespace-nowrap">{formatCount(totalForType)}</span>
            )}
          </span>
        )}
        actions={(
          <div className="flex items-center gap-2">
            {library.id === 'casting' && (
              <Link
                to="/casting/import"
                aria-label="Import from music videos"
                title="Import from music videos"
                className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-lg border border-port-border bg-port-card hover:bg-port-bg text-gray-300 hover:text-white text-sm"
              >
                <Import size={16} aria-hidden="true" /> <span className="hidden sm:inline">From videos</span>
              </Link>
            )}
            <button
              type="button"
              onClick={() => updateParams({ create: 'prompt' })}
              aria-label="New from prompt"
              title="New from prompt"
              className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-lg border border-port-border bg-port-card hover:bg-port-bg text-gray-300 hover:text-white text-sm"
            >
              <Wand2 size={16} aria-hidden="true" /> <span className="hidden sm:inline">From prompt</span>
            </button>
            <button
              type="button"
              onClick={openForm}
              className="port-btn port-btn-primary gap-1.5 min-h-[40px]"
            >
              <Plus size={16} aria-hidden="true" /> New
            </button>
          </div>
        )}
      />
      <div className="shrink-0">
        <RouteTabsHeader tabs={CATALOG_NAV_TABS} activeTab={library.id} ariaLabel="Catalog sections" />
      </div>
      <div className="flex-1 min-h-0 flex">
      <TabbedSectionOutlet label={library.label} resetKey={library.id}>
      <aside aria-label="Universes and stories" className="hidden lg:flex flex-col w-60 shrink-0 border-r border-port-border overflow-auto p-2 gap-0.5">
        <p className="px-2.5 pt-1 pb-1 text-[11px] uppercase tracking-wider text-gray-500">Universes</p>
        <button type="button" aria-pressed={!scope && !storyParam} onClick={() => updateParams({ scope: '', story: '' })} className={sideItemClass(!scope && !storyParam)}>
          <span className="truncate flex-1">All</span>
          {totalForType != null && <span className="text-[11px] text-gray-500 tabular-nums">{formatCount(totalForType)}</span>}
        </button>
        {universes.state === 'error' && <ListLoadError what="universes" error={universes.error} onRetry={universes.retry} />}
        {universeNames.map((universe) => (
          <div key={universe.id}>
            <button type="button" aria-pressed={scope === universe.id && !storyParam} onClick={() => updateParams({ scope: universe.id, story: '' })}
              className={sideItemClass(scope === universe.id && !storyParam)}>
              <span className="truncate flex-1">{universe.name}</span>
            </button>
            {scope === universe.id && scopeStories.length > 0 && (
              <ul aria-label={`Stories in ${universe.name}`} className="ml-3 pl-2 border-l border-port-border my-0.5">
                {scopeStories.map((item) => {
                  const KindIcon = (STORY_KINDS[item.kind] || STORY_KINDS.storyboard).icon;
                  const active = storyParam?.kind === item.kind && storyParam?.id === item.id;
                  return (
                    <li key={storyKey(item)}>
                      <button type="button" aria-pressed={active} onClick={() => updateParams({ story: storyKey(item) })} className={sideItemClass(active)}
                        title={`${(STORY_KINDS[item.kind] || STORY_KINDS.storyboard).label}: ${item.name}`}>
                        <KindIcon size={13} className="shrink-0 text-gray-500" aria-hidden="true" />
                        <span className="truncate flex-1">{item.name}</span>
                        <span className="text-[11px] text-gray-500 tabular-nums">{formatCount(item.count)}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ))}
        <button type="button" aria-pressed={scope === UNLINKED} onClick={() => updateParams({ scope: UNLINKED, story: '' })} className={sideItemClass(scope === UNLINKED)}>
          <span className="truncate flex-1">Not in a universe</span>
        </button>
      </aside>
      <div className="flex-1 min-w-0 min-h-0 overflow-auto p-3 sm:p-4 flex flex-col gap-3">
        {showForm && (
          <form onSubmit={handleCreate} className="p-3 bg-port-card border border-port-border rounded-lg flex flex-col gap-3">
            <div className="max-w-sm">
              <FormField
                label="Owning universe & style"
                labelClassName="block text-xs uppercase tracking-wider text-gray-500 mb-1"
                error={ownerLoadError ? 'Could not load universes. Close and reopen to retry.' : undefined}
              >
                <select id="library-new-universe" value={form.universeId} required onChange={(event) => setForm((previous) => ({ ...previous, universeId: event.target.value }))}
                  className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm">
                  <option value="">Choose a universe…</option>
                  {(ownerChoices || []).map((universe) => <option key={universe.id} value={universe.id}>{universe.name}</option>)}
                </select>
              </FormField>
              {ownerChoices?.length === 0 && <Link to="/universes/new" className="text-xs text-port-accent hover:underline">Create a universe</Link>}
              {joinStory && <p className="text-xs text-gray-400">Joins {joinStory.name}.</p>}
            </div>
            <div>
              <label htmlFor="library-new-name" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">Name</label>
              <input
                id="library-new-name"
                type="text"
                value={form.name}
                maxLength={200}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm"
              />
            </div>
            <div>
              <label htmlFor="library-new-content" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">
                {typeMeta?.primaryContentLabel || 'Description'} <span className="normal-case">(optional)</span>
              </label>
              <textarea
                id="library-new-content"
                rows={3}
                value={form.content}
                onChange={(e) => setForm((f) => ({ ...f, content: e.target.value }))}
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm"
              />
            </div>
            {library.type === 'character' && <CatalogFamilyPicker items={family} selfName={form.name}
              onAdd={(kind, record) => setFamily((list) => addFamilyItem(list, kind, record))}
              onRemove={(item) => setFamily((list) => removeFamilyItem(list, item))} />}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowForm(false)} className="px-3 py-2 min-h-[40px] rounded-lg text-gray-400 hover:text-white text-sm">Cancel</button>
              <button
                type="submit"
                disabled={creating || !form.name.trim() || !form.universeId}
                className="port-btn port-btn-primary gap-2 min-h-[40px]"
              >
                {creating && <Loader2 size={14} className="animate-spin" aria-hidden="true" />} Create
              </button>
            </div>
          </form>
        )}

        <LibraryToolbar searchLabel={`Search ${library.label}`} query={searchInput} onQueryChange={setSearchInput} placeholder="Search by name, tag, or text…"
          sorts={CATALOG_SORTS} sort={sort} onSortChange={setSort}>
          <CatalogTagSelect aria-label="Tag" value={tag} tags={facets?.tags} onChange={(value) => updateParams({ tag: value })} className={LIBRARY_SELECT_CLASS} />
        </LibraryToolbar>

        <div className="lg:hidden flex flex-col gap-2">
          {universes.state === 'error' && <ListLoadError what="universes" error={universes.error} onRetry={universes.retry} />}
          <div className="flex items-center gap-2 -mx-3 px-3 overflow-x-auto scrollbar-hide touch-pan-x sm:mx-0 sm:px-0 sm:flex-wrap" role="group" aria-label="Filter by universe">
            {[{ id: '', name: 'All' }, ...universeNames, { id: UNLINKED, name: 'Not in a universe' }].map((chip) => (
              <button key={chip.id || 'all'} type="button" aria-pressed={scope === chip.id} onClick={() => updateParams({ scope: chip.id, story: '' })} className={chipClass(scope === chip.id)}>
                {chip.name}
              </button>
            ))}
          </div>
          {scopeStories.length > 0 && (
            <div className="flex items-center gap-2 -mx-3 px-3 overflow-x-auto scrollbar-hide touch-pan-x sm:mx-0 sm:px-0 sm:flex-wrap" role="group" aria-label="Filter by story">
              <button type="button" aria-pressed={!storyParam} onClick={() => updateParams({ story: '' })} className={chipClass(!storyParam)}>All stories</button>
              {scopeStories.map((item) => {
                const KindIcon = (STORY_KINDS[item.kind] || STORY_KINDS.storyboard).icon;
                const active = storyParam?.kind === item.kind && storyParam?.id === item.id;
                return (
                  <button key={storyKey(item)} type="button" aria-pressed={active} onClick={() => updateParams({ story: storyKey(item) })} className={chipClass(active)}>
                    <KindIcon size={12} aria-hidden="true" /> {item.name} <span className="tabular-nums">{formatCount(item.count)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {(storyParam || (scope && scope !== UNLINKED)) && storiesFailed && <ListLoadError what="stories" error={storiesResource.error} onRetry={storiesResource.retry} />}
        {story && <StoryHeader story={story} library={library} onDraft={() => updateParams({ create: 'prompt' })} onAddExisting={() => setPicking(true)} onLinked={refreshAfterJoin} />}

        {cards.error && <p role="alert" className="text-sm text-port-error">Could not refresh card context. <button type="button" onClick={cards.retry} className="underline">Retry cards</button></p>}
        {page.loaded && page.items.length === 0 ? (
          <div className="bg-port-card border border-port-border rounded-lg p-8 text-center text-sm text-gray-400">
            {story && !urlQ && !tag ? `No ${library.label.toLowerCase()} in ${story.name} yet.` : urlQ || tag || scope ?`No ${library.label.toLowerCase()} match this filter.` : library.empty}
          </div>
        ) : (
          <ul className={PICTURE_GRID_CLASS}>
            {page.items.map((it) => library.type === 'character'
              ? <CharacterCard key={it.id} ingredient={cards.cards[it.id] || it} onUpdated={cards.update} unavailable={!!cards.error || cards.missing.includes(it.id)} headingLevel={story ? 3 : 2}
                to={`${ingredientPath(it)}?${new URLSearchParams({ returnTo: `${library.path}${searchParams.size ? `?${searchParams}` : ''}` })}`} />
              : <LibraryTile key={it.id} ingredient={it}
                to={`${ingredientPath(it)}?${new URLSearchParams({ returnTo: `${library.path}${searchParams.size ? `?${searchParams}` : ''}` })}`} />)}
          </ul>
        )}
        <InfiniteScrollFooter hasMore={page.hasMore} loading={page.loading} error={page.error} onLoadMore={page.loadMore} />
      </div>
      </TabbedSectionOutlet>
      </div>
      <StoryDraftDrawer
        open={drafting}
        onClose={() => updateParams({ create: '' })}
        library={library}
        typeMeta={typeMeta}
        universes={universeNames}
        stories={stories}
        initialUniverseId={scope && scope !== UNLINKED ? scope : (story?.universeIds?.[0] || '')}
        initialStory={story}
        onSaved={() => { updateParams({ create: '' }); refreshAfterJoin(); }}
      />
      {story?.joinable && (
        <IngredientPicker open={picking} onClose={() => setPicking(false)} onSelect={addExisting} type={library.type} multi
          excludeIds={page.items.map((item) => item.id)} />
      )}
    </div>
  );
}
