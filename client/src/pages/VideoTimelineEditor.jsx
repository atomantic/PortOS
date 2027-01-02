import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { BackLink, Link, Navigate, useNavigate, useParams, useSearchParams } from '../lib/router/index.js';
import { ArrowLeft, Clapperboard, Loader2, Save, Settings as SettingsIcon, Sparkles, Undo2 } from '../components/icons';
import TimelineFilmAdoption from '../components/videoTimeline/TimelineFilmAdoption.jsx';
import TimelineDuplicate from '../components/videoTimeline/TimelineDuplicate.jsx';
import TimelineFrameControl from '../components/videoTimeline/TimelineFrameControl.jsx';
import RenderDownloads from '../components/media/RenderDownloads.jsx';
import VideoTimelineRedoButton from '../components/videoTimeline/VideoTimelineRedoButton.jsx';
import MediaSettingsDrawer from '../components/settings/MediaSettingsDrawer';
import PageSkeleton from '../components/ui/PageSkeleton';
import ListLoadError from '../components/ui/ListLoadError';
import LoadFailedState from '../components/ui/LoadFailedState';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import { VideoTimelineInspector } from '../components/videoTimeline/VideoTimelineInspector';
import VideoTimelineClipTiming from '../components/videoTimeline/VideoTimelineClipTiming';
import VideoTimelineClipEffects from '../components/videoTimeline/VideoTimelineClipEffects';
import GlitchPreview from '../components/videoEditor/GlitchPreview.jsx';
import FitMusicToCut from '../components/videoTimeline/FitMusicToCut';
import VideoTimelineLibrary from '../components/videoTimeline/VideoTimelineLibrary';
import VideoTimelineAttachment from '../components/videoTimeline/VideoTimelineAttachment';
import VideoTimelineAttachmentConfirm from '../components/videoTimeline/VideoTimelineAttachmentConfirm';
import useSourceMonitor from '../components/videoTimeline/useSourceMonitor.js';
import { formatPercent, formatTimecode, plural, timeAgo } from '../lib/formatters';
import { modKey } from '../lib/platform';
import { commitOnEnterToGroup, focusGroup, passPointerFocusProps } from '../lib/a11yKeyboard';
import { bedAssetId, historySourceDuration, resolvePlaybackLanes, timelineCanvas, timelineDuration, timelineFps } from '../lib/videoTimelineModel';
import { getWritersRoomWork } from '../services/apiWritersRoom.js';
import TimelineProposalDrawer from '../components/videoTimeline/TimelineProposalDrawer';
import VideoTimelineWorkspace from '../components/videoTimeline/VideoTimelineWorkspace';
import RenderPracticeOffer from '../components/meatspace/post/RenderPracticeOffer.jsx';
import { useTimelineProjectData } from '../components/videoTimeline/useTimelineProjectData';
import { useTimelineRenderJob } from '../components/videoTimeline/useTimelineRenderJob';
import useRecordTitle from '../hooks/useRecordTitle.js';
import useSwapFocus from '../hooks/useSwapFocus.js';
import useBoardUndoShortcut from '../hooks/useBoardUndoShortcut.js';

const desktopTimelineLayout = () => (
  typeof window === 'undefined' || window.matchMedia('(min-width: 64rem)').matches
);

export default function VideoTimelineEditor() {
  const { projectId, workId } = useParams();
  return <>
    <h1 className="sr-only">{workId ? 'Film cut editor' : 'Video timeline editor'}</h1>
    <GlitchPreview><TimelineProjectEditor key={`${workId || ""}:${projectId}`} projectId={projectId} workId={workId} /></GlitchPreview>
  </>;
}

