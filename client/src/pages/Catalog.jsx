/**
 * Catalog page — index of Creative Ingredients.
 *
 * Lists every ingredient (character/place/object/idea/scene/concept) the user
 * has captured into the catalog. Type chips + Universe/Series/Tag dropdowns
 * filter the set (#1762); all filter state lives in the URL (`?type=&universe=
 * &series=&tag=&q=&view=`) so a filtered catalog is shareable + back-button-
 * safe. The flat Grid view paginates past the old 200-item cap with "Load more"
 * and keeps the number of loaded entries in `?loaded=`; a card's Back link adds
 * `?at=` so the list opens at that entry again.
 * the Albums view groups ingredients by universe with pinned "Unsorted / Raw"
 * and "Orphaned" albums. The "+ New" inline form mirrors the Pipeline
 * series-create pattern; "Ingest" links to the paste-and-extract page, and
 * "Settings" opens the catalog type and field configuration in a drawer.
 * Delete uses an armed two-click confirm (no window.confirm) and its toast has
 * Undo; "Recently deleted" (`?view=deleted`) restores later. The multi-select
 * action bar can Remix the selection into Story Builder or place it into a
 * universe/series.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Link, useNavigate, useLocation } from '../lib/router/index.js';
import { Sparkles, Plus, FileInput, Loader2, RefreshCw, X, LayoutGrid, Library, Download, Settings as SettingsIcon, Trash2 } from '../components/icons';
import Drawer from '../components/Drawer';
import PageHeader from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import PageSkeleton from '../components/ui/PageSkeleton';
import RouteTabsHeader from '../components/ui/RouteTabsHeader';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import toast from '../components/ui/Toast';
import {
  listCatalogIngredients,
  createCatalogIngredient,
  setCatalogUniverseOwner,
  deleteCatalogIngredient,
  linkCatalogIngredient,
  getCatalogStats,
  getCatalogFacets,
  rerunCatalogMigration,
  getCatalogExportUrl,
  queueSelectedCatalogIdeaReviews,
  tagCatalogIngredients,
} from '../services/apiCatalog';
import { listUniverseNames } from '../services/apiUniverseBuilder';
import useListResource from '../hooks/useListResource';
import ListLoadError from '../components/ui/ListLoadError';
import LibraryToolbar from '../components/ui/LibraryToolbar';
import { CATALOG_SORTS, CatalogTagSelect } from '../components/catalog/CatalogListControls';
import useCatalogChanges from '../components/catalog/useCatalogChanges';
import useSortParam from '../hooks/useSortParam';
import CatalogCard from '../components/catalog/CatalogCard';
import { PICTURE_GRID_CLASS } from '../components/catalog/CardCover';
import CatalogAlbumsView from '../components/catalog/CatalogAlbumsView';
import CatalogCreateForm from '../components/catalog/CatalogCreateForm';
import CatalogSelectionBar from '../components/catalog/CatalogSelectionBar';
import CatalogDeletedView from '../components/catalog/CatalogDeletedView';
import { CATALOG_RESTORED_EVENT, showCatalogDeletedToast } from '../components/catalog/catalogRestore';
import { showCatalogDeleteError } from '../components/catalog/catalogDeleteError';
import { CatalogTypesTab } from '../components/settings/CatalogTypesTab';
import { catalogReferenceRole } from '../lib/catalogTypes';
import { CATALOG_NAV_TABS } from '../lib/creativeLibraries';
import { useCatalogTypes } from '../hooks/useCatalogTypes.jsx';
import useDrawerTab from '../hooks/useDrawerTab';
import useUrlParams from '../hooks/useUrlParams';
import useCancelableDebounce from '../hooks/useCancelableDebounce';
import { formatCount } from '../lib/formatters';

// All type-derived UI (chips, badge color, inline-form primary content
// key/label, snippet fallback) flows from the merged registry (system +
// user-defined). The static built-ins are the synchronous fallback inside the
// hook, so adding a type — built-in or user — surfaces here automatically.

// Page size for the flat grid's "Load more" pagination. 60 keeps the first
// paint light while still filling a 3-column grid several rows deep; the old
// fixed `limit: 200` silently truncated installs with more ingredients.
const PAGE_SIZE = 60;
// The most entries the API returns in one request.
const MAX_REQUEST = 200;

const fetchPlaceUniverses = () => listUniverseNames({ silent: true });

// A batch holds up to 200 ideas; list only the first few titles per reason so the toast stays readable.
const MAX_LISTED_TITLES = 5;
const SKIP_LABELS = {
  'over-limit': (n) => `${n} too long to review`,
  'no-text': (n) => `${n} with no text`,
  'not-editable': (n) => `${n} not editable right now`,
  'not-found': (n) => `${n} not found`,
};

// One "N <reason>: titles" phrase per skip reason, so a skipped idea is named and explained rather than counted.
function describeSkippedIdeas(skippedIdeas = []) {
  const byReason = Map.groupBy(skippedIdeas, (idea) => idea.reason);
  return [...byReason].map(([reason, ideas]) => {
    const named = ideas.map((idea) => idea.title).filter(Boolean);
    const titles = named.slice(0, MAX_LISTED_TITLES).join(', ') + (named.length > MAX_LISTED_TITLES ? ` and ${named.length - MAX_LISTED_TITLES} more` : '');
    const label = (SKIP_LABELS[reason] ?? ((n) => `${n} skipped`))(ideas.length);
    const limit = reason === 'over-limit' ? ` (limit ${ideas[0].limit} tokens)` : '';
    return `${label}${limit}${titles ? `: ${titles}` : ''}`;
  });
}

export default function Catalog() {
  const navigate = useNavigate();
  const location = useLocation();
  // Catalog type definitions belong to this feature, so keep their settings
  // drawer deep-linkable while leaving the catalog filters in the same URL.
  const [settingsParam, setSettingsParam] = useDrawerTab('settings', null, ['1']);
  const settingsOpen = settingsParam === '1';
  const openSettings = () => setSettingsParam('1');
  const closeSettings = () => setSettingsParam(null);

  // Merged type registry (system + user-defined). `types` drives the filter
  // chips + the New-form dropdown; `getType` resolves badge/primary-content.
  const { types: TYPES, getType } = useCatalogTypes();

  // ── URL-synced filter state (linkable routes per AGENTS.md) ────────────────
  // `updateParams` merges a patch and drops keys set to '' so a cleared filter
  // leaves the URL clean; `replace` avoids history spam while typing.
  const [searchParams, updateParams] = useUrlParams();
  // Another filter is another list, which starts at the top.
  const changeFilter = (patch) => updateParams({ ...patch, loaded: '', at: '' });
  const selectedType = searchParams.get('type') || '';
  const selectedUniverse = searchParams.get('universe') || '';
  const selectedSeries = searchParams.get('series') || '';
  const selectedTag = searchParams.get('tag') || '';
  const [sort] = useSortParam(CATALOG_SORTS);
  // The default order is never sent or written to the URL.
  const sortQuery = sort === CATALOG_SORTS[0][0] ? '' : sort;
  // Source-scrap filter (#7617) — "everything extracted from this piece", set by
  // the "From the same source" link on the ingredient detail page. Orthogonal to
  // the album view: it always renders as a flat grid (a scrap's siblings aren't
  // grouped by universe), and a click-through carries the scrap's title via
  // router state for the filter banner label — a nice-to-have that a reload/
  // share loses, while the filter itself (URL-driven) survives either.
  const selectedScrap = searchParams.get('scrap') || '';
  const scrapTitle = location.state?.scrapTitle || '';
  const viewParam = searchParams.get('view');
  const view = !selectedScrap && (viewParam === 'albums' || viewParam === 'deleted') ? viewParam : 'grid';

  // Two-stage search: `searchInput` is what the user is typing; `q` is the
  // debounced value that drives the list fetch (and is mirrored to the URL).
  // Seeded from the URL once so a shared/reloaded `?q=` link restores the box.
  const [searchInput, setSearchInput] = useState(() => searchParams.get('q') || '');
  const [q, setQ] = useState(() => searchParams.get('q') || '');

  const [stats, setStats] = useState(null);
  const [facets, setFacets] = useState(null);
  const [facetsError, setFacetsError] = useState(null);

  // Grid pagination state.
  const [items, setItems] = useState([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState(null);
  const [listVersion, setListVersion] = useState(0);
  const pageGeneration = useRef(0);
  const [loadingMore, setLoadingMore] = useState(false);

  // Bump after a mutation (delete/add-to-ref/create/sync) to force the lazy
  // albums to remount and re-fetch their membership. The grid mutates its own
  // state optimistically, so it is NOT keyed on this.
  const [dataVersion, setDataVersion] = useState(0);
  // Bump to have opened albums re-read what they hold without closing.
  const [albumRevision, setAlbumRevision] = useState(0);
  const [tagging, setTagging] = useState(false);

  // Multi-select. `selectedIds` is the membership Set (drives the action-bar
  // count + card highlight); `selectedItems` keeps the full ingredient objects
  // so the "Add to universe/series" action can derive each one's ref role
  // without a re-fetch (selection can span grid + albums).
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [queueingIdeaReviews, setQueueingIdeaReviews] = useState(false);
  const [selectedItems, setSelectedItems] = useState(() => new Map());
  const [activePopover, setActivePopover] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const placeUniversesResource = useListResource(fetchPlaceUniverses, { enabled: showForm || activePopover === 'owner' || activePopover === 'membership' });
  // Inline create form.
  const [form, setForm] = useState({ type: 'character', name: '', content: '', universeId: '' });
  const [creating, setCreating] = useState(false);
  // Armed-row id for two-click delete (no window.confirm).
  const [armedId, setArmedId] = useState(null);
  // "Sync from Universes" — re-runs the bible→catalog backfill.
  const [syncing, setSyncing] = useState(false);

  // Debounce typing → q, and mirror q to the URL (replace, to avoid history
  // spam). The fetch keys on the local `q`; the URL copy is for shareability.
  // Cancelable at the same shared boundary MediaCollections uses (#8187):
  // a page that later navigates away can drop a still-pending mirror write
  // instead of letting it fire after the fact and clobber the new route.
  const [scheduleQMirror, cancelQMirror] = useCancelableDebounce();
  const urlQ = searchParams.get('q') || '';
  const mirroredQ = useRef(urlQ);
  mirroredQ.current = urlQ;
  useEffect(() => {
    scheduleQMirror(() => {
      const trimmed = searchInput.trim();
      setQ(trimmed);
      if (trimmed !== mirroredQ.current) updateParams({ q: trimmed, loaded: '', at: '' }, { replace: true });
    }, 300);
  }, [searchInput, updateParams, scheduleQMirror]);

  // Adopt an externally-changed `?q=` (Back/Forward, or an in-app link to a
  // different query while this page stays mounted) so the box + fetch never lag
  // the URL. Our own debounced write lands urlQ === q, so this is a no-op for
  // typing and only fires on a real external change.
  useEffect(() => {
    if (urlQ !== q) {
      setSearchInput(urlQ);
      setQ(urlQ);
    }
    // Keyed on urlQ only: this effect reacts to URL changes, not to our own
    // debounce writing q (which already set urlQ to match, making this a no-op).
  }, [urlQ, q]);

  const loadStats = useCallback(() => {
    getCatalogStats({ silent: true })
      .then((s) => setStats(s || null))
      .catch(() => {});
  }, []);

  const loadFacets = useCallback(() => {
    setFacetsError(null);
    getCatalogFacets({ silent: true })
      .then((f) => {
        if (!f) throw new Error('Unexpected catalog facets response');
        setFacets(f);
      })
      .catch(setFacetsError);
  }, []);

  // Build the list-query params from the active filters. The server accepts a
  // single ref filter, so series (more specific) wins over universe; type/tag/q
  // compose with it.
  const buildListParams = useCallback(() => {
    const p = {};
    if (selectedType) p.type = selectedType;
    if (selectedTag) p.tag = selectedTag;
    if (sortQuery) p.sort = sortQuery;
    if (q) p.q = q;
    if (selectedSeries) { p.refKind = 'series'; p.refId = selectedSeries; }
    else if (selectedUniverse) { p.refKind = 'universe'; p.refId = selectedUniverse; }
    if (selectedScrap) p.scrapId = selectedScrap;
    return p;
  }, [selectedType, selectedTag, sortQuery, q, selectedSeries, selectedUniverse, selectedScrap]);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
    setSelectedItems(new Map());
    setActivePopover(null);
  }, []);

  const fetchListPage = useCallback((offset, limit = PAGE_SIZE) =>
    listCatalogIngredients({ ...buildListParams(), limit, offset, silent: true })
      .then((data) => {
        if (!Array.isArray(data?.items)) throw new Error('Unexpected catalog response');
        return data.items;
      }),
  [buildListParams]);

  // A new query can reach this list before the URL has dropped the count of the old one.
  const wantedCount = useRef(PAGE_SIZE);
  wantedCount.current = q === urlQ ? Math.max(PAGE_SIZE, Number.parseInt(searchParams.get('loaded'), 10) || 0) : PAGE_SIZE;

  const loadFirstPage = () => setListVersion((version) => version + 1);

  // Set for a reload that keeps the current cards (and the reading position) on screen.
  const quietReload = useRef(false);
  // The query whose cards are on screen; a failed quiet reload of it keeps them.
  const shownQuery = useRef(null);

  // All first-page reads use the current filters, including reloads triggered
  // by a mutation that started before the user changed filters.
  useEffect(() => {
    if (view !== 'grid') return undefined;
    const generation = ++pageGeneration.current;
    const quiet = quietReload.current;
    if (!quiet) setLoading(true);
    quietReload.current = false;
    setLoadingMore(false);
    const loadList = async () => {
      const list = [];
      const count = wantedCount.current;
      for (;;) {
        const limit = Math.min(MAX_REQUEST, count - list.length);
        const page = await fetchListPage(list.length, limit);
        list.push(...page);
        const more = page.length === limit;
        if (!more || list.length >= count || generation !== pageGeneration.current) return { list, more };
      }
    };
    loadList().then(({ list, more }) => {
      if (generation !== pageGeneration.current) return;
      shownQuery.current = fetchListPage;
      setItems(list);
      setHasMore(more);
      setListError(null);
      setLoading(false);
    }).catch((error) => {
      if (generation !== pageGeneration.current) return;
      if (quiet && shownQuery.current === fetchListPage) return;
      shownQuery.current = null;
      setItems([]);
      setHasMore(false);
      setListError(error);
      clearSelection();
      setArmedId(null);
      setLoading(false);
    });
    return () => { pageGeneration.current += 1; };
  }, [view, fetchListPage, listVersion, clearSelection]);

  useEffect(() => loadStats(), [loadStats]);
  useEffect(() => loadFacets(), [loadFacets]);

  useEffect(() => {
    const onRestored = () => {
      if (view === 'grid') {
        quietReload.current = true;
        setListVersion((version) => version + 1);
      }
      loadStats();
      loadFacets();
      setDataVersion((v) => v + 1);
    };
    window.addEventListener(CATALOG_RESTORED_EVENT, onRestored);
    return () => window.removeEventListener(CATALOG_RESTORED_EVENT, onRestored);
  }, [view, loadStats, loadFacets]);

  // Re-read what is on screen, in place, after items changed here or elsewhere.
  const refreshInPlace = () => {
    if (view === 'grid') {
      quietReload.current = true;
      setListVersion((version) => version + 1);
    }
    loadStats();
    loadFacets();
    setAlbumRevision((v) => v + 1);
  };
  useCatalogChanges(refreshInPlace);

  const applyTag = async (action, tag) => {
    setActivePopover(null);
    setTagging(true);
    const result = await tagCatalogIngredients({ ids: [...selectedIds], tag, action }, { silent: true }).catch((error) => {
      toast.error(error?.message || 'Could not change tags');
      return null;
    });
    setTagging(false);
    if (!result) return;
    const tagsById = new Map(result.updated.map((item) => [item.id, item.tags]));
    const retag = (item) => (tagsById.has(item.id) ? { ...item, tags: tagsById.get(item.id) } : item);
    // Apply the response here: a changed card that lost the filtered tag leaves the grid.
    setItems((prev) => prev.map(retag).filter((item) => !selectedTag || !tagsById.has(item.id) || item.tags.includes(selectedTag)));
    setSelectedItems((prev) => new Map([...prev].map(([id, item]) => [id, retag(item)])));
    const { readOnly, full, missing } = result.skipped;
    const count = result.updated.length;
    const noun = (n) => `${formatCount(n, { fallback: '0' })} item${n === 1 ? '' : 's'}`;
    const parts = [action === 'add' ? `Added "${tag}" to ${noun(count)}` : `Removed "${tag}" from ${noun(count)}`];
    if (result.unchanged) parts.push(`${noun(result.unchanged)} needed no change`);
    if (readOnly) parts.push(`skipped ${noun(readOnly)} that ${readOnly === 1 ? 'is' : 'are'} read-only`);
    if (full) parts.push(`skipped ${noun(full)} with no room for another tag`);
    if (missing) parts.push(`${noun(missing)} no longer exist${missing === 1 ? 's' : ''}`);
    toast.success(parts.join(' · '));
    loadFacets();
    setAlbumRevision((v) => v + 1);
  };

  const loadMore = () => {
    const generation = pageGeneration.current;
    setLoadingMore(true);
    fetchListPage(items.length).then((list) => {
      if (generation !== pageGeneration.current) return;
      setItems((prev) => {
        // A create during this offset read may have shifted the returned page.
        const loadedIds = new Set(prev.map((item) => item.id));
        return [...prev, ...list.filter((item) => !loadedIds.has(item.id))];
      });
      setHasMore(list.length === PAGE_SIZE);
      updateParams({ loaded: items.length + list.length }, { replace: true });
    }).catch((error) => {
      if (generation !== pageGeneration.current) return;
      toast.error(error?.message || 'Failed to load more ingredients');
    }).finally(() => {
      if (generation === pageGeneration.current) setLoadingMore(false);
    });
  };

  const returnedTo = searchParams.get('at');
  useEffect(() => {
    if (!returnedTo || (view === 'grid' && (loading || listError))) return undefined;
    document.querySelector(`[data-ingredient-id="${CSS.escape(returnedTo)}"]`)?.scrollIntoView({ block: 'center' });
    // One frame later, so that the router has recorded the position for this history entry.
    const frame = requestAnimationFrame(() => updateParams({ at: '' }, { replace: true }));
    return () => cancelAnimationFrame(frame);
  }, [returnedTo, view, loading, listError, updateParams]);

  const totalCount = stats?.total;
  const countForType = (id) => stats?.byType ? (stats.byType[id] ?? 0) : null;

  // The honest "of N" for the grid count line. We can answer it cheaply from
  // /facets only for the single-filter cases; for combined filters or a search
  // query we don't know the total without a count round-trip, so we show just
  // "Showing X" (with a trailing + when more pages remain).
  const knownTotal = useMemo(() => {
    if (!facets) return null;
    const active = [
      selectedType && 'type', selectedUniverse && 'universe',
      selectedSeries && 'series', selectedTag && 'tag', q && 'q',
    ].filter(Boolean);
    if (active.length === 0) return facets.total;
    if (active.length > 1) return null;
    const only = active[0];
    if (only === 'type') return facets.types.find((t) => t.type === selectedType)?.count ?? null;
    if (only === 'series') return facets.series.find((s) => s.refId === selectedSeries)?.count ?? null;
    if (only === 'universe') return facets.universes.find((u) => u.refId === selectedUniverse)?.count ?? null;
    if (only === 'tag') return facets.tags.find((t) => t.tag === selectedTag)?.count ?? null;
    return null;
  }, [facets, selectedType, selectedUniverse, selectedSeries, selectedTag, q]);

  // Series options scoped to the chosen universe (decision #1: the series
  // dropdown narrows within the selected universe). With no universe chosen,
  // show all series and rely on the universe sublabel for disambiguation.
  const seriesOptions = useMemo(() => {
    const all = facets?.series || [];
    if (!selectedUniverse) return all;
    return all.filter((s) => s.universeId === selectedUniverse);
  }, [facets, selectedUniverse]);

  const hasActiveFilters = !!(selectedType || selectedUniverse || selectedSeries || selectedTag || q || selectedScrap);

  const clearFilters = () => {
    setSearchInput('');
    setQ('');
    changeFilter({ type: '', universe: '', series: '', tag: '', q: '', scrap: '' });
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    const name = form.name.trim();
    const owner = placeUniversesResource.items.find((universe) => universe.id === form.universeId);
    if (creating || !name || !owner) return;
    const universeId = owner.id;
    const generation = pageGeneration.current;
    const content = form.content.trim();
    const payload = {};
    if (content) {
      payload[getType(form.type)?.primaryContentKey || 'description'] = content;
    }
    setCreating(true);
    const created = await createCatalogIngredient({
      type: form.type,
      name,
      payload,
      tags: [],
      universeId,
    }, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Failed to create ingredient');
      return null;
    });
    setCreating(false);
    if (!created) return;
    toast.success(`Created ${form.type} "${name}"`);
    closeForm();
    // The create endpoint commits the universe membership with the ingredient.
    // Its response contains the ingredient fields, so use the submitted owner.
    const matchesUniverse = !selectedUniverse || universeId === selectedUniverse;
    const matchesType = !selectedType || created.type === selectedType;
    const matchesTag = !selectedTag || (created.tags || []).includes(selectedTag);
    if (generation !== pageGeneration.current) {
      // The list query changed during the request. Reload against its current filters.
      loadFirstPage();
    } else if (view === 'grid' && matchesUniverse && matchesType && matchesTag && !selectedSeries && !selectedScrap) {
      if (q || sort === 'name' || loading || listError) {
        // A name order places the entry somewhere the client cannot know. Search uses server-side full-text matching and ranking. A pending
        // first-page read could also overwrite a local prepend.
        loadFirstPage();
      } else {
        const card = { ...created, owningUniverse: { id: universeId, name: owner.name || '(untitled universe)' } };
        setItems((prev) => [card, ...prev.filter((item) => item.id !== card.id)]);
      }
    }
    loadStats();
    loadFacets();
    setDataVersion((v) => v + 1);
  };

  // Drop an id from both selection structures (used on delete + after a bulk
  // place + on explicit clear).
  const dropSelection = (id) => {
    setSelectedIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setSelectedItems((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  };

  // The API + side-effect half of a delete, shared by the grid and the albums.
  // Returns whether the delete succeeded so the caller can roll its own
  // optimistic list mutation back. Selection cleanup + stats/facets refresh and
  // the error toast live here so both call sites stay in sync.
  const deleteIngredientApi = async (it) => {
    const wasSelected = selectedIds.has(it.id);
    const wasItem = selectedItems.get(it.id);
    if (wasSelected) dropSelection(it.id);
    const ok = await deleteCatalogIngredient(it.id, { silent: true })
      .then(() => true)
      .catch((err) => {
        showCatalogDeleteError(err);
        // The ingredient still exists — restore it to the selection.
        if (wasSelected) {
          setSelectedIds((prev) => (prev.has(it.id) ? prev : new Set(prev).add(it.id)));
          if (wasItem) setSelectedItems((prev) => (prev.has(it.id) ? prev : new Map(prev).set(it.id, wasItem)));
        }
        return false;
      });
    if (ok) {
      showCatalogDeletedToast(it);
      loadStats();
      loadFacets();
      setDataVersion((v) => v + 1);
    }
    return ok;
  };

  // Grid delete: optimistic removal from the visible list, restored in place if
  // the API call fails.
  const confirmDelete = async (it) => {
    setArmedId(null);
    const originalIdx = items.findIndex((x) => x.id === it.id);
    setItems((prev) => prev.filter((x) => x.id !== it.id));
    const ok = await deleteIngredientApi(it);
    if (!ok) {
      setItems((prev) => {
        if (prev.some((x) => x.id === it.id)) return prev;
        const next = [...prev];
        next.splice(Math.max(0, originalIdx), 0, it);
        return next;
      });
    }
  };

  // Album delete: the album owns its own optimistic list, so it just needs the
  // success boolean from the shared API helper.
  const albumDelete = async (it) => {
    setArmedId(null);
    return deleteIngredientApi(it);
  };

  // Re-run the bible→catalog backfill to pull in canon entities not yet in the
  // catalog. `force: true` ignores the one-time marker; idempotent server-side.
  const handleSync = async () => {
    setSyncing(true);
    const result = await rerunCatalogMigration({ force: true, silent: true }).catch((err) => {
      toast.error(err?.message || 'Sync from universes failed');
      return null;
    });
    setSyncing(false);
    if (!result) return;
    const syncStats = result?.stats ?? result ?? {};
    const promoted = syncStats.promoted ?? 0;
    const errors = syncStats.errors ?? 0;
    if (errors > 0) {
      toast.error(
        `Sync hit ${errors} error${errors === 1 ? '' : 's'}` +
        `${promoted > 0 ? ` (${promoted} promoted)` : ''} — some canon items may still be missing`,
      );
    } else {
      toast.success(
        promoted > 0
          ? `Synced ${promoted} canon item${promoted === 1 ? '' : 's'} into the catalog`
          : 'Catalog already up to date with your universes',
      );
    }
    if (promoted > 0) {
      loadFirstPage();
      loadStats();
      loadFacets();
      setDataVersion((v) => v + 1);
    }
  };

  const openForm = () => {
    setForm((previous) => ({ ...previous, universeId: selectedUniverse || previous.universeId }));
    setShowForm(true);
  };

  // Cancel and the toolbar toggle only hide the form; a created entry empties it.
  const hideForm = () => setShowForm(false);
  const closeForm = () => {
    setForm((f) => ({ type: f.type, name: '', content: '', universeId: '' }));
    setShowForm(false);
  };

  // ── Multi-select ──────────────────────────────────────────────────────────
  const toggleSelect = (it) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(it.id)) next.delete(it.id);
      else next.add(it.id);
      return next;
    });
    setSelectedItems((prev) => {
      const next = new Map(prev);
      if (next.has(it.id)) next.delete(it.id);
      else next.set(it.id, it);
      return next;
    });
  };

  const selectedIdeas = [...selectedItems.values()].filter(item => item.type === 'idea');
  async function queueSelectedIdeas() {
    setQueueingIdeaReviews(true);
    try {
      const result = await queueSelectedCatalogIdeaReviews(selectedIdeas.map(item => item.id), { silent: true });
      const parts = [`Queued ${result.queued} for local Inkling`];
      if (result.alreadyCurrent) parts.push(`${result.alreadyCurrent} already current or queued`);
      parts.push(...describeSkippedIdeas(result.skippedIdeas));
      toast.success(parts.join(' · '));
    } catch (error) {
      toast.error(error.message || 'Could not queue selected ideas.');
    } finally {
      setQueueingIdeaReviews(false);
    }
  }

  // Hand the selected ids off to the chosen remix target with a GENERIC state
  // key (`remix.ingredientIds`) so any future destination reads the same shape.
  const handleRemix = (target) => {
    const ingredientIds = [...selectedIds];
    if (ingredientIds.length === 0) return;
    setActivePopover(null);
    // Drop any pending query→URL mirror write first — left free to fire
    // after this navigation, it could clobber the remix destination back to
    // this page's own list route (#8187).
    cancelQMirror();
    navigate(target.to, { state: { remix: { ingredientIds } } });
  };

  // Bulk "Add to universe/series" (Phase 5): link every selected ingredient to
  // the chosen ref, deriving each one's role from its type. Closes the
  // raw → placed loop without leaving the page.
  const handleAddToRef = async (refKind, refId, label) => {
    const list = [...selectedItems.values()];
    const settingOwner = activePopover === 'owner';
    setActivePopover(null);
    if (list.length === 0) return;
    let ok = 0;
    let fail = 0;
    let failureReason = '';
    await Promise.all(list.map((ing) =>
      (settingOwner ? setCatalogUniverseOwner(ing.id, refId, { silent: true })
        : linkCatalogIngredient(ing.id, { refKind, refId, role: catalogReferenceRole(ing.type, refKind) }, { silent: true }))
        .then(() => { ok += 1; dropSelection(ing.id); })
        .catch((error) => { fail += 1; failureReason ||= error.message; }),
    ));
    if (ok > 0) toast.success(settingOwner ? `Set ${label} as owner of ${ok} primitive${ok === 1 ? '' : 's'}` : `Added ${ok} ingredient${ok === 1 ? '' : 's'} to ${label}`);
    if (fail > 0) toast.error(`Could not update ${fail} primitive${fail === 1 ? '' : 's'}: ${failureReason}`);
    loadFacets();
    setDataVersion((v) => v + 1);
    // Placed items may no longer match a universe/series/unlinked-filtered grid.
    loadFirstPage();
  };

  // Stable so the grid's per-card render (up to PAGE_SIZE cards) doesn't
  // allocate a fresh arrow per card every render.
  const cancelArm = useCallback(() => setArmedId(null), []);

  const cardProps = {
    getType,
    selectedIds,
    onToggleSelect: toggleSelect,
    armedId,
    onArm: setArmedId,
    onCancelArm: cancelArm,
  };

  const settingsDrawer = (
    <Drawer
      open={settingsOpen}
      onClose={closeSettings}
      title="Catalog settings"
      subtitle="Configure the labels and fields used by Catalog ingredients"
      size="lg"
      closeOnEsc={false}
      closeOnBackdrop={false}
    >
      <CatalogTypesTab />
    </Drawer>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {settingsDrawer}
      {/* Toolbar wraps to its own rows on a phone because the five controls
          together need ~350px and a 320px viewport gives 288px. A label too
          long to survive that (Sync's, at `lg`; the action bar's, at `sm`)
          hides its tail and keeps the full wording in aria-label, so the
          accessible name never depends on viewport width — the visible text is
          always a prefix of it, per WCAG 2.5.3 label-in-name. The reveal
          breakpoint differs per button; only the prefix relationship is
          invariant (asserted in Catalog.test.jsx). */}
      <PageHeader
        icon={Sparkles}
        title={(
          <span className="inline-flex items-baseline gap-2">
            Catalog
            <span className="text-sm font-normal text-gray-500 whitespace-nowrap">
              {formatCount(totalCount)} ingredient{totalCount === 1 ? '' : 's'}
            </span>
          </span>
        )}
        actions={(
        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          {/* View toggle (Grid ↔ Albums), persisted in the URL. */}
          <div className="inline-flex w-full sm:w-auto rounded-lg border border-port-border overflow-hidden" role="group" aria-label="Catalog view">
            <button
              type="button"
              onClick={() => updateParams({ view: '' })}
              aria-pressed={view === 'grid'}
              className={`inline-flex flex-1 sm:flex-none items-center justify-center gap-1.5 px-3 py-2 min-h-[40px] text-sm font-medium ${view === 'grid' ? 'bg-port-accent text-port-on-accent' : 'bg-port-card text-gray-300 hover:text-white'}`}
            >
              <LayoutGrid size={16} className="shrink-0" aria-hidden="true" /> Grid
            </button>
            <button
              type="button"
              onClick={() => updateParams({ view: 'albums' })}
              aria-pressed={view === 'albums'}
              className={`inline-flex flex-1 sm:flex-none items-center justify-center gap-1.5 px-3 py-2 min-h-[40px] text-sm font-medium ${view === 'albums' ? 'bg-port-accent text-port-on-accent' : 'bg-port-card text-gray-300 hover:text-white'}`}
            >
              <Library size={16} className="shrink-0" aria-hidden="true" /> Albums
            </button>
            <button
              type="button"
              onClick={() => updateParams({ view: 'deleted', scrap: '' })}
              aria-pressed={view === 'deleted'}
              className={`inline-flex flex-1 sm:flex-none items-center justify-center gap-1.5 px-3 py-2 min-h-[40px] text-sm font-medium ${view === 'deleted' ? 'bg-port-accent text-port-on-accent' : 'bg-port-card text-gray-300 hover:text-white'}`}
            >
              <Trash2 size={16} className="shrink-0" aria-hidden="true" /> Recently deleted
            </button>
          </div>
          <button
            type="button"
            onClick={openSettings}
            aria-label="Catalog settings"
            title="Configure catalog labels and fields"
            className="inline-flex flex-1 sm:flex-none items-center justify-center gap-2 px-3 py-2 min-h-[40px] rounded-lg border border-port-border bg-port-card hover:bg-port-bg text-white text-sm font-medium"
          >
            <SettingsIcon size={16} className="shrink-0" aria-hidden="true" />
            Settings
          </button>
          <button
            type="button"
            onClick={handleSync}
            disabled={syncing}
            aria-label="Sync from Universes"
            title="Pull canon characters, places, and objects from your universes into the catalog"
            className="inline-flex flex-1 sm:flex-none items-center justify-center gap-2 px-3 py-2 min-h-[40px] rounded-lg border border-port-border bg-port-card hover:bg-port-bg text-white text-sm font-medium disabled:opacity-50"
          >
            {syncing
              ? <Loader2 size={16} className="animate-spin shrink-0" aria-hidden="true" />
              : <RefreshCw size={16} className="shrink-0" aria-hidden="true" />}
            <span className="truncate">
              {syncing ? 'Syncing…' : <>Sync<span className="hidden lg:inline"> from Universes</span></>}
            </span>
          </button>
          {(selectedSeries || selectedUniverse) && (
            <details className="relative flex-1 sm:flex-none">
              <summary
                aria-label="Export this slice"
                title="Download this universe/series slice for sharing or re-import via Ingest"
                className="inline-flex w-full items-center justify-center gap-2 px-3 py-2 min-h-[40px] rounded-lg border border-port-border bg-port-card hover:bg-port-bg text-white text-sm font-medium cursor-pointer list-none"
              >
                <Download size={16} className="shrink-0" aria-hidden="true" />
                Export
              </summary>
              <div className="absolute right-0 z-20 mt-1 min-w-[8rem] rounded-lg border border-port-border bg-port-card p-1 shadow-lg">
                {[['json', 'JSON'], ['markdown', 'Markdown'], ['yaml', 'YAML']].map(([format, label]) => (
                  <a
                    key={format}
                    href={getCatalogExportUrl(selectedSeries
                      ? { refKind: 'series', refId: selectedSeries, format }
                      : { refKind: 'universe', refId: selectedUniverse, format })}
                    download
                    className="block px-3 py-2 min-h-[40px] rounded text-sm text-white hover:bg-port-bg"
                  >
                    {label}
                  </a>
                ))}
              </div>
            </details>
          )}
          <Link
            to="/catalog/ingest"
            className="inline-flex flex-1 sm:flex-none items-center justify-center gap-2 px-3 py-2 min-h-[40px] rounded-lg border border-port-border bg-port-card hover:bg-port-bg text-white text-sm font-medium"
          >
            <FileInput size={16} className="shrink-0" aria-hidden="true" />
            Ingest
          </Link>
          <button
            type="button"
            onClick={showForm ? hideForm : openForm}
            className="port-btn port-btn-primary flex-1 sm:flex-none gap-2 min-h-[40px]"
          >
            <Plus size={16} className="shrink-0" aria-hidden="true" />
            New
          </button>
        </div>
        )}
      />
      <div className="shrink-0">
        <RouteTabsHeader tabs={CATALOG_NAV_TABS} activeTab="catalog" ariaLabel="Catalog sections" />
      </div>
      <div className="flex-1 min-h-0 overflow-auto p-4">
      <TabbedSectionOutlet label="Catalog" resetKey="catalog">
      {/* Search and filters narrow the live catalog only. */}
      {view !== 'deleted' && <>
      {/* Search sits directly under the header so the primary way to find an
          ingredient stays above the fold on a phone, ahead of the filters. */}
      <div className="mb-4">
        <LibraryToolbar searchLabel="Search catalog" query={searchInput} onQueryChange={setSearchInput} placeholder="Search by name, tag, or text…"
          sorts={CATALOG_SORTS} sort={sort} onSortChange={(value) => changeFilter({ sort: value === CATALOG_SORTS[0][0] ? '' : value })} />
      </div>

      {/* Type chips. Under `sm` they stay on one swipeable row (bleeding to the
          screen edge) instead of wrapping into 3-4 stacked rows that push the
          cards below the fold; from `sm` up they wrap as before. */}
      <div className="flex items-center gap-2 mb-4 -mx-4 px-4 overflow-x-auto scrollbar-hide touch-pan-x sm:mx-0 sm:px-0 sm:flex-wrap">
        <button
          type="button"
          onClick={() => changeFilter({ type: '' })}
          className={`pointer-coarse:min-h-11 inline-flex items-center shrink-0 whitespace-nowrap text-xs px-3 py-2 sm:py-1.5 rounded-full border ${
            selectedType === ''
              ? 'bg-port-accent border-port-accent text-port-on-accent'
              : 'border-port-border text-gray-300 hover:text-white'
          }`}
        >
          All <span className="ml-1 text-[10px]">{formatCount(totalCount)}</span>
        </button>
        {TYPES.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => changeFilter({ type: selectedType === t.id ? '' : t.id })}
            className={`pointer-coarse:min-h-11 inline-flex items-center shrink-0 whitespace-nowrap text-xs px-3 py-2 sm:py-1.5 rounded-full border ${
              selectedType === t.id
                ? 'bg-port-accent border-port-accent text-port-on-accent'
                : 'border-port-border text-gray-300 hover:text-white'
            }`}
          >
            {t.label} <span className="ml-1 text-[10px]">{formatCount(countForType(t.id))}</span>
          </button>
        ))}
      </div>

      {/* Source-scrap filter banner (#7617) — set by the "From the same source"
          link on an ingredient's detail page. Shows the title when it arrived
          via that link's router state; a reload/share still filters correctly
          (the URL owns the filter) but falls back to a generic label since the
          title didn't travel with it. */}
      {selectedScrap && (
        <div className="flex items-center justify-between gap-2 mb-4 px-3 py-2 rounded-lg border border-port-border bg-port-card text-sm text-gray-300">
          <span className="truncate">
            Filtered by source{scrapTitle ? <>: <span className="text-white font-medium">{scrapTitle}</span></> : ' scrap'}
          </span>
          <button type="button" onClick={() => changeFilter({ scrap: '' })}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center gap-1 -mr-1.5 p-1.5 text-xs text-gray-400 hover:text-white shrink-0">
            <X size={12} aria-hidden="true" /> Clear
          </button>
        </div>
      )}

      {/* Universe / Series / Tag dropdowns + Clear filters. Two columns on a
          phone (a fixed min-width would overflow a 320px viewport), free-flowing
          from `sm` up. */}
      <div className="grid grid-cols-2 gap-3 mb-6 sm:flex sm:flex-wrap sm:items-end">
        <div className="min-w-0">
          <label htmlFor="catalog-filter-universe" className="block text-[10px] uppercase tracking-wider text-gray-500 mb-1">Universe</label>
          <select
            id="catalog-filter-universe"
            value={selectedUniverse}
            // Changing universe clears a now-out-of-scope series selection.
            onChange={(e) => changeFilter({ universe: e.target.value, series: '' })}
            className="w-full sm:w-auto px-3 py-2 bg-port-card border border-port-border rounded text-white text-sm sm:min-w-[160px]"
          >
            <option value="">All universes</option>
            {(facets?.universes || []).map((u) => (
              <option key={u.refId} value={u.refId}>{u.name} ({u.count})</option>
            ))}
          </select>
        </div>
        <div className="min-w-0">
          <label htmlFor="catalog-filter-series" className="block text-[10px] uppercase tracking-wider text-gray-500 mb-1">Series</label>
          <select
            id="catalog-filter-series"
            value={selectedSeries}
            onChange={(e) => changeFilter({ series: e.target.value })}
            className="w-full sm:w-auto px-3 py-2 bg-port-card border border-port-border rounded text-white text-sm sm:min-w-[160px]"
          >
            <option value="">All series</option>
            {seriesOptions.map((s) => (
              <option key={s.refId} value={s.refId}>{s.name} ({s.count})</option>
            ))}
          </select>
        </div>
        <div className="min-w-0">
          <label htmlFor="catalog-filter-tag" className="block text-[10px] uppercase tracking-wider text-gray-500 mb-1">Tag</label>
          <CatalogTagSelect
            id="catalog-filter-tag"
            value={selectedTag}
            tags={facets?.tags}
            showCounts
            onChange={(tag) => changeFilter({ tag })}
            className="w-full sm:w-auto px-3 py-2 bg-port-card border border-port-border rounded text-white text-sm sm:min-w-[140px]"
          />
        </div>
        {hasActiveFilters && (
          <button
            type="button"
            onClick={clearFilters}
            className="inline-flex items-center justify-center self-end gap-1 px-3 py-2 min-h-[40px] rounded-lg border border-port-border text-gray-300 hover:text-white text-sm"
          >
            <X size={14} className="shrink-0" aria-hidden="true" /> Clear filters
          </button>
        )}
      </div>
      </>}

      {showForm && (
        <CatalogCreateForm
          form={form}
          setForm={setForm}
          types={TYPES}
          getType={getType}
          universesResource={placeUniversesResource}
          creating={creating}
          onCreate={handleCreate}
          onCancel={hideForm}
          onBabble={cancelQMirror}
        />
      )}

      {view === 'deleted' ? (
        <CatalogDeletedView getType={getType} />
      ) : view === 'albums' ? !facets && facetsError ? (
        <ListLoadError what="catalog albums" error={facetsError} onRetry={loadFacets} />
      ) : (
        <CatalogAlbumsView
          // Remount on a mutation OR any filter change so the lazy album loads
          // re-run against fresh data and honor the active filters.
          key={`${dataVersion}|${selectedType}|${selectedTag}|${sort}|${q}|${selectedUniverse}|${selectedSeries}`}
          facets={facets}
          filters={{ type: selectedType || undefined, tag: selectedTag || undefined, sort: sortQuery || undefined, q: q || undefined }}
          refreshToken={albumRevision}
          selectedUniverse={selectedUniverse}
          selectedSeries={selectedSeries}
          cardProps={cardProps}
          onConfirmDelete={albumDelete}
          pageSize={PAGE_SIZE}
        />
      ) : loading ? (
        <PageSkeleton header="none" label="Loading catalog" cards={6} sidebar={false} layout="grid" gridColsClass="grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6" />
      ) : listError ? (
        <ListLoadError what="catalog ingredients" error={listError} onRetry={() => {
          loadFirstPage();
          if (!stats) loadStats();
          if (!facets) loadFacets();
        }} />
      ) : items.length === 0 ? (
        <EmptyState
          icon={Sparkles}
          message={hasActiveFilters
            ? 'No ingredients match the current filter.'
            : 'Your catalog is empty. Paste a scrap on the Ingest page or create one manually.'}
          actionLabel={hasActiveFilters ? 'Clear filters' : 'Ingest'}
          onAction={hasActiveFilters ? clearFilters : undefined}
          actionTo="/catalog/ingest"
        />
      ) : (
        <>
          <div className="text-xs text-gray-500 mb-2">
            Showing {items.length}{hasMore ? '+' : ''}
            {knownTotal != null ? ` of ${knownTotal}` : ''}
          </div>
          <ul className={PICTURE_GRID_CLASS}>
            {items.map((it) => (
              <CatalogCard
                key={it.id}
                ingredient={it}
                getType={getType}
                selected={selectedIds.has(it.id)}
                selectionActive={selectedIds.size > 0}
                onToggleSelect={toggleSelect}
                armed={armedId === it.id}
                onArm={setArmedId}
                onCancelArm={cancelArm}
                onConfirmDelete={confirmDelete}
              />
            ))}
          </ul>
          {hasMore && (
            <div className="flex justify-center mt-4">
              <button
                type="button"
                onClick={loadMore}
                disabled={loadingMore}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-port-border bg-port-card hover:bg-port-bg text-white text-sm font-medium disabled:opacity-50"
              >
                {loadingMore ? <Loader2 size={14} className="animate-spin" /> : null}
                Load more
              </button>
            </div>
          )}
        </>
      )}

      {selectedIds.size > 0 && (
        <CatalogSelectionBar
          count={selectedIds.size}
          activePopover={activePopover}
          onPopoverChange={setActivePopover}
          universesResource={placeUniversesResource}
          onRemix={handleRemix}
          onPlace={handleAddToRef}
          onClear={clearSelection}
          tagging={{
            pending: tagging,
            suggestions: (facets?.tags || []).map((t) => t.tag),
            removable: [...new Set([...selectedItems.values()].flatMap((item) => item.tags || []))].sort((a, b) => a.localeCompare(b)),
            onApply: applyTag,
          }}
          ideaReviews={selectedIdeas.length ? { count: selectedIdeas.length, pending: queueingIdeaReviews, onQueue: queueSelectedIdeas } : null}
        />
      )}
      </TabbedSectionOutlet>
      </div>
    </div>
  );
}
