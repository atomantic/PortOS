import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import RecordThreadsStrip from '../components/threads/RecordThreadsStrip.jsx';
import { Link, useLocation, useNavigate, useParams } from '../lib/router/index.js';
import { Aperture, BookOpen, Box, ChevronLeft, Clapperboard, FileText, Film as FilmIcon, FolderOpen, List, Music, Sparkles, Users, Zap } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import FilePickerButton from '../components/ui/FilePickerButton';
import LoadFailedState from '../components/ui/LoadFailedState';
import useWorkDraftPersistence from '../components/writers-room/useWorkDraftPersistence';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import useFilmSoundtrack from '../components/film/useFilmSoundtrack.js';
import useFilmFinishing from '../components/film/useFilmFinishing.js';
import useFilmPreviz from '../components/film/useFilmPreviz.js';
import useFilmDevelopment from '../components/film/useFilmDevelopment.js';
import useFilmShotJobs from '../components/film/useFilmShotJobs.js';
import useFilmWorkSync from '../components/film/useFilmWorkSync.js';
import DockLayoutMenu from '../components/ui/dock/DockLayoutMenu.jsx';
import FilmChapters from '../components/film/FilmChapters.jsx';
import { hasUnsavedDefaultTake } from '../components/film/filmTakes.js';
import FilmWorkspace from '../components/film/FilmWorkspace';
import { FILM_LAYOUT_PRESETS, FILM_PANEL_IDS, FILM_STUDIO_LAYOUT } from '../components/film/filmDockLayout.js';
import { STATUS_LABELS } from '../components/writers-room/labels.js';
import FilmSpend from '../components/film/spend/FilmSpend.jsx';
import FilmReleaseLink from '../components/film/FilmReleaseLink.jsx';
import FilmLinks from '../components/film/links/FilmLinks.jsx';
import FilmProjectLibrary from '../components/film/FilmLibrary.jsx';
import '../components/film/film.css';
import toast from '../components/ui/Toast';
import useFilmBodyUndo from '../components/film/undo/useFilmBodyUndo.js';
import { showBoardUndoToast } from '../components/ui/BoardUndoToast.jsx';
import useBoardUndoShortcut from '../hooks/useBoardUndoShortcut.js';
import useDockLayout from '../hooks/useDockLayout.js';
import useMounted from '../hooks/useMounted';
import useAsyncAction from '../hooks/useAsyncAction';
import { useSocketResource } from '../hooks/useSocketResource';
import { createWritersRoomWork, getWritersRoomWork, importFilmBundle, updateWritersRoomWork } from '../services/apiWritersRoom';
import toast from '../components/ui/Toast';
import { downloadBlob } from '../lib/downloadBlob.js';
import { filmScript } from '../lib/filmScript.js';
import { copyToClipboard } from '../lib/clipboard.js';
import { filmGeneratorPath } from '../lib/filmFiling.js';
import { formatDateTime, plural } from '../lib/formatters';
import useRecordTitle from '../hooks/useRecordTitle.js';

const editPath = (id) => `/writers-room/works/${encodeURIComponent(id)}`;
const NO_EVENTS = [];
const link = 'inline-flex min-h-7 items-center text-xs text-port-accent hover:underline pointer-coarse:min-h-11';

const FILM_PANEL_META = [
  { id: 'shots', title: 'Shots', icon: List },
  { id: 'stage', title: 'Stage', icon: Clapperboard },
  { id: 'script', title: 'Script', icon: FileText },
  { id: 'timeline', title: 'Timeline', icon: FilmIcon },
  { id: 'takes', title: 'Takes & Prompt', icon: Sparkles },
  { id: 'blocking', title: 'Blocking', icon: Box },
  { id: 'effects', title: 'Effects', icon: Zap },
  { id: 'look', title: 'Film Look', icon: Aperture },
  { id: 'cast', title: 'Cast', icon: Users },
  { id: 'guide', title: 'Guide', icon: BookOpen },
  { id: 'soundtrack', title: 'Soundtrack', icon: Music },
  { id: 'development', title: 'Development', icon: FolderOpen },
];

