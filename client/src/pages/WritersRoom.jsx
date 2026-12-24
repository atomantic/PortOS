import { Suspense, useEffect, useState, useCallback, useRef } from 'react';
import AddToThreadButton from '../components/threads/AddToThreadButton.jsx';
import DevelopedFromLinks from '../components/threads/DevelopedFromLinks.jsx';
import { useParams, useNavigate, useSearchParams, Link } from '../lib/router/index.js';
import { NotebookPen, PanelLeftOpen, BookOpen, ChevronUp, ChevronDown, Globe } from '../components/icons';
import PageHeader from '../components/PageHeader';
import LibraryPane from '../components/writers-room/LibraryPane';
import EmptyState from '../components/EmptyState';
import {
  listWritersRoomFolders,
  getWritersRoomWork,
} from '../services/apiWritersRoom';
import { listUniverseNames } from '../services/apiUniverseBuilder.js';
import { useLocalStorageBool } from '../hooks/useLocalStorageBool';
import useWritingLibrary from '../hooks/useWritingLibrary';
import useListResource from '../hooks/useListResource';
import useMounted from '../hooks/useMounted';
import ListLoadError from '../components/ui/ListLoadError';
import LoadFailedState from '../components/ui/LoadFailedState';
import PageLoader from '../components/PageLoader';
import { lazyWithReload } from '../lib/lazyWithReload';
import { useSocketEvent } from '../hooks/useSocketEvent';
import useRecordTitle from '../hooks/useRecordTitle.js';

const WorkEditor = lazyWithReload(() => import('../components/writers-room/WorkEditor'));
const ExercisePanel = lazyWithReload(() => import('../components/writers-room/ExercisePanel'));
const CatalogCastPanel = lazyWithReload(() => import('../components/CatalogCastPanel'));

const LIBRARY_COLLAPSED_KEY = 'wr.libraryCollapsed';