function TimelineProjectEditor({ projectId, workId }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const settingsOpen = searchParams.get('settings') === '1';
  const openSettings = () => setSearchParams(prev => { const next = new URLSearchParams(prev); next.set('settings', '1'); return next; }, { preserveScroll: true });
  const suggestOpen = searchParams.get('suggest') === '1';
  const showSuggest = (open) => setSearchParams(prev => { const next = new URLSearchParams(prev); if (open) next.set('suggest', '1'); else next.delete('suggest'); return next; }, open ? { preserveScroll: true } : { replace: true, stepBack: true });
  const closeSettings = () => setSearchParams(prev => { const next = new URLSearchParams(prev); next.delete('settings'); return next; }, { replace: true, stepBack: true });
  const {
    project, loading, error, refresh, lanes, selection, selected, metaFor, imageFor, library,
    setSelection, updateLanes, patchLane, moveSegment, cutSegment, removeFromLane: removeEntry, undoList, nameDraft, setNameDraft, renameProject, removeFinishing, storedCanvas, storedFps, changeFrame,
    clipsStatus, retryClips, isSegmentMissing, isOverlayMissing, isBedMissing, bedName, entryName, attachmentEdit, save, sourceEdit,
  } = useTimelineProjectData(projectId);
  useRecordTitle(project && project.id === projectId ? project.name : undefined);
  const filmWorkId = project?.source?.kind === 'film' ? project.source.workId : null;
  const [filmOwner, setFilmOwner] = useState(null);
  const filmTitle = filmOwner?.id === filmWorkId ? filmOwner.title : '';
  const [ownerAttempt, setOwnerAttempt] = useState(0);
  const retryOwner = () => { setFilmOwner(null); setOwnerAttempt((n) => n + 1); };
  useEffect(() => {
    if (!filmWorkId) return undefined;
    const controller = new AbortController();
    getWritersRoomWork(filmWorkId, { signal: controller.signal, silent: true })
      .then(work => { if (!controller.signal.aborted) setFilmOwner({ id: filmWorkId, title: work?.title || '', adopted: work?.timelineImport?.projectId === projectId }); }, (error) => {
        // Only a 404 says the owner is gone. Anything else can be tried again.
        if (!controller.signal.aborted) setFilmOwner({ id: filmWorkId, adopted: false, error: error?.status === 404 ? null : error });
      });
    return () => controller.abort();
  }, [filmWorkId, projectId, ownerAttempt]);
  const { saveError, hasConflict, unsaved, savePending, routeGuard, retrySave, keepMyVersion, loadSavedVersion, discardAndExit, flushForRender } = save;
  const nameChanged = nameDraft !== project?.name;
  const { segments, overlays, audio } = lanes;
  const { handleRender, handleCancel, starting, renderJobId, renderProgress, canceling, lastRender, unchanged, dismissUnchanged } = useTimelineRenderJob({
    projectId, project, hasSegments: segments.length > 0, flushForRender,
  });
  const [showLibrary, setShowLibrary] = useState(desktopTimelineLayout);
  const toggleLibrary = () => {
    const show = !showLibrary;
    flushSync(() => setShowLibrary(show));
    if (!show) return;
    // Stacked, the library opens below the lanes and the inspector, out of sight on a phone.
    const library = document.getElementById('timeline-library');
    if (library.getBoundingClientRect().top > library.parentElement.getBoundingClientRect().top) library.scrollIntoView({ block: 'nearest' });
  };
  const sourceMonitor = useSourceMonitor();
  const matchFrameInSource = (clip, options) => {
    flushSync(() => setShowLibrary(true));
    sourceMonitor.openSource(clip, options);
  };
  const inspectorRef = useRef(null);
  // The pressed button goes away with the entry, or with its fields in the inspector. The keyboard stays at the lanes.
  const removeFromLane = useCallback((lane, key) => {
    const focused = document.activeElement;
    if (removeEntry(lane, key) === false) return;
    if (inspectorRef.current?.contains(focused) || focused.closest('[data-entry-key]')) focusGroup(document.getElementById('timeline-lanes'));
  }, [removeEntry]);
  const renderButtonRef = useSwapFocus(unchanged || !!renderJobId);

  // Placement callbacks in the library read the live playhead without
  // subscribing the whole editor to the preview's animation-frame state.
  const playheadRef = useRef(0);
  // Lets the cut and the library stop each other, and the inspector show an effect at its place in the paused cut.
  const playersRef = useRef({ stopCut: null, showAt: null, stopLibrary: null, stopSource: null, stopFit: null });
  // Real lengths the browser measured for the beds' audio files, keyed by asset
  // identity (`music/<file>`). The preview resolves each placement against its
  // file's length exactly as the export's probe does; an asset with no entry
  // (metadata not loaded yet, or the load failed) keeps its authored span.
  const [bedDurations, setBedDurations] = useState({});

  // What the export will actually render: the authored lanes resolved against
  // the history clips' real lengths and the beds' measured file lengths, by the
  // same rules `resolveTimeline` applies server-side. Playback, block lengths,
  // fades and overlay timing all read THESE; the inspector and the save path
  // keep reading the authored `lanes`, so nothing probe-derived is persisted.
  const resolveLanes = useCallback((authored) => resolvePlaybackLanes(authored, {
    sourceDurationFor: (clipId) => historySourceDuration(metaFor(clipId)),
    bedDurationFor: (track) => bedDurations[bedAssetId(track)] ?? null,
  }), [metaFor, bedDurations]);
  const playback = useMemo(() => resolveLanes(lanes), [lanes, resolveLanes]);
  const playSegments = playback.segments;
  const playTracks = playback.audio.tracks;

  const total = useMemo(() => timelineDuration(playSegments), [playSegments]);
  const canvas = useMemo(() => timelineCanvas(segments, metaFor, storedCanvas), [segments, metaFor, storedCanvas]);

  // BedAudio reports a file's measured length here. Identical reports bail out
  // so a re-fired `loadedmetadata` doesn't re-derive the playback lanes.
  const reportBedDuration = useCallback((assetId, seconds) => {
    setBedDurations((prev) => (prev[assetId] === seconds ? prev : { ...prev, [assetId]: seconds }));
  }, []);
  // Forget a file's length once no bed uses it: a removed bed's measurement must
  // not resolve a later placement before that placement has loaded its own.
  useEffect(() => {
    const used = new Set(audio.tracks.map(bedAssetId));
    setBedDurations((prev) => {
      const stale = Object.keys(prev).filter((id) => !used.has(id));
      if (stale.length === 0) return prev;
      const next = { ...prev };
      for (const id of stale) delete next[id];
      return next;
    });
  }, [audio.tracks]);

  const clipIndex = selection?.lane === 'segment' ? segments.findIndex((segment) => segment._key === selection.key) : -1;
  // `inPlace`: changed from a control the user is already on (an inspector button, or an add in the library), so the page stays put.
  const stepClip = (delta) => setSelection({ lane: 'segment', key: segments[clipIndex + delta]._key, show: true, inPlace: true });
  const moveClip = (delta, held) => {
    // The preview and the lanes follow the clip to its new place, and back.
    const select = { ...selection, show: true, inPlace: true };
    moveSegment(clipIndex, clipIndex + delta, { select, held, onApplied: () => setSelection(select) });
  };

  // The panel plays both cuts, and a link or the browser's Forward opens it too. `stopLibrary` also stops the source monitor.
  useEffect(() => {
    if (!suggestOpen) return;
    const { stopCut, stopLibrary, stopFit } = playersRef.current;
    stopCut?.();
    stopLibrary?.();
    stopFit?.();
  }, [suggestOpen]);

  const ready = !loading && !error && !!project;
  useBoardUndoShortcut({ locked: !ready || settingsOpen || suggestOpen, boardUndo: undoList, undoing: false, onUndo: undoList.undo, onRedo: undoList.redo, fromChoices: true });
  useEffect(() => {
    const inspector = inspectorRef.current;
    // Only a tap on a clip in the lanes (no `inPlace`) brings the inspector into view.
    if (!ready || !selection || selection.inPlace || !inspector) return;

    // A stacked inspector starts below the grid's first row. Let the browser
    // reveal it only as far as needed within the media page's scroll area.
    if (inspector.getBoundingClientRect().top > inspector.parentElement.getBoundingClientRect().top) {
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      inspector.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'instant' : 'smooth' });
    }
  }, [ready, selection]);

  // Keep the workspace's clock and zoom mounted through same-project reloads.
  if (ready && workId && (!project.source?.adoptedTimeline || project.source.workId !== workId)) {
    return <LoadFailedState title="This cut does not belong to this Film." />;
  }
  if (ready && workId && filmOwner?.id !== workId) return <p role="status">Checking Film owner…</p>;
  if (ready && workId && filmOwner.error) {
    return <LoadFailedState title="Could not check the Film owner." hint={filmOwner.error.message} onRetry={retryOwner} />;
  }
  if (ready && workId && !filmOwner.adopted) {
    return <div className="space-y-2"><LoadFailedState title="The Film owner is unavailable." /><Link to={`/media/timeline/${encodeURIComponent(projectId)}`} className="port-btn port-btn-secondary">Open original timeline</Link></div>;
  }
  if (ready && !workId && project.source?.adoptedTimeline && filmOwner?.id === filmWorkId && filmOwner.adopted && !unsaved && !savePending && !nameChanged) {
    return <Navigate replace to={`/film/${encodeURIComponent(project.source.workId)}/cut/${encodeURIComponent(projectId)}`} />;
  }

  return (
    <>
      {loading && (
        <PageSkeleton
          label="Loading timeline project"
          headerRowClass="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-port-border"
          titleWidthClass="w-56"
          cards={3}
          sidebar={false}
        />
      )}
      {!loading && !ready && (
        <div className="text-center">
          {error?.status === 404
            ? <LoadFailedState title="This timeline no longer exists." />
            : <LoadFailedState title="Could not load the timeline" hint={error?.message} onRetry={refresh} />}
          <BackLink to={workId ? "/film" : "/media/timeline"} className="port-btn port-btn-primary">Back to projects</BackLink>
        </div>
      )}
      {/* The preview picture is judged here, so the theme's layers over the page go (styles/effects.css). */}
      <div className={ready ? '@container/timeline space-y-3' : 'hidden'} data-port-media-review={ready ? '' : undefined} {...passPointerFocusProps}>
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          aria-label="Timeline undo status"
          className="sr-only"
        >
          {undoList.announcement.message ? (
            <span key={undoList.announcement.id}>{undoList.announcement.message}</span>
          ) : null}
        </div>
        {ready && (
          <>
            {(saveError || (routeGuard.blocked && unsaved)) && (
              <div role="status" aria-label="Timeline save status" className="flex items-center gap-2 text-sm text-port-warning">
                <span>{saveError || 'Saving timeline changes before leaving…'}</span>
                {hasConflict ? (
                  <>
                    <button type="button" onClick={keepMyVersion} disabled={savePending} className="px-3 py-2 border border-port-border rounded disabled:opacity-50">
                      {savePending ? 'Saving…' : 'Keep my version'}
                    </button>
                    <button type="button" onClick={loadSavedVersion} disabled={savePending} className="px-3 py-2 border border-port-border rounded disabled:opacity-50">
                      Load saved version
                    </button>
                  </>
                ) : (
                  <button type="button" onClick={retrySave} disabled={savePending} className="px-3 py-2 border border-port-border rounded disabled:opacity-50">
                    {savePending ? 'Saving…' : 'Retry save'}
                  </button>
                )}
              </div>
            )}
            <UnsavedChangesConfirm
              guard={routeGuard}
              when={!savePending}
              question="Discard your unsaved timeline changes?"
              label="Discard unsaved timeline changes"
              onDiscard={discardAndExit}
            />
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-port-border">
              <div className="flex flex-wrap items-center gap-2 flex-1 basis-full sm:basis-96 min-w-[120px]">
                <BackLink
                  to={workId ? "/film" : "/media/timeline"}
                  className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-port-text-muted hover:text-port-text"
                  title="Back to projects" aria-label="Back to projects"
                >
                  <ArrowLeft className="w-4 h-4" />
                </BackLink>
                <div role="group" aria-label="Project name" className="flex-1 min-w-0 sm:basis-80">
                  <input
                    type="text"
                    aria-label="Project name"
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onBlur={(e) => renameProject(e.target.value)}
                    onKeyDown={commitOnEnterToGroup}
                    className="w-full bg-transparent text-port-text font-medium text-lg focus:outline-hidden focus:bg-port-card focus:px-2 rounded transition-all"
                  />
                </div>
                <span className="text-xs text-port-text-muted hidden sm:inline truncate">
                  {plural(segments.length, 'clip')} · {plural(overlays.length, 'overlay')} · {plural(audio.tracks.length, 'audio track')} · {formatTimecode(total)}
                </span>
                {(project.source?.kind === 'film' || lanes.finishing) && (
                  <div className="flex flex-wrap items-center gap-2 basis-full sm:basis-auto">
                    {project.source?.kind === 'film' && !project.source.adoptedTimeline && (
                      <Link className="sm:shrink-0 text-xs text-port-accent hover:underline" to={`/film/${encodeURIComponent(project.source.workId)}`}>
                        From film: {filmTitle || 'Film'}
                      </Link>
                    )}
                    {lanes.finishing && (
                      <span
                        className="inline-flex shrink-0 items-center gap-1 rounded-full border border-port-border px-2 py-0.5 text-xs text-port-text-muted"
                        title="The render grades this cut with the film's look. Remove leaves the shots' own looks. Change those under Effects on each clip."
                      >
                        Film Look from Film
                        <button
                          type="button"
                          onClick={removeFinishing}
                          aria-label="Remove Film Look from this timeline"
                          disabled={!!renderJobId || starting}
                          className="px-1 text-port-text-muted hover:text-port-text disabled:opacity-40"
                        >
                          Remove
                        </button>
                      </span>
                    )}
                  </div>
                )}
                <TimelineFrameControl
                  canvas={canvas}
                  fps={timelineFps(segments, metaFor, storedFps)}
                  source={project.source}
                  onChange={changeFrame}
                />
              </div>
              {!project.source && <TimelineFilmAdoption projectId={projectId}
                disabled={!!(unsaved || savePending || nameChanged || renderJobId || starting)}
                onAdopted={filmId => navigate(`/film/${encodeURIComponent(filmId)}/cut/${encodeURIComponent(projectId)}`, { replace: true })} />}
              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                <button
                  type="button"
                  onClick={openSettings}
                  className="flex items-center gap-1.5 px-2 py-1.5 text-xs text-port-text-muted hover:text-port-text border border-port-border rounded-md hover:bg-port-border/50 pointer-coarse:min-h-11"
                  title="Media settings"
                >
                  <SettingsIcon className="w-3.5 h-3.5" aria-hidden="true" /> Settings
                </button>
                <button
                  type="button"
                  onClick={() => showSuggest(true)}
                  className="flex items-center gap-1.5 px-2 py-1.5 text-xs text-port-text-muted hover:text-port-text border border-port-border rounded-md hover:bg-port-border/50 pointer-coarse:min-h-11"
                >
                  <Sparkles className="w-3.5 h-3.5" aria-hidden="true" /> Suggest edits
                </button>
                <TimelineDuplicate projectId={projectId} flush={flushForRender} className="px-2 py-1.5 text-xs text-port-text-muted hover:text-port-text border border-port-border rounded-md pointer-coarse:min-h-11 disabled:opacity-40">Duplicate</TimelineDuplicate>
                <button
                  type="button"
                  onClick={toggleLibrary}
                  aria-expanded={showLibrary}
                  aria-controls="timeline-library"
                  className="px-2 py-1.5 text-xs text-port-text-muted hover:text-port-text border border-port-border rounded-md pointer-coarse:min-h-11"
                >
                  {showLibrary ? 'Hide library' : 'Show library'}
                </button>
                <button
                  type="button"
                  onClick={() => undoList.undo()}
                  aria-disabled={undoList.count === 0 || undefined}
                  title={undoList.label ? `Undo ${undoList.label} (${modKey}+Z)` : 'Nothing to undo'}
                  aria-label={undoList.label ? `Undo ${undoList.label}` : 'Undo'}
                  className="flex items-center justify-center gap-1.5 px-2 py-1.5 text-xs text-port-text-muted hover:text-port-text border border-port-border rounded-md hover:bg-port-border/50 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                >
                  <Undo2 className="w-3.5 h-3.5" aria-hidden="true" /> <span className="hidden sm:inline">Undo</span>
                </button>
                <VideoTimelineRedoButton history={undoList} />
                {!saveError && (
                  <button type="button" className="port-studio-btn text-xs" disabled={(!unsaved && !nameChanged) || savePending}
                    onClick={() => { if (nameChanged) renameProject(nameDraft); if (unsaved) retrySave(); }}
                    title="Timeline edits save automatically. Save pending edits now.">
                    <Save className="h-3.5 w-3.5" aria-hidden="true" />
                    {savePending ? 'Saving…' : unsaved || nameChanged ? 'Save now' : 'Saved'}
                  </button>
                )}
                <button
                  ref={renderJobId ? undefined : renderButtonRef}
                  type="button"
                  title="Render timeline to MP4"
                  onClick={() => handleRender()}
                  disabled={segments.length === 0 || !!renderJobId || starting}
                  className="port-btn port-btn-primary"
                >
                  {renderJobId || starting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Clapperboard className="w-4 h-4" />}
                  {renderJobId ? `Rendering ${formatPercent(renderProgress * 100, { decimals: 0 })}` : starting ? 'Starting…' : 'Render'}
                </button>
                {renderJobId && (
                  <button
                    ref={renderButtonRef}
                    type="button"
                    onClick={handleCancel}
                    disabled={canceling}
                    className="px-3 py-1.5 border border-port-border rounded-md text-sm text-port-text-muted hover:text-port-text disabled:opacity-40 disabled:cursor-not-allowed pointer-coarse:min-h-11"
                  >
                    {canceling ? 'Canceling…' : 'Cancel render'}
                  </button>
                )}
                {(renderJobId || starting) && <RenderPracticeOffer />}
              </div>
              {!renderJobId && !starting && (lastRender ? (
                <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label="Last rendered MP4">
                  <Link
                    to={`/media/history?preview=${encodeURIComponent(`video:${lastRender.historyId}`)}`}
                    className="inline-flex items-center text-xs text-port-accent hover:underline pointer-coarse:min-h-11"
                  >
                    Open last render ({timeAgo(lastRender.at)})
                  </Link>
                  <RenderDownloads name={project.name} lastRender={lastRender}
                    stale={unsaved || savePending || project.cutEditedAt > (lastRender.sourceUpdatedAt ?? lastRender.at)} />
                </div>
              ) : segments.length > 0 && (
                <p className="text-xs text-port-text-muted">Render to create a downloadable MP4.</p>
              ))}
            </div>
            {clipsStatus.error && (
              <ListLoadError what="the clips of this timeline" error={clipsStatus.error} onRetry={retryClips} retrying={clipsStatus.retrying} />
            )}
            {unchanged && (
              <InlineConfirmRow
                autoFocus
                dismissOnEscape
                question="This cut has not changed since its last render."
                confirmText="Render again"
                tone="warning"
                onConfirm={() => handleRender({ again: true })}
                onCancel={dismissUnchanged}
              />
            )}
            {attachmentEdit.pending && (
              <VideoTimelineAttachmentConfirm pending={attachmentEdit.pending} entryName={entryName} onApply={attachmentEdit.apply} onCancel={attachmentEdit.cancel} />
            )}
          </>
        )}
        {/* Each side rail and gap needs to fit alongside a 480px workspace. */}
        <div className={`grid grid-cols-1 ${
          showLibrary
            ? '@[1004px]/timeline:grid-cols-[260px_minmax(0,1fr)_240px]'
            : '@[732px]/timeline:grid-cols-[minmax(0,1fr)_240px]'
        } items-start gap-3 min-h-[400px]`}>
          <VideoTimelineWorkspace
            visible={ready}
            lanes={lanes}
            playSegments={playSegments}
            playTracks={playTracks}
            total={total}
            canvasAspect={canvas.width / canvas.height}
            storedFps={storedFps}
            playheadRef={playheadRef}
            playersRef={playersRef}
            reportBedDuration={reportBedDuration}
            metaFor={metaFor}
            selection={selection}
            setSelection={setSelection}
            patchLane={patchLane}
            removeFromLane={removeFromLane}
            moveSegment={moveSegment}
            cutSegment={cutSegment}
            isSegmentMissing={isSegmentMissing}
            isOverlayMissing={isOverlayMissing}
            isBedMissing={isBedMissing}
            bedName={bedName}
            bedDurationFor={(track) => bedDurations[bedAssetId(track)]}
            imageFor={imageFor}
            finishing={lanes.finishing}
            onMatchFrame={matchFrameInSource}
          />

          {ready && (
            <VideoTimelineInspector
              ref={inspectorRef}
              selected={selected}
              lane={selection?.lane}
              position={{ index: clipIndex, count: segments.length }}
              onStep={stepClip}
              onMove={moveClip}
              clipVolume={audio.clipVolume}
              metaFor={metaFor}
              imageFor={imageFor}
              bedName={bedName}
              isSegmentMissing={isSegmentMissing}
              playheadRef={playheadRef}
              timingPanel={clipIndex >= 0 && <VideoTimelineClipTiming segment={segments[clipIndex]} source={project.source} patchLane={patchLane} />}
              effectsPanel={clipIndex >= 0 && (
                <VideoTimelineClipEffects
                  key={selection.key} segment={segments[clipIndex]} index={clipIndex} segments={playSegments} storedFps={storedFps} source={project.source} finishing={lanes.finishing}
                  metaFor={metaFor} playheadRef={playheadRef} playersRef={playersRef} patchLane={patchLane}
                />
              )}
              linkPanel={selected && selection.lane !== 'segment' && (
                <VideoTimelineAttachment key={`attachment-${selected._key}`} lane={selection.lane} entry={selected} segments={playSegments} playheadRef={playheadRef} entryName={entryName} patchLane={patchLane} />
              )}
              patchLane={patchLane}
              removeFromLane={removeFromLane}
              updateLanes={updateLanes}
              bedTools={selection?.lane === 'audio' && selected && !isBedMissing(selected) && segments.length > 0 ? (
                <FitMusicToCut
                  key={selected._key} projectId={projectId} bed={selected} bedName={bedName(selected)} tracks={audio.tracks} total={total}
                  flush={flushForRender} playersRef={playersRef} refreshLibrary={library.retryMusic} updateLanes={updateLanes}
                />
              ) : null}
              segments={segments}
              storedFps={storedFps}
            />
          )}
          {/* The library follows the settings when stacked and moves into
              the left rail once all three columns fit. */}
          {ready && showLibrary && (
            <VideoTimelineLibrary
              library={library}
              playheadRef={playheadRef}
              playersRef={playersRef}
              total={total}
              monitor={{ ...sourceMonitor, sourceEdit, metaFor, onLoadSaved: loadSavedVersion }}
            />
          )}
        </div>
      </div>
      <MediaSettingsDrawer open={settingsOpen} onClose={closeSettings} />
      {project && (
        <TimelineProposalDrawer
          open={suggestOpen}
          onClose={() => showSuggest(false)}
          project={project}
          save={save}
          selectedIndex={clipIndex}
          preview={{ lanes, resolveLanes, canvas: storedCanvas, finishing: lanes.finishing, metaFor, imageFor, isSegmentMissing, reportBedDuration }}
        />
      )}
    </>
  );
}