function FilmLibrary() {
  const navigate = useNavigate();
  const mounted = useMounted();
  const [title, setTitle] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const importBundle = async (event) => {
    const file = event.target.files?.[0];
    if (!file || importing) return;
    setImporting(true);
    setImportError('');
    try {
      const result = await importFilmBundle(file, { silent: true });
      if (mounted.current) navigate(`/film/${encodeURIComponent(result.work.id)}`);
    } catch (error) {
      if (mounted.current) setImportError(error.message || 'Could not import Film bundle');
    } finally { if (mounted.current) setImporting(false); }
  };
  const [create, creating] = useAsyncAction(async () => {
    const work = await createWritersRoomWork({ title: title.trim(), kind: 'screenplay' }, { silent: true });
    if (mounted.current) navigate(`/film/${encodeURIComponent(work.id)}/script`);
  });
  return (
    <PageLayout
      className="film"
      header={
        <PageHeader
          compact
          icon={Clapperboard}
          title="Film"
          subtitle="Screenplay & shot studio"
          actions={<Link to="/writers-room" className="port-studio-btn">Writers Room</Link>}
        />
      }
      bodyClassName="overflow-auto p-3 sm:p-4"
    >
      <div className="mx-auto max-w-7xl space-y-3">
        <form
          className="flex flex-wrap items-end gap-2 rounded-lg border border-port-border bg-port-card p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!creating && title.trim()) create();
          }}
        >
          <div className="min-w-0 flex-1 basis-56">
            <label className="text-xs font-medium text-port-text-muted" htmlFor="film-title">
              New screenplay in Writers Room
            </label>
            <input
              id="film-title"
              className="mt-1 block min-h-9 w-full rounded border border-port-border bg-port-bg px-2.5 text-sm pointer-coarse:min-h-11"
              placeholder="Working title"
              maxLength={300}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <button
            type="submit"
            className="port-studio-btn port-studio-btn-primary min-h-9 px-3 text-xs pointer-coarse:min-h-11"
            disabled={creating || !title.trim()}
          >
            Write screenplay
          </button>
        </form>
        <div className="flex flex-wrap items-center gap-2">
          <FilePickerButton className="port-studio-btn" accept=".zip,application/zip" disabled={importing} onChange={importBundle}>
            {importing ? 'Importing…' : 'Import Film bundle'}
          </FilePickerButton>
          <span className="text-xs text-port-text-muted">These bundles cover Writers Room Film drafts. Production Films have their own bundle controls in Production; Footage and code-rendered Music Video projects have separate bundle controls in Music Video; other Music Video modes are not yet supported. ZIP64 imports require PostgreSQL and available disk space.</span>
          {importError && <p role="alert" className="basis-full text-xs text-port-error">{importError}</p>}
        </div>

        <FilmProjectLibrary />
      </div>
    </PageLayout>
  );
}

// The library's query string, carried in router state by the library's links, so "All drafts" keeps its filters.
function useLibraryPath() {
  const search = useLocation().state?.filmLibrary;
  return typeof search === 'string' && search.startsWith('?') ? `/film${search}` : '/film';
}