export default function WritersRoom() {
  const { workId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const incomingUniverseId = (searchParams.get('universeId') || '').trim();
  const clearIncomingUniverse = useCallback(() => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('universeId');
      return next;
    }, { replace: true });
  }, [setSearchParams]);
  const [universes, setUniverses] = useState([]);
  const universesLoadedRef = useRef(false);
  const universeNameOf = useCallback((id) => {
    if (!id) return null;
    const match = universes.find((u) => u.id === id);
    return (match?.name || '').trim() || id;
  }, [universes]);
  const fetchFolders = useCallback(() => listWritersRoomFolders({ silent: true }), []);
  const foldersResource = useListResource(fetchFolders, { retainOnRetry: true });
  const { items: folders, setItems: setFolders } = foldersResource;
  const worksPage = useWritingLibrary();
  const { items: works, setItems: setWorks, replaceFirst: refreshWorks } = worksPage;
  const [activeWork, setActiveWork] = useState(null);
  const neededUniverseId = incomingUniverseId || activeWork?.universeId || '';
  useEffect(() => {
    if (!neededUniverseId || universesLoadedRef.current) return;
    let cancelled = false;
    listUniverseNames({ silent: true })
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) {
          universesLoadedRef.current = true;
          setUniverses(rows);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [neededUniverseId]);
  // Hold the title back until the loaded work is the one in the URL so a switch never labels the new path with the old name.
  useRecordTitle(activeWork && activeWork.id === workId ? activeWork.title : null);
  const [creatingWork, setCreatingWork] = useState(null);
  const [loadingWork, setLoadingWork] = useState(false);
  const [workError, setWorkError] = useState(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [showExercise, setShowExercise] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [draftMutation, setDraftMutation] = useState(null);
  const draftMutationRef = useRef(null);
  const activeWorkRef = useRef(activeWork);
  activeWorkRef.current = activeWork;
  const editorDirtyRef = useRef(editorDirty);
  const handleEditorDirty = useCallback((dirty) => {
    editorDirtyRef.current = dirty;
    setEditorDirty(dirty);
  }, []);
  const [headerCollapsed, , toggleHeader] = useLocalStorageBool('wr.headerCollapsed', false);
  // Opening a work collapses the library on mobile and desktop. Header
  // controls have their own persisted disclosure for focused writing.
  const [libraryCollapsed, setLibraryCollapsed] = useLocalStorageBool(LIBRARY_COLLAPSED_KEY, false);
  const toggleLibrary = useCallback(() => {
    setLibraryCollapsed((prev) => !prev);
  }, [setLibraryCollapsed]);

  // Skip setState when an in-flight library or work fetch resolves after the
  // page unmounts (rapid nav across pages).
  const mountedRef = useMounted();

  // The editor and its exercise sibling both write the active draft. Admission
  // is synchronous; the state mirror only renders the pending controls. Keep
  // ownership here so dismissing the exercise panel cannot release its write.
  const beginDraftMutation = useCallback((ownerKey, kind) => {
    const current = activeWorkRef.current;
    if (draftMutationRef.current || !current || `${current.id}:${current.activeDraftVersionId || ''}` !== ownerKey) return null;
    if (kind === 'exercise' && editorDirtyRef.current) return null;
    const transaction = { ownerKey, kind };
    draftMutationRef.current = transaction;
    setDraftMutation(transaction);
    return transaction;
  }, []);
  const endDraftMutation = useCallback((transaction) => {
    if (draftMutationRef.current !== transaction) return;
    draftMutationRef.current = null;
    if (mountedRef.current) setDraftMutation(null);
  }, [mountedRef]);

  // Film, another tab or an agent can change any work; one coalesced re-read of the first library page covers a burst.
  const libraryTimer = useRef(null);
  const scheduleLibraryRefresh = useCallback(() => {
    clearTimeout(libraryTimer.current);
    libraryTimer.current = setTimeout(() => { if (mountedRef.current) refreshWorks(); }, 300);
  }, [refreshWorks, mountedRef]);
  useEffect(() => () => clearTimeout(libraryTimer.current), []);
  useSocketEvent('writers-room:work-changed', (payload) => {
    if (payload?.part !== 'take-skipped' && payload?.part !== 'analysis') scheduleLibraryRefresh();
  }, { reconcile: scheduleLibraryRefresh });

  const refreshLibrary = useCallback(() => foldersResource.retry(), [foldersResource.retry]);

  // Load the active work when the URL changes
  useEffect(() => {
    setWorkError(null);
    if (!workId) {
      setActiveWork(null);
      setLoadingWork(false);
      return;
    }
    let cancelled = false;
    setLoadingWork(true);
    getWritersRoomWork(workId, { silent: true })
      .then((work) => { if (!cancelled) setActiveWork(work); })
      .catch((err) => { if (!cancelled) { setActiveWork(null); setWorkError(err); } })
      .finally(() => { if (!cancelled) setLoadingWork(false); });
    return () => { cancelled = true; };
  }, [workId, retryNonce]);

  const selectWork = (id) => {
    if (!id) {
      navigate('/writers-room');
      return;
    }
    // Tapping a work auto-collapses the header + library so the editor gets the
    // full screen. The slim header's button re-expands when the user wants to
    // pick another work.
    setLibraryCollapsed(true);
    navigate(`/writers-room/works/${id}`);
  };

  // Whenever no work is open (initial load, after deselect, or after the active
  // work is deleted) show the library — never strand the user on a hidden
  // library with nothing to edit. When arriving with ?universeId= from Start a
  // Story, open the new-work form pre-attached to that universe.
  useEffect(() => {
    if (!workId) setLibraryCollapsed(false);
    if (!workId && incomingUniverseId) setCreatingWork((prev) => prev || 'unfiled');
  }, [workId, incomingUniverseId, setLibraryCollapsed]);

  // The library's first page is sorted by last edit, so with no work in the URL
  // open that one. Replace the entry so Back never returns to this redirect. A
  // failed or unfinished list load is not "no works", so it waits. Skip when
  // arriving with ?universeId= so the user creates a draft in that universe.
  const firstWorkId = works[0]?.id;
  useEffect(() => {
    if (workId || incomingUniverseId || !worksPage.loaded || worksPage.error || !firstWorkId) return;
    navigate(`/writers-room/works/${encodeURIComponent(firstWorkId)}`, { replace: true });
  }, [workId, incomingUniverseId, worksPage.loaded, worksPage.error, firstWorkId, navigate]);

  const handleWorkChange = (updated, patch) => {
    // Draft operations replace the owned record; metadata responses merge only
    // their canonical fields so an older manifest cannot restore saved prose.
    if (!mountedRef.current) return;
    const fields = patch?.fields && Object.fromEntries(patch.fields.map((field) => [field, updated[field]]));
    setActiveWork((current) => {
      if (current?.id !== updated.id) return current;
      if (patch?.ownerKey && `${current.id}:${current.activeDraftVersionId || ''}` !== patch.ownerKey) return current;
      return fields ? { ...current, ...fields } : updated;
    });
    // Splice the updated row into the library list (title / status / word
    // count) without refetching N manifests on every save.
    setWorks((prev) => {
      const activeDraft = (updated.drafts || []).find((d) => d.id === updated.activeDraftVersionId);
      const idx = prev.findIndex((w) => w.id === updated.id);
      const summary = (idx >= 0 && fields) || {
        id: updated.id,
        folderId: updated.folderId,
        universeId: updated.universeId ?? null,
        title: updated.title,
        kind: updated.kind,
        status: updated.status,
        activeDraftVersionId: updated.activeDraftVersionId,
        wordCount: activeDraft?.wordCount ?? 0,
        draftCount: (updated.drafts || []).length,
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      };
      const merged = idx < 0 ? summary : { ...prev[idx], ...summary };
      const others = idx < 0 ? prev : [...prev.slice(0, idx), ...prev.slice(idx + 1)];
      // Library is sorted by updatedAt desc — re-sort after the merge so a
      // freshly-saved work surfaces at the top instead of staying mid-list.
      return [merged, ...others].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    });
  };

  // Inline gridTemplateColumns is a no-op while the container is `display: flex`
  // (mobile) and takes effect once `md:grid` flips display at the breakpoint.
  // Collapsed track is 0px (not a thin rail) — the slim header's "show library"
  // button stands in for the rail.
  const libraryTrack = libraryCollapsed ? '0px' : '260px';
  const exerciseSuffix = showExercise ? ' 320px' : '';
  const desktopGridCols = `${libraryTrack} minmax(0, 1fr)${exerciseSuffix}`;

  return (
    <div className="flex flex-col h-full">
      <PageHeader
        icon={NotebookPen}
        title="Writers Room"
        actions={(
          <>
            {libraryCollapsed && (
              <button
                onClick={toggleLibrary}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-white transition-colors"
                title="Show library"
                aria-label="Show library"
              >
                <PanelLeftOpen size={16} />
              </button>
            )}
            {workId && activeWork?.id === workId && !loadingWork && !workError && (
              <AddToThreadButton kind="work" id={workId} label={activeWork.title} size="sm" />
            )}
            {workId && activeWork?.id === workId && !loadingWork && !workError && (
              editorDirty || draftMutation
                ? <span className="text-xs text-port-text-muted">Save before opening Film</span>
                : <Link to={`/film/${encodeURIComponent(workId)}`} className="inline-flex min-h-[44px] items-center text-sm text-port-accent hover:underline">Open in Film</Link>
            )}
            <Link
              to="/writers-room/guide"
              className="min-h-[44px] min-w-[44px] flex items-center justify-center gap-1 text-xs text-gray-400 hover:text-port-accent transition-colors"
              title="Writing guide: length targets & craft rules"
              aria-label="Writing guide"
            >
              <BookOpen size={14} />
              <span className="hidden sm:inline">Guide</span>
            </Link>
            {activeWork && (
              <button
                type="button"
                onClick={() => {
                  if (!headerCollapsed) setLibraryCollapsed(true);
                  toggleHeader();
                }}
                aria-expanded={!headerCollapsed}
                aria-label={headerCollapsed ? 'Expand writing header' : 'Collapse writing header'}
                title={headerCollapsed ? 'Expand writing header' : 'Collapse writing header'}
                className="shrink-0 min-h-[44px] min-w-[44px] flex items-center justify-center text-gray-400 hover:text-white"
              >
                {headerCollapsed ? <ChevronDown size={18} /> : <ChevronUp size={18} />}
              </button>
            )}
          </>
        )}
      />

      <div
        className="flex-1 flex flex-col md:grid min-h-0 transition-[grid-template-columns] duration-200"
        style={{ gridTemplateColumns: desktopGridCols }}
      >
        {libraryCollapsed ? (
          <div className="hidden md:block overflow-hidden min-w-0" />
        ) : (
          <aside className="border-b md:border-b-0 md:border-r border-port-border bg-port-card/40 px-3 py-3 overflow-y-auto max-h-64 md:max-h-none">
            {foldersResource.state === 'error' ? (
              <ListLoadError what="folders" error={foldersResource.error} onRetry={foldersResource.retry} className="mb-3" />
            ) : null}
            <LibraryPane
              folders={folders}
              works={works}
              activeWorkId={activeWork?.id}
              onSelectWork={selectWork}
              onRefresh={(change) => {
                if (change?.work) {
                  const updated = change.work;
                  const draft = updated.drafts?.find(item => item.id === updated.activeDraftVersionId);
                  setWorks(prev => [{ ...updated, wordCount: draft?.wordCount ?? 0 }, ...prev.filter(item => item.id !== updated.id)]);
                } else if (change?.deletedWorkId) {
                  setWorks(prev => prev.filter(item => item.id !== change.deletedWorkId));
                } else if (change?.folder) {
                  setFolders(prev => [...prev, change.folder]);
                } else if (change?.deletedFolderId) {
                  refreshLibrary();
                  setWorks(prev => prev.map(item => item.folderId === change.deletedFolderId ? { ...item, folderId: null } : item));
                } else { refreshLibrary(); refreshWorks(); }
              }}
              paging={worksPage}
              onCollapse={toggleLibrary}
              creatingWork={creatingWork}
              onCreatingWorkChange={setCreatingWork}
              attachedUniverseId={incomingUniverseId || null}
              attachedUniverseName={incomingUniverseId ? universeNameOf(incomingUniverseId) : null}
              onClearAttachedUniverse={clearIncomingUniverse}
            />
          </aside>
        )}

        <section aria-label="Work editor" className="min-h-0 flex flex-col flex-1">
          {loadingWork && <div className="p-6 text-sm text-gray-500">Loading work…</div>}
          {!loadingWork && !activeWork && workError && (
            <div role="status" className="flex-1 flex items-center justify-center p-8">
              {workError.status === 404 || workError.status === 400 ? (
                <EmptyState
                  icon={NotebookPen}
                  title="This work no longer exists"
                  message="The link may be stale or the work was deleted."
                  actionLabel="Back to library"
                  onAction={() => selectWork(null)}
                />
              ) : (
                <LoadFailedState
                  title="Couldn't open this work"
                  hint={workError.message}
                  onRetry={() => setRetryNonce((n) => n + 1)}
                />
              )}
            </div>
          )}
          {!loadingWork && !activeWork && !workError && !workId && worksPage.error && (
            <div role="status" className="flex-1 flex items-center justify-center p-8">
              <LoadFailedState
                title="Couldn't load your works"
                hint={worksPage.error.message}
                onRetry={worksPage.reload}
              />
            </div>
          )}
          {!loadingWork && !activeWork && !workError && !workId && incomingUniverseId && (
            <div className="flex-1 flex items-center justify-center p-8">
              <EmptyState
                icon={Globe}
                title={`New draft in ${universeNameOf(incomingUniverseId)}`}
                message="Name your new prose draft in the library panel on the left. When you promote it to the pipeline, it will link directly to this universe."
                actionLabel="Start fresh instead"
                onAction={clearIncomingUniverse}
              />
            </div>
          )}
          {!loadingWork && !activeWork && !workError && !workId && !incomingUniverseId && worksPage.loaded && !worksPage.error && works.length === 0 && (
            <div className="flex-1 flex items-center justify-center p-8">
              <EmptyState
                icon={NotebookPen}
                title="No work selected"
                message="Create a work or pick one from the library to start writing."
                actionLabel="New work"
                onAction={() => {
                  setLibraryCollapsed(false);
                  setCreatingWork('unfiled');
                }}
              />
            </div>
          )}
          {!loadingWork && activeWork && (
            <>
              <div className={headerCollapsed ? 'hidden' : 'px-3 pt-3 space-y-2'}>
                {activeWork.universeId && (
                  <div className="flex items-center gap-2 text-xs text-port-text-muted">
                    <Globe size={13} className="text-port-accent shrink-0" aria-hidden="true" />
                    <span>Universe:</span>
                    <Link
                      to={`/universes/${encodeURIComponent(activeWork.universeId)}`}
                      className="text-port-accent hover:underline font-medium"
                    >
                      {universeNameOf(activeWork.universeId)}
                    </Link>
                  </div>
                )}
                <DevelopedFromLinks kind="work" id={activeWork.id} />
                <Suspense fallback={<PageLoader />}>
                  <CatalogCastPanel
                    refKind="work"
                    refId={activeWork.id}
                    refLabel={activeWork.title || 'this work'}
                  />
                </Suspense>
              </div>
              <Suspense fallback={<PageLoader />}>
                <WorkEditor
                  work={activeWork}
                  headerCollapsed={headerCollapsed}
                  onChange={handleWorkChange}
                  onToggleExercise={() => setShowExercise((s) => !s)}
                  exerciseOpen={showExercise}
                  onDirtyChange={handleEditorDirty}
                  draftMutation={draftMutation}
                  beginDraftMutation={beginDraftMutation}
                  endDraftMutation={endDraftMutation}
                />
              </Suspense>
            </>
          )}
        </section>

        {showExercise && (
          <aside className="border-t lg:border-t-0 lg:border-l border-port-border bg-port-card/30 p-3 min-h-0 lg:overflow-y-auto">
            <Suspense fallback={<PageLoader />}>
              <ExercisePanel
                activeWork={activeWork}
                editorDirty={editorDirty}
                draftMutation={draftMutation}
                beginDraftMutation={beginDraftMutation}
                endDraftMutation={endDraftMutation}
                onWorkChange={handleWorkChange}
                onClose={() => setShowExercise(false)}
              />
            </Suspense>
          </aside>
        )}
      </div>
    </div>
  );
}
