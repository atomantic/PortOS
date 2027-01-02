import { ownWrite } from '../services/socketWriteOrigin.js';
import useSingleFlight from '../hooks/useSingleFlight.js';
import { subscribeSocketEvent } from '../hooks/useSocketEvent';
import { Suspense, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from '../lib/router/index.js';
import { ClipboardCheck, Download, Plus, Film, Wand2 } from '../components/icons';
import toast from '../components/ui/Toast';
import { useConfirmDelete } from '../hooks/useConfirmDelete';
import PageHeader from '../components/PageHeader';
import PageSkeleton from '../components/ui/PageSkeleton';
import { lazyWithReload } from '../lib/lazyWithReload.js';
import Banner from '../components/ui/Banner.jsx';
import ImportedSourceTrust from '../components/musicVideo/bundle/ImportedSourceTrust.jsx';
import { BundleExportNotice, ImportedOmissions, useBundleExport } from '../components/musicVideo/bundle/BundleExport.jsx';
import { usePagedCollection } from '../hooks/usePagedCollection';
import {
  listMusicVideoProjectSummaries,
  listMusicVideoProjectVersions,
  createMusicVideoProject,
  importMusicVideoBundle,
  cloneMusicVideoProject,
  updateMusicVideoProject,
  deleteMusicVideoProject,
  getMusicVideoProject,
} from '../services/apiMusicVideo.js';
import useListResource from '../hooks/useListResource.js';
import MidiInstallModal from '../components/install/MidiInstallModal.jsx';
import MidiGatedModal from '../components/install/MidiGatedModal.jsx';
import { listTrackSummaries } from '../services/apiTracks.js';
import { developIdea } from '../services/apiBrainThreads.js';
import { trackLabel } from '../lib/trackReference.js';
import CreateProjectDrawer from '../components/musicVideo/CreateProjectDrawer.jsx';
import AutonomousStartDrawer from '../components/musicVideo/AutonomousStartDrawer.jsx';
import { automationDraftFrom, automationFromDraft } from '../lib/musicVideoAutomation.js';
import { listUniverseNames } from '../services/apiUniverseBuilder.js';
import { MUSIC_VIDEO_PAGE_ID, MUSIC_VIDEO_SCROLL_ID } from '../components/musicVideo/MusicVideoLayout.jsx';
import { distinctMusicVideoLabels, groupMusicVideoProjects, musicVideoVersionLabels } from '../lib/musicVideoProjectList.js';
import ProjectIndex from '../components/musicVideo/ProjectIndex.jsx';
import LibraryToolbar from '../components/ui/LibraryToolbar.jsx';
import useSortParam from '../hooks/useSortParam.js';
import useMusicVideoJobSlots from '../components/musicVideo/hooks/useMusicVideoJobSlots.js';
import useOpenMusicVideoProject from './useOpenMusicVideoProject.js';
import useProjectSummarySync from '../components/musicVideo/useProjectSummarySync.js';
import { resolveStageParam, compareMusicVideoProjectsNewestFirst } from '../lib/musicVideoStages.js';
import { matchesMusicVideoLibraryFilter } from '../../../server/lib/musicVideo/musicVideoSummary.js';
import useRecordTitle from '../hooks/useRecordTitle.js';
import FilePickerButton from '../components/ui/FilePickerButton';

const BUNDLE_SUPPORT_NOTE = 'Preview, not a full backup. Bundles support footage, code, and document compositions. Blender films, Eidoverse scenes and code shots are not supported; rebuildable outputs are left out. Phone clips keep the place where they were filmed, unless you leave it out when you export.';
const loadProjectWorkspace = () => import('../components/musicVideo/ProjectWorkspace.jsx');

// The open-project workspace (and, through it, every stage) is its own chunk, so
// the project list never downloads it (#16565).
const ProjectWorkspace = lazyWithReload(loadProjectWorkspace);

// Automation first: a new project defaults to autopilot with the free tools.
const emptyCreateForm = () => ({
  name: '', mode: 'autonomous', trackId: '', characterStyleId: '', universeId: '', moodBoardId: '', automation: automationDraftFrom(null),
  // An idea picked in the drawer: `{ source, title }`; `concept` starts as its text.
  idea: null, concept: '',
});

// Format project label for the header dropdown: omit trailing media type parentheticals
// like "(experimental, images)" or "(revision)" so the title remains clean.
function formatProjectPickerLabel(project, versioned) {
  if (typeof project.name !== 'string') return '';
  const name = project.name.replace(/\s*\([^)]*\)$/, '').trim();
  if (!versioned) return name;
  const version = `v${project.version || 1}`;
  // Auto-forks already have a bare version suffix; show it once in picker format.
  const title = name.endsWith(` ${version}`) ? name.slice(0, -(version.length + 1)) : name;
  return `${title} (${version})`;
}