function FilmWork({ workId, shotId, script }) {
  const libraryPath = useLibraryPath();
  // Changes made elsewhere reach FilmDraft through useFilmWorkSync, which merges them without moving unsaved text; this read only opens the work.
  const { data, error, refetch, updateData } = useSocketResource(
    ({ signal }) => getWritersRoomWork(workId, { signal, silent: true }),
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
  const playingShotRef = useRef(null);
  const [scriptEditReset, setScriptEditReset] = useState(0);
  // Auditions and the narration take are valid in any copy of this text, so they outlive the workspace remount a new version causes.
  const [takes, setTakes] = useState({});
  const [recording, setRecording] = useState(null);
  const workId = data.id;
  const base = `/film/${encodeURIComponent(workId)}`;
  const draft = useWorkDraftPersistence({ work: data, guardScopePath: base, onDraftConflict: () => sync.markElsewhere(), onChange: (updated, meta) => {
    if (meta?.fields) onChange(previous => ({ ...previous, ...Object.fromEntries(meta.fields.map(field => [field, updated[field]])), updatedAt: updated.updatedAt }));
    else onChange(updated);
  } });
  // A body rewritten outside the script editor must remount it, or the editor keeps its stale excerpt.
  const replaceBodyRaw = (body) => { draft.setBody(body); setScriptEditReset(value => value + 1); };
  const bodyUndo = useFilmBodyUndo({ bodyRef: draft.bodyRef, baseline: `${data.activeDraftVersionId}\n${draft.savedBody}`, restore: replaceBodyRaw });
  const { record, undo } = bodyUndo;
  const recordEdit = useCallback((label) => {
    const id = record(label);
    showBoardUndoToast(label, async () => {
      if (undo(id)) return true;
      toast('That edit can no longer be undone.', { icon: 'ℹ️' });
      return false;
    });
  }, [record, undo]);
  // A labelled edit is undoable; typing passes no label. Stable, because the script editor's keystrokes go through it.
  const { setBody } = draft;
  const editBody = useCallback((body, label) => { if (label) recordEdit(label); setBody(body); }, [recordEdit, setBody]);
  const replaceBody = (body, label) => { if (label) recordEdit(label); else bodyUndo.record('Edit script'); replaceBodyRaw(body); };
  const undoEdit = () => { bodyUndo.undo(); };
  useBoardUndoShortcut({ locked: draft.switchingDraft || draft.saving, boardUndo: bodyUndo, undoing: false, onUndo: undoEdit });
  const copyMine = () => copyToClipboard(draft.bodyRef.current, 'Copied your script text');
  const stillJobs = useFilmShotJobs(workId, 'still', data.drafts, data.activeDraftVersionId);
  const clipJobs = useFilmShotJobs(workId, 'clip', data.drafts, data.activeDraftVersionId);
  const [pendingSwitch, setPendingSwitch] = useState(null);
  const sync = useFilmWorkSync({ work: data, onChange, draft, renaming: rename, onTextApplied: () => setScriptEditReset(value => value + 1) });
  const { trackWrite, syncSlot, request } = sync;
  const soundtrack = useFilmSoundtrack({ work: data, onChange: trackWrite, onConflict: () => syncSlot('soundtrack') });
  const finishing = useFilmFinishing({ work: data, onChange: trackWrite, onConflict: () => syncSlot('finishing') });
  const previz = useFilmPreviz({ work: data, onChange: trackWrite, onConflict: () => { syncSlot('previz'); request('body'); } });
  const development = useFilmDevelopment({ workId });
  const developmentCount = development.artifacts.length;
  const busy = draft.saving || draft.switchingDraft;
  // The chosen poster saves at once and the response is applied locally; '' clears it.
  const setPoster = async (filename) => {
    const startOwner = draft.ownerKeyRef.current;
    const updated = await updateWritersRoomWork(workId, { posterFile: filename }, { silent: true }).catch((err) => {
      toast.error(`Poster save failed: ${err.message}`);
      return null;
    });
    if (draft.publishMetadata(updated, ['posterFile'], startOwner)) toast.success(filename ? 'Poster set' : 'Poster cleared');
  };
  // Reads of changes made elsewhere wait for every write in flight.
  // Only requests in flight make a read unsafe; a failed slot save waits for Retry without freezing incoming updates.
  const writing = busy || soundtrack.inFlight || finishing.inFlight || previz.inFlight;
  sync.busyRef.current = writing;
  const { flush } = sync;
  useEffect(() => { if (!writing) flush(); }, [writing, flush]);
  const plan = useMemo(() => filmScript(draft.body), [draft.body]);
  const revision = data.drafts?.find((item) => item.id === data.activeDraftVersionId);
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
    version: 1,
    defaultLayout: FILM_STUDIO_LAYOUT,
    presets: FILM_LAYOUT_PRESETS,
    panelIds: FILM_PANEL_IDS,
  });

  const ready = !plan.issues.length && !!plan.scenes.length;
  const selected = plan.scenes.find((item) => item.sceneId === shotId);
  const onView = useCallback((id, reading) => {
    navigate(`${base}/${reading ? 'script' : 'shot'}${id ? `/${encodeURIComponent(id)}` : ''}`, { replace: true });
  }, [navigate, base]);

  const handleOpenCast = () => {
    setCastLoaded(true);
    dock.focusPanel('cast');
  };

  const handleFocusPanel = (panelId) => {
    if (panelId === 'cast') setCastLoaded(true);
    dock.focusPanel(panelId);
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
          subtitle={subtitle}
          actions={
            <>
              <span
                role="status"
                className={`text-[11px] max-2xl:sr-only ${draft.dirty ? 'text-port-warning' : 'text-port-text-muted'}`}
              >
                {draft.switchingDraft
                  ? 'Creating version…'
                  : draft.dirty
                    ? 'Unsaved changes · Save before creating a version or preparing media.'
                    : 'Saved in Writers Room'}
              </span>
              <details className="relative">
                <summary className="port-studio-btn cursor-pointer">Project</summary>
                <div className="absolute right-0 z-30 mt-1 w-64 max-w-[calc(100vw-1rem)] space-y-2 rounded border border-port-border bg-port-card p-3 shadow-lg">
                  {/* A screenplay is a Writers Room work, so this is the same thread the Writers Room shows. */}
                  <RecordThreadsStrip kind="work" id={workId} label={data.title} className="flex-col items-start" developedFrom />
                  {rename ? <form className="flex flex-wrap items-center gap-1" onSubmit={async event => {
                    event.preventDefault();
                    if (!draft.title.trim()) return;
                    await draft.commitTitle();
                    setRename(false);
                  }}>
                    <input aria-label="Film title" className="w-full rounded border border-port-border bg-port-bg px-2 text-xs" maxLength={300} value={draft.title} onChange={event => draft.setTitle(event.target.value)} />
                    <button type="submit" className="port-studio-btn" disabled={!draft.title.trim()}>Rename</button>
                    <button type="button" className="port-studio-btn" onClick={() => { draft.setTitle(data.title); setRename(false); }}>Cancel</button>
                  </form> : <button type="button" aria-label={`Rename ${data.title}`} className="port-studio-btn" disabled={busy} onClick={() => setRename(true)}>Rename film</button>}
                  <label className="flex flex-col gap-1 text-xs">Project status
                    <select className="min-h-7 rounded border border-port-border bg-port-bg px-1 text-xs pointer-coarse:min-h-11" disabled={busy} value={draft.status || 'drafting'} onChange={event => draft.commitStatus(event.target.value)}>
                      {Object.entries(STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </label>
                  <FilmReleaseLink work={data} busy={busy} draft={draft} />
                  <FilmLinks work={data} busy={busy} draft={draft} />
                  <FilmSpend workId={workId} />
                  {revision && <label className="flex flex-col gap-1 text-xs">Active version
                    <select className="min-h-7 rounded border border-port-border bg-port-bg px-1 text-xs pointer-coarse:min-h-11" value={revision.id} disabled={draft.dirty || busy || soundtrack.busy || finishing.busy || previz.busy} onChange={event => {
                      const target = event.target.value;
                      const stranded = stillJobs.strandedBy(target) + clipJobs.strandedBy(target);
                      if (stranded) setPendingSwitch({ id: target, stranded });
                      else switchVersion(target);
                    }}>
                      {data.drafts.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                    </select>
                  </label>}
                  {pendingSwitch && (
                    <div role="alertdialog" aria-label="Switch version with renders in flight" className="space-y-1 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs">
                      <p>{plural(pendingSwitch.stranded, 'render')} in flight {pendingSwitch.stranded === 1 ? 'was' : 'were'} started for a version this one is not made from, so {pendingSwitch.stranded === 1 ? 'it' : 'they'} will stay in Media History instead of joining the film.</p>
                      <div className="flex gap-1">
                        <button type="button" className="port-studio-btn" onClick={() => { const { id } = pendingSwitch; setPendingSwitch(null); switchVersion(id); }}>Switch anyway</button>
                        <button type="button" className="port-studio-btn" onClick={() => setPendingSwitch(null)}>Cancel</button>
                      </div>
                    </div>
                  )}
                </div>
              </details>
              {script ? (
                <button
                  type="button"
                  className="port-studio-btn"
                  disabled={!ready}
                  onClick={() => onView((selected || plan.scenes[0]).sceneId, false)}
                >
                  Rehearse
                </button>
              ) : (
                <button
                  type="button"
                  className="port-studio-btn"
                  onClick={() => onView(ready && (!shotId || selected) ? playingShotRef.current : undefined, true)}
                >
                  Read &amp; edit script
                </button>
              )}
              <button
                type="button"
                className={`port-studio-btn ${draft.dirty ? 'port-studio-btn-primary' : ''}`}
                disabled={!draft.dirty || busy}
                onClick={draft.handleSave}
              >
                {draft.saving ? 'Saving…' : 'Save script'}
              </button>
              <button
                type="button"
                className="port-studio-btn"
                disabled={draft.dirty || busy || soundtrack.busy || finishing.busy || previz.busy}
                onClick={() => draft.handleSnapshot()}
              >
                New version
              </button>
              <button
                type="button"
                className="port-studio-btn"
                aria-expanded={castLoaded}
                onClick={handleOpenCast}
              >
                Cast
              </button>
              <button
                type="button"
                className="port-studio-btn"
                onClick={() => downloadBlob(draft.body, `${data.title}.fountain`, 'text/plain')}
              >
                Export .fountain
              </button>
              <FilmChapters key={revision?.id} workId={workId} workTitle={data.title} body={draft.body} plan={plan} disabled={busy}
                revision={revision} auditioning={hasUnsavedDefaultTake(plan.scenes, takes)} cutDisabled={draft.dirty || busy || soundtrack.busy || finishing.busy}
                onChange={replaceBody} onJump={(id) => onView(id, script)} />
              <details className="relative">
                <summary className="port-studio-btn cursor-pointer">Export bundle</summary>
                <div className="absolute right-0 z-30 mt-1 w-64 max-w-[calc(100vw-1rem)] rounded border border-port-border bg-port-card p-3 shadow-lg">
                  <p className="mb-2 text-xs text-port-text-muted">Preview, not a full backup. Voice assets are not included; verify bindings after import. External links and pending requests are kept as inactive references.</p>
                  {developmentCount > 0 && (
                    <p role="status" className="mb-2 text-xs text-port-warning">
                      {plural(developmentCount, 'Development file')} {developmentCount === 1 ? 'stays' : 'stay'} on this machine and {developmentCount === 1 ? 'is' : 'are'} not included. Download the originals you need from the Development panel.
                    </p>
                  )}
                  <a className="port-studio-btn aria-disabled:opacity-50" aria-disabled={draft.dirty || busy || soundtrack.busy || finishing.busy || previz.busy}
                    href={draft.dirty || busy || soundtrack.busy || finishing.busy || previz.busy ? undefined : `/api/writers-room/works/${encodeURIComponent(workId)}/film-bundle-stream`}
                    download="portos-film.zip">Download bundle (preview)</a>
                </div>
              </details>
              <Link to={editPath(workId)} className="port-studio-btn max-lg:hidden" title="Edit in Writers Room">
                Writers Room
              </Link>
              <DockLayoutMenu
                presets={FILM_LAYOUT_PRESETS}
                activePresetId={dock.activePresetId}
                panels={FILM_PANEL_META}
                onApplyPreset={dock.applyPreset}
                onFocusPanel={handleFocusPanel}
                onResetLayout={dock.resetLayout}
                label="Film workspace layout"
              />
            </>
          }
        />
      }
      bodyClassName="flex flex-1 flex-col min-h-0 overflow-hidden"
    >
      {data.filmBundle?.catalogReport?.some(item => item.referenceMismatch || item.metadataMismatch) && (
        <p role="status" className="shrink-0 px-3 py-1 text-xs text-port-warning">
          Imported reference media is retained. Catalog details or reference images differ or could not be verified; review them before rerendering.
        </p>
      )}
      {data.filmBundle?.voiceBindings?.length > 0 && (
        <p role="status" className="shrink-0 px-3 py-1 text-xs text-port-warning">
          Imported voice bindings have not been verified on this installation. Voice models and recordings are not included; review these before generating speech:{' '}
          {data.filmBundle.voiceBindings.map(binding => {
            const character = data.filmBundle.sourceBibles?.characters?.find(item => item.id === binding.characterId);
            return `${character?.name ? `${character.name}: ` : ''}${binding.voiceId}`;
          }).join(', ')}.
        </p>
      )}
      {data.filmBundle?.sourceVideoHistory?.length > 0 && (
        <p role="status" className="shrink-0 px-3 py-1 text-xs text-port-warning">
          Collection videos have new local playback entries. Their original history and external links are retained as source metadata.
        </p>
      )}
      {(data.filmBundle?.sourceCollection?.universeId || data.filmBundle?.sourceCollection?.seriesId || data.filmBundle?.sourceCollection?.primaryInstanceId) && (
        <p role="status" className="shrink-0 px-3 py-1 text-xs text-port-warning">
          The source collection’s external owner or machine link was retained as metadata and needs review.
        </p>
      )}
      {sync.elsewhere && (
        <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-1 text-xs text-port-warning">
          <span>Saved text changed elsewhere</span>
          <button type="button" className="port-studio-btn" disabled={writing} onClick={sync.reload}>Reload (discard mine)</button>
          <button type="button" className="port-studio-btn" onClick={sync.keepEditing}>Keep editing (cannot save until reloaded)</button>
          <button type="button" className="port-studio-btn" onClick={copyMine}>Copy my text</button>
        </div>
      )}
      <UnsavedChangesConfirm
        guard={draft.routeGuard}
        when={!busy}
        question="Discard your unsaved screenplay changes?"
        label="Discard screenplay changes"
        onDiscard={draft.discardAndExit}
      />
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
        drafts={data.drafts || []}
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
        saving={draft.saving}
        onSave={draft.handleSave}
        dirty={draft.dirty}
        onChange={editBody}
        onReplaceBody={replaceBody}
        onView={onView}
        playingShotRef={playingShotRef}
        dockLayout={dock.layout}
        onDockLayoutChange={dock.setLayout}
        castLoaded={castLoaded}
        onLoadCast={() => setCastLoaded(true)}
        missing={<p>Shot unavailable in this draft. <Link className={link} to={base}>Open from the start</Link></p>}
        worldStyle={data.imageStyle?.prompt || ''}
        generateBlocked={draft.dirty || busy}
        onGenerate={(kind, mediaPrompt, shot, referenceFiles = []) => navigate(filmGeneratorPath(kind, workId, data.activeDraftVersionId, shot, finishing.frame), { state: { mediaPrompt, mediaReferenceFiles: referenceFiles } })}
      />
    </PageLayout>
  );
}

export default function Film({ script = false }) {
  const { workId, shotId } = useParams();
  return workId ? <FilmWork key={workId} workId={workId} shotId={shotId} script={script} /> : <FilmLibrary />;
}
