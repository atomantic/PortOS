import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams } from '../lib/router/index.js';
import { ChevronLeft, Clapperboard } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import PageSkeleton from '../components/ui/PageSkeleton';
import SectionErrorBoundary from '../components/SectionErrorBoundary';
import { lazyWithReload } from '../lib/lazyWithReload.js';
import LoadFailedState from '../components/ui/LoadFailedState';
import useWorkDraftPersistence from '../components/writers-room/useWorkDraftPersistence';
import DraftTextNotice from '../components/writers-room/DraftTextNotice';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import useFilmSoundtrack from '../components/film/useFilmSoundtrack.js';
import useFilmFinishing from '../components/film/useFilmFinishing.js';
import useFilmPreviz from '../components/film/useFilmPreviz.js';
import useFilmDevelopment from '../components/film/useFilmDevelopment.js';
import useFilmShotJobs from '../components/film/useFilmShotJobs.js';
import { listFilmCuts, saveFilmCreditsShot } from '../services/apiFilm.js';
import useFilmWorkSync from '../components/film/useFilmWorkSync.js';
import { FILM_LAYOUT_PRESETS, FILM_PANEL_IDS, FILM_STUDIO_LAYOUT, isFilmInspectorSection, migrateFilmDockLayoutV1 } from '../components/film/filmDockLayout.js';
import FilmImportNotices from '../components/film/shell/FilmImportNotices.jsx';
import FilmDraftActions from '../components/film/shell/FilmDraftActions.jsx';
import useFilmWorkSettings from '../components/film/shell/useFilmWorkSettings.js';
import FilmLibraryPage from '../components/film/shell/FilmLibraryPage.jsx';
import '../components/film/film.css';
import useFilmBodyEdits from '../components/film/undo/useFilmBodyEdits.js';
import { marksCutMessage, shotsLosingMarks } from '../components/film/undo/blockingSplits.js';
import { blockingRetimes } from '../../../server/lib/film/retime/rolledCutPatch.js';
import toast from '../components/ui/Toast';
import useDockLayout from '../hooks/useDockLayout.js';
import useMounted from '../hooks/useMounted';
import { useSocketResource } from '../hooks/useSocketResource';
import { getWritersRoomWork } from '../services/apiWritersRoom';
import { filmScript } from '../lib/filmScript.js';
import { filmGeneratorPath } from '../lib/filmFiling.js';
import { formatDateTime } from '../lib/formatters';
import useRecordTitle from '../hooks/useRecordTitle.js';

// The library never shows the editor, so only an opened draft fetches it (#25545).
const FilmWorkspace = lazyWithReload(() => import('../components/film/FilmWorkspace'));

const NO_EVENTS = [];
const CUT_EVENTS = ['writers-room:film-cuts'];
const link = 'inline-flex min-h-7 items-center text-xs text-port-accent hover:underline pointer-coarse:min-h-11';



// The library's query string, carried in router state by the library's links, so "All drafts" keeps its filters.
function useLibraryPath() {
  const search = useLocation().state?.filmLibrary;
  return typeof search === 'string' && search.startsWith('?') ? `/film${search}` : '/film';
}

function FilmWork({ workId, shotId, script }) {
  const libraryPath = useLibraryPath();
  // Changes made elsewhere reach FilmDraft through useFilmWorkSync, which merges them without moving unsaved text; this read only opens the work.
  const { data, error, refetch, updateData } = useSocketResource(
    ({ signal }) => getWritersRoomWork(workId, { signal, silent: true, slotsFor: 'active' }),
    { events: NO_EVENTS, resourceKey: workId, compare: (previous) => !!previous },
  );
  useRecordTitle(data?.title);
  if (!data && !error) {
    return (
      <PageLayout header={<PageHeader compact icon={Clapperboard} title="Film" />} bodyClassName="p-4">
        <p role="status" className="text-xs text-port-text-muted">Opening screenplay…</p>
      </PageLayout>
    );
  }
  if (data?.timelineImport?.projectId) {
    return <Navigate replace to={`/film/${encodeURIComponent(workId)}/cut/${encodeURIComponent(data.timelineImport.projectId)}`} />;
  }
  if (typeof data?.activeDraftBody !== 'string') {
    return (
      <PageLayout
        header={
          <PageHeader
            compact
            icon={Clapperboard}
            title="Film"
            actions={<Link to={libraryPath} className="port-studio-btn">All drafts</Link>}
          />
        }
        bodyClassName="p-4"
      >
        <LoadFailedState title="Could not open this draft" hint={error?.message || 'Draft text unavailable.'} onRetry={refetch} />
      </PageLayout>
    );
  }
  return <FilmDraft work={data} onChange={updateData} shotId={shotId} script={script} />;
}