// Stable fetcher for useListResource — the hook re-runs on identity change. Summary rows: the pickers
// and song names read only id/title/artist/duration/audio pointer, while full records (takes, lyrics,
// sketches) run ~12 KB each. A surface that needs more reads one track with useTrackRecord.
const loadTracks = () => listTrackSummaries({ silent: true });
const loadUniverses = () => listUniverseNames({ silent: true });
const MUSIC_VIDEO_STATUS_FILTERS = [['all', 'All'], ['completed', 'Completed'], ['in-progress', 'In Progress'], ['archived', 'Archive']];
const MUSIC_VIDEO_PICKER_GROUPS = [['in-progress', 'In Progress'], ['completed', 'Completed'], ['archived', 'Archived']];
// Values match the server's summary `sort`; 'updated' is the library default and is never written to the URL.
const MUSIC_VIDEO_SORTS = [['updated', 'Last updated'], ['name', 'Name'], ['created', 'Created']];

export default function MusicVideo() {
  // Deep-linkable project selection: the selected project lives in the URL
  // (/music-video/:projectId) rather than local state, so a project's
  // scene board is directly shareable/bookmarkable and reachable from the
  // media job-completion hooks. selectProject() navigates; the browser URL is
  // the single source of truth for "which project is open".
  // The open stage is `/music-video/:projectId/:stage` (Setup, Cast & Sets,
  // Board, Produce, Compose, Review); a missing or unknown stage opens the
  // stage the project was in. A development artifact opens from its own deep
  // link (/music-video/:projectId/:stage/dev/:artifactId, or the older
  // /music-video/:projectId/dev/:artifactId), the version from `?v=`.
  const { projectId: routeProjectId, artifactId: routeArtifactId, stage: routeStage, sceneId: routeSceneId } = useParams();
  // Start loading the workspace chunk alongside the single-project GET when
  // opening a project directly instead of waiting for the response first.
  useEffect(() => {
    if (routeProjectId) loadProjectWorkspace().catch(() => {});
  }, [routeProjectId]);
  const [searchParams, setSearchParams] = useSearchParams();
  const newParam = searchParams.get('new');
  const createOpen = newParam === 'project';
  const autonomousOpen = newParam === 'autonomous';
  const setCreateOpen = (open) => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    if (open) next.set('new', 'project'); else next.delete('new');
    return next;
  });
  const setAutonomousOpen = (open) => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    if (open) next.set('new', 'autonomous'); else next.delete('new');
    return next;
  });
  const navigate = useNavigate();
  // The index and picker read bounded summaries; an open project is its own
  // single-record fetch (#10169), so neither load can fail the other.
  const [selectedProject, setSelectedProject] = useState(null);
  const [bundleImporting, setBundleImporting] = useState(false);
  const [bundleImportError, setBundleImportError] = useState(null);
  // The last failed/absent read of the open project, keyed by id so it never
  // outlives a navigation; it stays up during a retry and clears on success.
  const [selectedFault, setSelectedFault] = useState(null);
  const [selectedFetching, setSelectedFetching] = useState(false);
  const [selectedReload, setSelectedReload] = useState(0);
  // The id whose single-record fetch is in flight, so a patch that lands for
  // it mid-flight (a job finishing) can refetch instead of being folded into a
  // response that may predate it.
  const fetchingIdRef = useRef(null);
  // The music library the pickers read. A failed read is shown as such, with
  // Retry, never as an empty library; an import appends to it locally.
  const trackLibrary = useListResource(loadTracks);
  const { items: tracks, setItems: setTracks } = trackLibrary;
  // Imports can complete before the library read; replace that pre-import read.
  const onTrackImported = (track) => {
    if (trackLibrary.state !== 'ready') trackLibrary.retry();
    else setTracks((prev) => [...prev.filter((item) => item.id !== track.id), track]);
  };
  const universeResource = useListResource(loadUniverses);
  const universes = universeResource.items;
  // id → name for the library cards; null until the universe list is ready so an unloaded list is not read as a missing universe.
  const universeNames = useMemo(() => (universeResource.state === 'ready' ? new Map(universes.map((u) => [u.id, u.name])) : null), [universeResource.state, universes]);
  // A project-less stage URL (/music-video/board, from the nav manifest) names a stage, not a project:
  // treat it as the index until the summaries resolve, then redirect to the newest project at that stage.
  const stageOnlyParam = !routeStage && !routeSceneId && !routeArtifactId ? resolveStageParam(routeProjectId) : null;
  const selectedId = stageOnlyParam ? null : (routeProjectId || null);
  const bundle = useBundleExport(selectedId);
  // Summaries load for the index, or once the header picker is used on a deep link;
  // once wanted they stay loaded (disabling the hook would reset its items).
  const [summariesWanted, setSummariesWanted] = useState(false);
  // The status filter lives in the URL (?status=) so it survives a reload; absent means in-progress.
  const requestedStatus = searchParams.get('status');
  const statusFilter = MUSIC_VIDEO_STATUS_FILTERS.some(([value]) => value === requestedStatus) ? requestedStatus : 'in-progress';
  const setStatusFilter = (value) => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    if (value === 'in-progress') next.delete('status'); else next.set('status', value);
    return next;
  }, { replace: true });
  // The sort lives in the URL (?sort=) too; absent means last updated, the library's default.
  const [sort, setSort] = useSortParam(MUSIC_VIDEO_SORTS);
  // The name query is searched server-side before paging; typing debounces so each keystroke is not a request.
  const nameQuery = searchParams.get('q') || '';
  const trimmedQuery = nameQuery.trim();
  const [serverQuery, setServerQuery] = useState(trimmedQuery);
  useEffect(() => {
    const timer = setTimeout(() => setServerQuery(trimmedQuery), 250);
    return () => clearTimeout(timer);
  }, [trimmedQuery]);
  const fetchSummariesPage = useCallback(
    ({ cursor, signal }) => listMusicVideoProjectSummaries({ cursor, limit: 30, ...(stageOnlyParam ? { statusFilter: 'all' } : {}) }, { signal, silent: true }),
    [stageOnlyParam],
  );
  const summaries = usePagedCollection(fetchSummariesPage, { enabled: summariesWanted || !!stageOnlyParam });
  // A native select cannot page via scrolling. Load the remaining bounded
  // summary pages only once the picker is used, not on a deep link or index load.
  const { loaded: pickerLoaded, loading: pickerLoading, nextCursor: pickerCursor, error: pickerError, loadMore: loadPickerPage } = summaries;
  useEffect(() => {
    if (summariesWanted && !stageOnlyParam && pickerLoaded && pickerCursor != null && !pickerLoading && !pickerError) void loadPickerPage();
  }, [summariesWanted, stageOnlyParam, pickerLoaded, pickerCursor, pickerLoading, pickerError, loadPickerPage]);
  const fetchIndexPage = useCallback(
    ({ cursor, signal }) => listMusicVideoProjectSummaries({ cursor, limit: 30, statusFilter, q: serverQuery || undefined, sort }, { signal, silent: true }),
    [statusFilter, serverQuery, sort],
  );
  const indexSummaries = usePagedCollection(fetchIndexPage, { enabled: !selectedId && !stageOnlyParam });
  // Same stickiness for the list: the banner outlives the retry that clears `summaries.error`.
  const [listError, setListError] = useState(null);
  useEffect(() => {
    if (indexSummaries.error) setListError(indexSummaries.error.message || 'Failed to load music video projects');
    else if (indexSummaries.loaded) setListError(null);
  }, [indexSummaries.error, indexSummaries.loaded]);
  const selectedLoaded = selectedProject?.id === selectedId;
  const fault = selectedFault?.id === selectedId ? selectedFault : null;
  const loading = selectedId ? !selectedLoaded && (selectedFetching || !fault) : (stageOnlyParam ? (summaries.loading || !summaries.loaded) && !summaries.error : !indexSummaries.loaded && !indexSummaries.error);
  const projectsError = selectedId ? (fault?.notFound ? null : fault?.message) : stageOnlyParam ? summaries.error?.message
    : !indexSummaries.loaded ? (indexSummaries.error?.message || listError) : null;

  const {
    replaceProject, mergeFetchedProject, reloadOpenProject, applyEdit, resetApplied, unsavedSceneFields, takesRef,
  } = useOpenMusicVideoProject({ selectedId, selectedProject, setSelectedProject, summaries });

  useEffect(() => {
    if (!selectedId) return undefined;
    let cancelled = false;
    setSelectedFetching(true);
    fetchingIdRef.current = selectedId;
    getMusicVideoProject(selectedId, { silent: true })
      .then((project) => {
        if (cancelled) return;
        setSelectedFault(project ? null : { id: selectedId, notFound: true });
        if (project) {
          resetApplied(project);
          setSelectedProject(project);
        }
      })
      .catch((err) => {
        if (!cancelled) setSelectedFault({ id: selectedId, notFound: err?.status === 404, message: err?.message || 'Failed to load music video project' });
      })
      .finally(() => {
        if (cancelled) return;
        fetchingIdRef.current = null;
        setSelectedFetching(false);
      });
    return () => { cancelled = true; };
  }, [selectedId, selectedReload]);

  const loadProjects = selectedId
    ? () => setSelectedReload((n) => n + 1)
    : () => { const collection = stageOnlyParam ? summaries : indexSummaries; if (!collection.loading) collection.reload(); };
  const selected = selectedLoaded ? selectedProject : null;
  useRecordTitle(selected?.name);
  const selectedRoot = selected ? selected.rootProjectId || selected.id : null;
  // Keep the request identity through the brief gap between the cached record
  // and its URL changing on a fork. Only the selected root may display results.
  const versionRequestRoot = selectedId && selectedProject ? selectedProject.rootProjectId || selectedProject.id : null;
  const loadVersions = useCallback(() => listMusicVideoProjectVersions(versionRequestRoot, { silent: true }), [versionRequestRoot]);
  const versionFamily = useListResource(loadVersions, { enabled: !!versionRequestRoot, retainOnRetry: true });

  const { retry: retryVersions, setItems: setFamilyVersions } = versionFamily;

  const [cloningId, setCloningId] = useState(null);
  const cloning = !!cloningId;
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState(emptyCreateForm);

  const handleRename = () => {
    if (!selected) return;
    setRenameDraft(selected.name || '');
    setRenamingId(selected.id);
  };
  const commitRename = useSingleFlight(() => {
    const name = renameDraft.trim();
    if (!selected || !name || name === selected.name) { setRenamingId(null); return; }
    const projectId = selected.id;
    return updateMusicVideoProject(projectId, { name }, ownWrite({ silent: false }))
      .then((saved) => { patchProject(projectId, { name: saved?.name ?? name, updatedAt: saved?.updatedAt }); setRenamingId((id) => id === projectId ? null : id); })
      .catch(() => {});
  }, () => selected?.id);
  // Holds the id being renamed so the form closes itself when another project opens.
  const [renamingId, setRenamingId] = useState(null);
  const renaming = !!selected && renamingId === selected.id;
  const [renameDraft, setRenameDraft] = useState('');
  const renameForm = renaming ? (
    <form
      onSubmit={(e) => { e.preventDefault(); commitRename(); }}
      className="flex min-w-0 flex-wrap items-center gap-2"
    >
      <label htmlFor="mv-rename-input" className="sr-only">Project title</label>
      <input
        id="mv-rename-input"
        autoFocus
        value={renameDraft}
        maxLength={120}
        onChange={(e) => setRenameDraft(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') setRenamingId(null); }}
        className="min-w-0 flex-1 basis-48 sm:max-w-md bg-port-bg border border-port-border rounded px-2 py-1.5 text-base sm:text-sm"
      />
      <button type="submit" disabled={!renameDraft.trim()} className="port-btn port-btn-primary min-h-[44px] pointer-fine:sm:min-h-0">Save</button>
      <button type="button" onClick={() => setRenamingId(null)} className="rounded border border-port-border px-3 py-1.5 text-sm min-h-[44px] pointer-fine:sm:min-h-0">Cancel</button>
    </form>
  ) : null;
  // Open a project the page just received whole (created, forked, started).
  const openProject = (proj) => {
    summaries.setItems((prev) => [proj, ...prev.filter((p) => p.id !== proj.id)]);
    setSelectedProject(proj);
    if (selectedRoot && (proj.rootProjectId || proj.id) === selectedRoot) retryVersions();
  };
  // Preserve newest-first ordering for stage-only navigation and version grouping; the picker sorts its own labels.
  const sortedProjects = useMemo(() => {
    const pickerItems = !summaries.loaded && !stageOnlyParam ? indexSummaries.items : summaries.items;
    const byId = new Map(pickerItems.map((p) => [p.id, p]));
    for (const version of versionFamily.items) {
      if ((version.rootProjectId || version.id) === selectedRoot && !byId.has(version.id)) byId.set(version.id, version);
    }
    if (selected) byId.set(selected.id, selected);
    return [...byId.values()].sort(compareMusicVideoProjectsNewestFirst);
  }, [selected, summaries.items, summaries.loaded, indexSummaries.items, stageOnlyParam, versionFamily.items, selectedRoot]);
  const versionGroups = useMemo(() => groupMusicVideoProjects(sortedProjects), [sortedProjects]);
  const projectPickerLabels = useMemo(() => {
    const versionedRoots = new Set(versionGroups.filter(({ versions }) => versions.length > 1).map(({ rootId }) => rootId));
    return distinctMusicVideoLabels(sortedProjects, (project) =>
      formatProjectPickerLabel(project, Number.isInteger(project.version) || versionedRoots.has(project.rootProjectId || project.id)));
  }, [sortedProjects, versionGroups]);
  const pickerGroups = useMemo(() => MUSIC_VIDEO_PICKER_GROUPS.map(([status, label]) => ({
    status, label,
    // Archived projects open from the library; one that is already open stays listed so the picker can name it.
    projects: sortedProjects.filter(project => matchesMusicVideoLibraryFilter(project, status)
      && (status !== 'archived' || project.id === selectedId))
      .sort((a, b) => projectPickerLabels.get(a.id).localeCompare(projectPickerLabels.get(b.id), undefined, { sensitivity: 'base', numeric: true })
        || a.id.localeCompare(b.id)),
  })).filter(group => group.projects.length > 0), [sortedProjects, projectPickerLabels, selectedId]);
  const selectedVersions = versionGroups.find(({ rootId }) => rootId === selectedRoot)?.versions ?? [];
  const versionLabels = musicVideoVersionLabels(selectedVersions);
  useEffect(() => {
    if (!stageOnlyParam || !summaries.loaded || summaries.error) return;
    const newest = sortedProjects.find(project => project.libraryArchived !== true);
    navigate(newest ? `/music-video/${encodeURIComponent(newest.id)}/${stageOnlyParam}` : "/music-video", { replace: true });
  }, [stageOnlyParam, summaries.loaded, summaries.error, sortedProjects, navigate]);
  // Functional merges keyed on the captured projectId/sceneId so an async result
  // that resolves after the user edited the board can't clobber those edits with
  // a stale project snapshot. `patch` may be a function of the current record
  // when the merge has to read a field it is also writing.
  const patchProject = (projectId, patch) => {
    const apply = (project) => ({ ...project, ...(typeof patch === 'function' ? patch(project) : patch) });
    // The picker and index show a project's name/status/recency, so keep those current.
    summaries.setItems((prev) => prev.map((p) => {
      if (p.id !== projectId) return p;
      const { name, status, updatedAt } = apply(p);
      return { ...p, name, status, updatedAt };
    }));
    setSelectedProject((prev) => (prev?.id === projectId ? apply(prev) : prev));
    // A project that isn't open (a render finished after the user navigated
    // away) reads the server's record when it is next fetched. One that is
    // being fetched right now may get a response computed before this patch
    // was persisted, so fetch it again.
    if (fetchingIdRef.current === projectId) setSelectedReload((n) => n + 1);
  };
  // `patch` may be a function of the scene as it stands, for a change built on its latest take list.
  const patchScene = (projectId, sceneId, patch) => patchProject(projectId, (project) => ({
    scenes: (project.scenes || []).map((s) => (s.sceneId === sceneId ? { ...s, ...(typeof patch === 'function' ? patch(s) : patch) } : s)),
  }));

  const {
    youtube, separation, lyricAlign, midi, renderJob, videoSettings, publishing, analyzing, prepareSong, handleAnalyze,
  } = useMusicVideoJobSlots({
    routeProjectId,
    navigate,
    selected,
    selectedId,
    onTrackImported,
    onCreateComplete: (track) => setForm((f) => ({
      ...f,
      trackId: track.id,
      ...(!f.name || tracks.some((t) => t.title === f.name) ? { name: track.title || '' } : {}),
    })),
    replaceProject,
    patchProject,
  });

  // Index: name filter lives in the URL (?q=); the picked fork version per root
  // outlives opening a project; cards patch in place from run events.
  const setNameQuery = (value) => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    if (value) next.set('q', value); else next.delete('q');
    return next;
  }, { replace: true });
  // Once the index has rendered, a reload (new name or status filter) keeps it mounted so the search box keeps focus.
  const indexShown = useRef(false);
  useEffect(() => { if (indexSummaries.loaded) indexShown.current = true; }, [indexSummaries.loaded]);
  const nameMatches = (project) => !serverQuery || String(project.name || '').toLowerCase().includes(serverQuery.toLowerCase());
  const [pickedVersion, setPickedVersion] = useState({}); // rootId -> project id
  const indexRef = useRef(indexSummaries);
  indexRef.current = indexSummaries;
  useEffect(() => {
    const onRunEvent = (data) => {
      if (!data?.project?.id) return;
      replaceProject(data.project);
      if (selectedId || stageOnlyParam) return;
      // Run payloads omit read-time Blender state; the index reads the presented record.
      if (statusFilter !== 'all') return;
      const index = indexRef.current;
      const previous = index.items.find((p) => p.id === data.project.id);
      if (!previous) return;
      if (!nameMatches(data.project) || !matchesMusicVideoLibraryFilter(data.project, statusFilter)) {
        index.setItems((items) => items.filter((p) => p.id !== data.project.id));
        index.reconcileFirst();
      }
      else index.setItems((items) => items.map((p) => p.id === data.project.id ? data.project : p));
    };
    const events = ['music-video:autonomous', 'music-video:production'];
    const unsubscribeRuns = events.map(event => subscribeSocketEvent(event, onRunEvent));
    // A paid render landed in a project's spend ledger, or an adjustment changed it.
    const onRenderSpend = ({ projectId, renderSpend }) => {
      if (projectId && renderSpend) setSelectedProject((prev) => (prev?.id === projectId ? { ...prev, renderSpend } : prev));
    };
    const stopRenderSpend = subscribeSocketEvent('music-video:render-spend', onRenderSpend);
    return () => {
      unsubscribeRuns.forEach(stop => stop());
      stopRenderSpend();
    };
  }, [selectedId, stageOnlyParam, statusFilter, serverQuery]);

  // The index and the header picker share `summaries`. The open-project listener
  // above ignores every other id, and the first page is newest-created-first, so
  // a blanket refresh cannot update an older card or drop a deleted one.
  useProjectSummarySync({ summaries, selectedId, enabled: summariesWanted });
  const catalogSync = useProjectSummarySync({ summaries: indexSummaries, selectedId, enabled: !selectedId && !stageOnlyParam, statusFilter, matches: nameMatches });

  // `youtube.editJob` is one shared job slot for the whole detail view (not
  // per-project) — switching the selected project while it has an import in
  // flight would silently orphan that job's SSE subscription (the finished
  // track would land in the library but never get attached, since the
  // completion handler's onComplete never fires for a target nobody is
  // listening for anymore) and misattribute its progress UI to whichever
  // project is now selected. Block switching until that import settles. (The
  // hook re-asserts the same invariant against URL-driven navigation.)
  const selectProject = (id, stage = null, { clearNew = false } = {}) => {
    if (youtube.editJob.active && id !== selectedId) {
      toast.error(youtube.switchBlockedMessage);
      return;
    }
    if (id && !selectedId) setSummariesWanted(true);
    const nextSearch = new URLSearchParams(searchParams);
    if (clearNew) nextSearch.delete('new');
    const path = id ? `/music-video/${id}${stage ? `/${stage}` : ''}` : '/music-video';
    // Replace the submitted drawer's entry so Back returns to the index.
    navigate({ pathname: path, search: nextSearch.toString() }, { replace: clearNew });
  };

  const trackName = useCallback((id) => trackLabel(tracks, trackLibrary.state, id), [tracks, trackLibrary.state]);
  const trackExists = useCallback((id) => tracks.some((t) => t.id === id), [tracks]);

  const handleCreate = useSingleFlight(() => {
    if (!form.name.trim()) return;
    // An audio import in flight hasn't set form.trackId yet — creating now
    // would make a track-less project, and the import's later completion
    // would only fill in the (already-reset) form's trackId instead of
    // attaching to the project the user just created.
    if (youtube.createJob.active) {
      toast.error('Finish or cancel the in-progress audio import before creating the project');
      return;
    }
    setCreating(true);
    // Only the ids go up: the server snapshots the universe/board style and track metadata into the concept.
    return createMusicVideoProject({
      name: form.name.trim(),
      mediaMode: form.mediaMode || 'code-images-video',
      mode: form.mode,
      trackId: form.trackId || null,
      concept: { universeId: form.universeId || null, ...(form.characterStyleId ? { characterStyleId: form.characterStyleId } : {}), ...(form.idea && form.concept.trim() ? { prompt: form.concept.trim() } : {}) },
      ...(form.moodBoardId ? { visualSpec: { moodBoardId: form.moodBoardId } } : {}),
      ...(form.mode === 'autonomous' ? { automation: automationFromDraft(form.automation) } : {}),
    }, { silent: true })
      .then((proj) => {
        openProject(proj);
        selectProject(proj.id, null, { clearNew: true });
        setForm(emptyCreateForm());
        toast.success('Project created');
        if (proj.trackId) prepareSong(proj.id);
        // The project page shows "Developed from" when the link lands; a failed link reports itself.
        if (form.idea) developIdea(form.idea.source, 'music-video', { targetId: proj.id }).catch(() => {});
      })
      .catch((err) => toast.error(err?.message || 'Failed to create project'))
      .finally(() => setCreating(false));
  });

  const pendingDeletes = useRef(new Set());
  const [removingIds, setRemovingIds] = useState(() => new Set());
  const { isConfirming: isConfirmingDelete, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const handleDeleteRequest = (id) => {
    if (youtube.editJob.active && id === selectedId) {
      toast.error('Finish or cancel the in-progress audio import before deleting this project');
      return;
    }
    requestDelete(id);
  };

  const handleDelete = (id) => {
    // Same hazard selectProject guards against: deleting the project an
    // in-flight edit-surface import targets would still finish server-side
    // and try to PATCH a now-deleted project.
    if (youtube.editJob.active && id === selectedId) {
      toast.error('Finish or cancel the in-progress audio import before deleting this project');
      return;
    }
    if (pendingDeletes.current.has(id)) return;
    pendingDeletes.current.add(id);
    deleteMusicVideoProject(id, { silent: true })
      .then(() => {
        // From the index the card collapses first and leaves on exit; the
        // workspace navigates away, so nothing is left to animate there.
        if (selectedId === id) finishRemoval(id);
        else setRemovingIds((prev) => new Set([...prev, id]));
      })
      .catch((err) => {
        pendingDeletes.current.delete(id);
        toast.error(err?.message || 'Failed to delete project');
      });
  };

  const finishRemoval = (id) => {
    pendingDeletes.current.delete(id);
    setRemovingIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    summaries.setItems((prev) => prev.filter((p) => p.id !== id));
    indexSummaries.setItems((prev) => prev.filter((p) => p.id !== id));
    setFamilyVersions((prev) => prev.filter((p) => p.id !== id));
    indexSummaries.reconcileFirst();
    if (selectedId === id) navigate('/music-video');
  };

  // The workspace's Project settings drawer and the index cards share one confirm flow.
  const deletion = {
    isConfirming: isConfirmingDelete,
    request: handleDeleteRequest,
    confirm: (id) => confirmDelete(() => handleDelete(id)),
    cancel: cancelDelete,
    isRemoving: (id) => removingIds.has(id),
    finishRemoval,
  };

  const handleClone = useSingleFlight((optionsOrTarget = {}, maybeOptions = {}, songRevision = false) => {
    const isTarget = optionsOrTarget && typeof optionsOrTarget.id === 'string';
    const target = isTarget ? optionsOrTarget : selected;
    const options = isTarget ? maybeOptions : (optionsOrTarget || {});

    if (!target) return;
    setCloningId(target.id);
    return cloneMusicVideoProject(target.id, options, { silent: true })
      .then((project) => {
        openProject(project);
        navigate(`/music-video/${project.id}${songRevision === true ? "/setup" : ""}`);
        toast.success(`Created ${project.name}`);
      })
      .catch((err) => toast.error(err?.message || 'Failed to clone project'))
      .finally(() => setCloningId(null));
  });

  const openReview = () => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    next.set('review', 'video');
    return next;
  });
  // The open project's header puts these in its overflow menu, after its own.
  const headerMenuItems = selected ? [
    { id: 'review', label: 'Request review', icon: ClipboardCheck, onSelect: openReview },
    { id: 'export', label: 'Export project bundle (preview)', icon: Download, onSelect: bundle.start, disabled: bundle.checking },
  ] : [];
  // Opening another project moves the picker between headers; keyboard focus follows it.
  const refocusPickerFor = useRef(null);
  const projectPicker = (
    <>
      <label htmlFor="mv-project-picker" className="sr-only">Project</label>
      <select
        id="mv-project-picker"
        title={selected?.name}
        value={selectedId || ''}
        ref={(el) => {
          if (!el || !selected || refocusPickerFor.current !== selected.id) return;
          refocusPickerFor.current = null;
          el.focus();
        }}
        onChange={(e) => {
          refocusPickerFor.current = document.activeElement === e.target ? e.target.value : null;
          selectProject(e.target.value || null);
        }}
        onFocus={() => {
          setSummariesWanted(true);
          if (pickerError) void loadPickerPage();
        }}
        disabled={loading || youtube.editJob.active}
        className="w-40 min-w-0 max-w-[45vw] sm:w-56 sm:max-w-none bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm disabled:opacity-50"
      >
        <option value="">{loading ? 'Loading projects…' : 'Select a project…'}</option>
        {pickerGroups.map(({ status, label, projects }) => (
          <optgroup key={status} label={label}>
            {projects.map(project => <option key={project.id} value={project.id}>{projectPickerLabels.get(project.id)}</option>)}
          </optgroup>
        ))}
        {summariesWanted && pickerLoading && <option disabled>Loading more projects…</option>}
        {summariesWanted && pickerError && <option disabled>Could not load all projects. Refocus to retry.</option>}
      </select>
    </>
  );

  return (
    // Below md the whole page scrolls (title bar and project header with it), so the step gets the screen.
    // A project's pictures are judged here, so the theme's layers over the page go (styles/effects.css).
    <div id={MUSIC_VIDEO_PAGE_ID} data-port-media-review={selected ? '' : undefined} className="flex h-full flex-col max-md:overflow-auto">
      <MidiInstallModal {...midi.installGate} />
      <MidiGatedModal {...midi.gatedGate} />
      {!selected && <PageHeader
        icon={Film}
        title="Music Video"
        subtitle="Beat-aware music videos — autopilot or hands-on"
        actions={(
          <>
            {selectedId ? null
              : <FilePickerButton className="port-studio-btn" title={BUNDLE_SUPPORT_NOTE} accept=".zip,application/zip" disabled={bundleImporting} onChange={async event => {
                  const file = event.target.files?.[0];
                  if (!file || bundleImporting) return;
                  setBundleImporting(true);
                  setBundleImportError(null);
                  try { const result = await importMusicVideoBundle(file, { silent: true }); navigate(`/music-video/${encodeURIComponent(result.project.id)}`); }
                  catch (error) { setBundleImportError(error?.message || 'Could not import Music Video bundle'); }
                  finally { setBundleImporting(false); }
                }}>{bundleImporting ? 'Importing…' : 'Import project bundle'}</FilePickerButton>}
            {projectPicker}
            <button
              type="button"
              onClick={() => setAutonomousOpen(true)}
              title="One prompt in — lyrics, a Suno song, a mood board and the video out"
              className="flex items-center gap-1 rounded border border-port-accent text-port-accent px-3 py-1.5 text-sm min-h-[44px] pointer-fine:sm:min-h-0"
            >
              <Wand2 size={15} /> Autonomous
            </button>
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="port-btn port-btn-primary flex gap-1 min-h-[44px] pointer-fine:sm:min-h-0"
            >
              <Plus size={15} /> New project
            </button>
          </>
        )}
      />}

      <CreateProjectDrawer
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        form={form}
        onFormChange={(patch) => setForm((f) => ({ ...f, ...patch }))}
        tracks={tracks}
        trackLibrary={trackLibrary}
        universes={universes}
        universeResource={universeResource}
        trackName={trackName}
        youtube={youtube}
        onSubmit={handleCreate}
        submitting={creating}
      />

      <AutonomousStartDrawer
        open={autonomousOpen}
        onClose={() => setAutonomousOpen(false)}
        onStarted={(proj) => {
          openProject(proj);
          selectProject(proj.id, null, { clearNew: true });
        }}
      />

      <div id={MUSIC_VIDEO_SCROLL_ID} className={`min-h-0 flex-1 max-md:flex-none md:overflow-auto md:p-6 ${selected ? 'p-4' : 'px-3 py-2'}`}>
        {!selected && bundleImportError && <Banner tone="error" size="md" title="Bundle not imported" className="mb-4">
          <p>{bundleImportError}</p>
          <p>{BUNDLE_SUPPORT_NOTE}</p>
        </Banner>}
        {selected?.bundleImport && <Banner tone="warning" size="md" title="Imported project" className="mb-5 md:mb-8">
          {(selected.bundleImport.notes || []).map(note => <p key={note}>{note}</p>)}
          {(selected.bundleImport.catalogReport || []).some(item => item.metadataMismatch || item.referenceMismatch) && <p>A reused Catalog item differs from the source. Review its references before rendering again.</p>}
        </Banner>}
        {selected?.bundleImport && <ImportedOmissions key={selected.id} project={selected} />}
        <BundleExportNotice bundle={bundle} />
        <ImportedSourceTrust project={selected} onTrusted={replaceProject} />
        {projectsError && !selected && (
          <Banner tone="error" size="md" title="Music video projects unavailable" className="mb-4" actions={(
            <button
              type="button"
              onClick={loadProjects}
              disabled={loading}
              className="min-h-[44px] rounded border border-port-error/30 px-3 py-2 text-sm disabled:opacity-50"
            >
              {loading ? 'Retrying…' : 'Retry'}
            </button>
          )}>
            <p>{projectsError}</p>
          </Banner>
        )}
        {!selected && !loading && !projectsError && routeProjectId && !stageOnlyParam && (
          <p className="text-sm text-port-text-muted">
            Project not found — it may have been deleted.{' '}
            <button onClick={() => navigate('/music-video')} className="text-port-accent underline">Back to projects</button>
          </p>
        )}
        {!selected && (loading || !routeProjectId || !!stageOnlyParam) && (
          <div className="space-y-2 sm:space-y-3">
            <LibraryToolbar searchLabel="Filter projects by name" placeholder="Filter by name…" query={nameQuery} onQueryChange={setNameQuery} sorts={MUSIC_VIDEO_SORTS} sort={sort} onSortChange={setSort}>
              <div role="group" aria-label="Filter projects by status" className="flex flex-wrap gap-2">
                {MUSIC_VIDEO_STATUS_FILTERS.map(([value, label]) => (
                  <button key={value} type="button" aria-pressed={statusFilter === value} onClick={() => setStatusFilter(value)}
                    className={`min-h-[44px] rounded border px-3 py-1.5 text-sm ${statusFilter === value ? 'border-port-accent bg-port-accent/15 text-port-accent' : 'border-port-border hover:bg-port-card'}`}>
                    {label}
                  </button>
                ))}
              </div>
            </LibraryToolbar>

            {loading && (stageOnlyParam || !indexShown.current) ? (
              <div className="text-center py-8 text-sm text-port-text-muted">
                Loading projects…
              </div>
            ) : projectsError ? null : (
              <ProjectIndex
                projects={indexSummaries.items.filter((project) => matchesMusicVideoLibraryFilter(project, statusFilter))}
                statusFilter={statusFilter}
                nameQuery={nameQuery}
                summaries={indexSummaries}
                catalogSync={catalogSync}
                pickedVersion={pickedVersion}
                onPickVersion={(rootId, id) => setPickedVersion((prev) => ({ ...prev, [rootId]: id }))}
                trackName={trackName}
                trackExists={trackExists}
                universeNames={universeNames}
                onSelect={selectProject}
                onClone={handleClone}
                deletion={deletion}
                cloningId={cloningId}
                onRename={(project) => {
                  setRenameDraft(project.name || '');
                  setRenamingId(project.id);
                  selectProject(project.id);
                }}
              />
            )}
          </div>
        )}
        {selected && (
          <Suspense fallback={<PageSkeleton header="bar" label="Loading project" tabs={1} cards={3} sidebar={false} />}>
            <ProjectWorkspace
              key={selected.id}
              selected={selected}
              unsavedSceneFields={unsavedSceneFields}
              takesRef={takesRef}
              mergeFetchedProject={mergeFetchedProject}
              applyEdit={applyEdit}
              reloadOpenProject={reloadOpenProject}
              tracks={tracks}
              trackLibrary={trackLibrary}
              trackName={trackName}
              youtube={youtube}
              separation={separation}
              lyricAlign={lyricAlign}
              midi={midi}
              renderJob={renderJob}
              videoSettings={videoSettings}
              publishing={publishing}
              analyzing={analyzing}
              cloning={cloning}
              replaceProject={replaceProject}
              patchProject={patchProject}
              patchScene={patchScene}
              prepareSong={prepareSong}
              onAnalyze={handleAnalyze}
              onClone={handleClone}
              onTrackImported={onTrackImported}
              headerControls={(
                <>
                  <h1 className="shrink-0 text-port-accent"><Film size={18} aria-hidden="true" /><span className="sr-only">Music Video</span></h1>
                  {projectPicker}
                </>
              )}
              headerMenuItems={headerMenuItems}
              onRename={handleRename}
              renameForm={renameForm}
              versionPicker={selectedVersions.length > 1 ? (
                <select
                  aria-label="Project version"
                  value={selected.id}
                  disabled={youtube.editJob.active}
                  onChange={(e) => selectProject(e.target.value, resolveStageParam(routeStage))}
                  className="ml-1 min-h-[44px] max-w-[45vw] shrink-0 rounded border border-port-border bg-port-bg sm:max-w-52 px-1.5 text-xs text-port-text-muted disabled:opacity-50 pointer-fine:sm:min-h-[32px]"
                >
                  {selectedVersions.map((version) => <option key={version.id} value={version.id}>{versionLabels.get(version.id)}</option>)}
                </select>
              ) : versionFamily.state === 'error' ? (
                <button type="button" aria-label="Retry loading project versions" onClick={retryVersions}
                  className="ml-1 min-h-[44px] shrink-0 rounded border border-port-border px-1.5 text-xs text-port-warning pointer-fine:sm:min-h-[32px]">
                  v{selected.version || 1} · Retry
                </button>
              ) : null}
              deletion={deletion}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
}