function FilmDraft({ work: data, onChange, shotId, script }) {
  const libraryPath = useLibraryPath();
  const navigate = useNavigate();
  const [castLoaded, setCastLoaded] = useState(false);
  const [rename, setRename] = useState(false);
  const mounted = useMounted();
  const playingShotRef = useRef(null);
  // A "Play changes" or "Compare" from the header, held until the lazily loaded workspace takes it.
  const [changeRequest, setChangeRequest] = useState(null);
  const [creditSaving, setCreditSaving] = useState(false);
  const [scriptEditReset, setScriptEditReset] = useState(0);
  // Auditions and the narration take are valid in any copy of this text, so they outlive the workspace remount a new version causes.
  const [takes, setTakes] = useState({});
  const [recording, setRecording] = useState(null);
  const workId = data.id;
  // Cuts belong to the work and stay loaded when the active draft changes.
  const { data: cuts, updateData: updateCuts, error: cutsError, refetch: retryCuts } = useSocketResource(
    async ({ signal }) => {
      const rows = await listFilmCuts(workId, { signal, silent: true });
      if (!Array.isArray(rows) || rows.some(row => !row?.projectId)) throw new Error('Invalid film cut list');
      return rows;
    },
    { events: CUT_EVENTS, resourceKey: workId, matchesEvent: event => event?.workId === workId },
  );
  const base = `/film/${encodeURIComponent(workId)}`;
  const draft = useWorkDraftPersistence({ work: data, guardScopePath: base, onDraftConflict: () => sync.markElsewhere(), beforeKeep: saved => separateSettings(saved), ownSave: (...save) => sync.ownSave(...save), onChange: (updated, meta) => {
    if (meta?.fields) onChange(previous => ({ ...previous, ...Object.fromEntries(meta.fields.map(field => [field, updated[field]])), updatedAt: updated.updatedAt }));
    else sync.adopt(updated);
  } });
  const stillJobs = useFilmShotJobs(workId, 'still', data.drafts, data.activeDraftVersionId);
  const clipJobs = useFilmShotJobs(workId, 'clip', data.drafts, data.activeDraftVersionId);
  const sync = useFilmWorkSync({ work: data, onChange, draft, renaming: rename, onTextApplied: () => setScriptEditReset(value => value + 1),
    onDiscardText: saved => revertUnsavedSettings(saved) });
  const { ownSave, trackWrite, syncSlot, request } = sync;
  const plan = useMemo(() => filmScript(draft.body), [draft.body]);
  const soundtrack = useFilmSoundtrack({ work: data, plan, onChange: trackWrite, ownSave, onConflict: onUnread => syncSlot('soundtrack', onUnread),
    onCueConflict: id => { request('audioCue', id); request('soundtrack', id); } });
  const finishing = useFilmFinishing({ work: data, onChange: trackWrite, ownSave, onConflict: onUnread => { finishingRefused(); syncSlot('finishing', onUnread); },
    onRecord: changes => recordSettings(changes), onPrune: ids => dropSettingEdits(ids) });
  const previz = useFilmPreviz({ work: data, onChange: trackWrite, ownSave, onConflict: onUnread => { blockingRefused(); syncSlot('previz', onUnread); request('body'); },
    onRecord: changes => recordSettings(changes) });
  const { editBody, replaceBody, dropDeletedTake, recordSettings, dropSettingEdits, finishingRefused, blockingRefused, revertUnsavedSettings, separateSettings, settingsStored, autosaving, lastEdit, nextEdit, announcement } = useFilmBodyEdits({
    draft, workId, activeDraftVersionId: data.activeDraftVersionId, setScriptEditReset, finishing, soundtrack, previz, scenes: plan.scenes,
  });
  const development = useFilmDevelopment({ workId });
  const developmentCount = development.count;
  const location = useLocation();
  const { search: locationSearch, state: locationState } = location;
  const panelQuery = new URLSearchParams(locationSearch);
  const showArtifacts = panelQuery.get('panel') === 'development' || !!panelQuery.get('dev');
  const busy = draft.saving || draft.switchingDraft;
  const slotsBusy = draft.dirty || busy || soundtrack.busy || finishing.busy || previz.busy;
  // Reads of changes made elsewhere wait for every write in flight.
  // Only requests in flight make a read unsafe; a failed slot save waits for Retry without freezing incoming updates.
  const writing = creditSaving || busy || soundtrack.inFlight || finishing.inFlight || previz.inFlight;
  sync.busyRef.current = writing;
  const { flush } = sync;
  useEffect(() => { if (!writing) flush(); }, [writing, flush]);
  const revision = data.drafts?.find((item) => item.id === data.activeDraftVersionId);
  // A server write to the saved script (credits card, start still): apply its response unless newer text is on screen.
  // `finishing` adopts the response's shot settings too, for a save that changed them with the text, and `blocking` its 3D
  // blocking, unless an edit of it is waiting. The ref tells that of the time the response arrives.
  const blockingPending = useRef(false);
  blockingPending.current = previz.busy;
  const applySavedDraft = (work, baseDraft, { finishing = false, blocking = false } = {}) => {
    if (draft.bodyRef.current !== draft.savedBodyRef.current) {
      request('body');
      if (finishing) request('finishing', baseDraft.id);
      if (blocking) request('previz', baseDraft.id);
      return;
    }
    trackWrite(previous => {
      if (previous.activeDraftVersionId !== baseDraft.id) return previous;
      const saved = work.drafts.find(item => item.id === baseDraft.id);
      const takesBlocking = blocking && !blockingPending.current;
      if (!previous.drafts.some(item => item.id === saved.id && item.contentHash === baseDraft.contentHash)) return previous;
      return {
        ...previous,
        activeDraftBody: work.activeDraftBody,
        updatedAt: work.updatedAt,
        drafts: previous.drafts.map(item => item.id === saved.id ? {
          ...saved, soundtrack: item.soundtrack, finishing: finishing ? saved.finishing : item.finishing, previz: takesBlocking ? saved.previz : item.previz, audioCue: item.audioCue,
        } : item),
      };
    });
    setScriptEditReset(value => value + 1);
  };
  const saveCredits = async (input) => {
    const baseDraft = { id: revision.id, contentHash: revision.contentHash };
    setCreditSaving(true);
    try {
      const result = await saveFilmCreditsShot(workId, { ...input, baseDraft }, { silent: true });
      applySavedDraft(result.work, baseDraft, { blocking: true });
      const cutOff = shotsLosingMarks(previz.previz, blockingRetimes(plan.scenes, filmScript(result.work.activeDraftBody).scenes));
      if (cutOff.length) toast(marksCutMessage(cutOff), { icon: 'ℹ️' });
      return result.shotId;
    } catch (error) {
      request('body');
      throw error;
    } finally {
      setCreditSaving(false);
    }
  };
  const { setPoster, saveStyle } = useFilmWorkSettings({ workId, draft, mounted, onChange });
  const switchVersion = async (draftId) => {
    if (await draft.switchToDraft(draftId)) {
      setTakes({});
      setRecording(null);
      setScriptEditReset(value => value + 1);
      onView(undefined, script);
    }
  };

  const dock = useDockLayout({
    workspaceId: 'film-studio',
    version: 2,
    defaultLayout: FILM_STUDIO_LAYOUT,
    presets: FILM_LAYOUT_PRESETS,
    panelIds: FILM_PANEL_IDS,
    migrate: migrateFilmDockLayoutV1,
  });

  const { showPanel } = dock;
  const [inspectorSectionRequest, setInspectorSectionRequest] = useState(null);
  const handleFocusPanel = useCallback((panelId, takeFocus) => {
    if (panelId === 'cast') setCastLoaded(true);
    if (isFilmInspectorSection(panelId)) {
      setInspectorSectionRequest((prev) => ({ sectionId: panelId, sequence: (prev?.sequence ?? 0) + 1 }));
      showPanel('inspector', takeFocus);
      return;
    }
    showPanel(panelId, takeFocus);
  }, [showPanel]);
  // A phone shows one panel at a time, so moving between the script and rehearsal has to move to its panel too.
  const wasScript = useRef(script);
  useEffect(() => {
    if (wasScript.current === script) return;
    wasScript.current = script;
    showPanel(script ? 'script' : 'stage');
  }, [script, showPanel]);
  const handleFocusPanelRef = useRef(handleFocusPanel);
  handleFocusPanelRef.current = handleFocusPanel;
  useEffect(() => {
    if (showArtifacts) handleFocusPanelRef.current('development');
  }, [showArtifacts]);

  const ready = !plan.issues.length && !!plan.scenes.length;
  const selected = plan.scenes.find((item) => item.sceneId === shotId);
  const onView = useCallback((id, reading, options) => {
    let search = locationSearch;
    const omit = options?.omitParams;
    const leavingIngredients = reading !== script;
    if (search && (omit?.length || leavingIngredients)) {
      const next = new URLSearchParams(search);
      if (omit?.length) for (const key of omit) next.delete(key);
      if (leavingIngredients && next.get('panel') === 'ingredients') next.delete('panel');
      const query = next.toString();
      search = query ? `?${query}` : '';
    }
    // The shot view has no address without a shot: the film's own address opens the first one.
    const view = reading ? '/script' : id ? '/shot' : '';
    navigate(`${base}${view}${id ? `/${encodeURIComponent(id)}` : ''}${search}`, { replace: true, state: locationState });
  }, [navigate, base, script, locationSearch, locationState]);

  const handleChangeRequest = (next) => {
    setChangeRequest(next);
    if (script) onView(next.shotId ?? next.shotIds[0], false);
  };

  const subtitle = revision?.label
    ? `${revision.label} · ${formatDateTime(data.updatedAt)}`
    : formatDateTime(data.updatedAt);

  return (
    <PageLayout
      header={
        <PageHeader
          compact
          leading={
            <Link
              to={libraryPath}
              className="port-studio-btn px-1.5"
              title="Back to all drafts"
            >
              <ChevronLeft size={14} aria-hidden="true" />
              <span className="max-md:sr-only">All drafts</span>
            </Link>
          }
          icon={Clapperboard}
          title={data.title}
          titleBlockClassName="min-w-48"
          subtitle={subtitle}
          actions={
            <>
              <FilmDraftActions work={data} workId={workId} draft={draft} autosaving={autosaving} rename={rename} setRename={setRename} busy={busy}
                slotsBusy={slotsBusy} revision={revision} script={script} ready={ready} selected={selected} plan={plan}
                playingShotRef={playingShotRef} shotId={shotId} takes={takes} soundtrack={soundtrack}
                finishing={finishing} cuts={cuts} updateCuts={updateCuts} cutsError={cutsError} retryCuts={retryCuts} stillJobs={stillJobs} clipJobs={clipJobs} developmentCount={developmentCount} dock={dock}
                onView={onView} onFocusPanel={handleFocusPanel} onSwitchVersion={switchVersion}
                onReplaceBody={replaceBody} onChangeRequest={handleChangeRequest} />
              <span className="max-lg:hidden"><Link className="port-studio-btn" to="/media/publish">Publish renders</Link></span>
            </>
          }
        />
      }
      bodyClassName="flex flex-1 flex-col min-h-0 overflow-hidden"
      // The theme's scan lines and dark edge would lie over the Stage picture (styles/effects.css).
      bodyProps={{ 'data-port-media-review': '' }}
    >
      <FilmImportNotices filmBundle={data.filmBundle} />
      <DraftTextNotice work={data} draft={draft} sync={sync} busy={writing} />
      <div role="status" aria-live="polite" aria-atomic="true" aria-label="Undo status" className="sr-only">
        {announcement.message ? <span key={announcement.id}>{announcement.message}</span> : null}
      </div>
      <UnsavedChangesConfirm
        guard={draft.routeGuard}
        when={!busy}
        question="Discard your unsaved screenplay changes?"
        label="Discard screenplay changes"
        confirmDisabled={sync.discarding}
        onDiscard={() => sync.discard(settingsStored)}
      />
      <SectionErrorBoundary label="Film editor" resetKey={data.activeDraftVersionId}>
        <Suspense fallback={<div className="min-h-0 flex-1"><PageSkeleton header="none" label="Loading editor" sidebar={false} padded fullHeight /></div>}>
          <FilmWorkspace
            key={data.activeDraftVersionId}
            workId={workId}
            posterFile={data.posterFile ?? ''}
            onSetPoster={setPoster}
            scriptEditReset={scriptEditReset}
            takes={takes}
            setTakes={setTakes}
            recording={recording}
            setRecording={setRecording}
            soundtrack={soundtrack}
            finishing={finishing}
            previz={previz}
            development={development}
            cuts={cuts}
            missingFiles={data.missingFiles}
            drafts={data.drafts || []}
            directorReviews={data.directorReviews}
            activeDraftId={data.activeDraftVersionId || null}
            stillJobs={stillJobs}
            clipJobs={clipJobs}
            plan={plan}
            title={data.title}
            moodBoardId={data.moodBoardId || null}
            universeId={data.universeId || null}
            body={draft.body}
            shotId={shotId}
            reading={script}
            disabled={draft.switchingDraft}
            saving={draft.saving && !autosaving}
            autosaving={autosaving}
            onSave={draft.handleSave}
            onSaveCredits={saveCredits}
            onDraftSaved={applySavedDraft}
            dirty={draft.dirty}
            onChange={editBody}
            onReplaceBody={replaceBody}
            onDropDeleted={dropDeletedTake}
            lastEdit={lastEdit}
            nextEdit={nextEdit}
            onView={onView}
            playingShotRef={playingShotRef}
            changeRequest={changeRequest}
            onChangeRequestTaken={() => setChangeRequest(null)}
            dockLayout={dock.layout}
            panelRequest={dock.panelRequest}
            activeDraftTextPending={data.activeDraftTextPending}
            showIngredients={!showArtifacts && panelQuery.get('panel') === 'ingredients'}
            initialInspectorSection={dock.migrationMeta?.activeSection ?? null}
            inspectorSectionRequest={inspectorSectionRequest}
            onDockLayoutChange={dock.setLayout}
            onFocusPanel={handleFocusPanel}
            castLoaded={castLoaded}
            onLoadCast={() => setCastLoaded(true)}
            missing={<p>Shot unavailable in this draft. <Link className={link} to={base}>Open from the start</Link></p>}
            worldStyle={data.imageStyle?.prompt || ''}
            imageStyle={data.imageStyle}
            onStyleChange={saveStyle}
            generateBlocked={draft.dirty || busy}
            onGenerate={(kind, mediaPrompt, shot, referenceFiles = []) => {
              const negativePrompt = kind === 'image' && data.imageStyle?.negativePrompt;
              navigate(filmGeneratorPath(kind, workId, data.activeDraftVersionId, shot, finishing.frame, finishing.shots?.[shot?.sceneId]), {
                state: { mediaPrompt, mediaReferenceFiles: referenceFiles,
                  ...(negativePrompt ? { imageStylePreset: { prompt: '', negativePrompt, additionLabel: 'Film style' } } : {}) },
              });
            }}
          />
        </Suspense>
      </SectionErrorBoundary>
    </PageLayout>
  );
}

export default function Film({ script = false }) {
  const { workId, shotId } = useParams();
  return workId ? <FilmWork key={workId} workId={workId} shotId={shotId} script={script} /> : <FilmLibraryPage />;
}
