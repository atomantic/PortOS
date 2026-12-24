import ContinuityReportBadge from '../../continuity/ContinuityReportBadge.jsx';
import ShotContinuityLedger from '../../continuity/ShotContinuityLedger.jsx';
import { Suspense, useCallback, useId, useRef, useState } from 'react';
import { AlertTriangle } from '../../icons';
import { Link } from '../../../lib/router/index.js';
import { shotSheetDrivesPrompt } from '../../../../../server/lib/musicVideo/musicVideoShotSheet.js';
import { resolveSourceTake } from '../../../../../server/lib/musicVideo/musicVideoSourceTake.js';
import { isPreMusicShot } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';
import { MUSIC_VIDEO_VISUAL_LAYERS, sceneHasAuthoredSpan, sceneVisualLayer } from '../../../lib/musicVideoLayers.js';
import { isEndFrameImageEffect } from '../../../../../server/lib/musicVideo/musicVideoImageEffects.js';
import { isPerformanceScene } from '../../../lib/musicVideoShotTiming.js';
import { lastFailureStands, sceneAttention, selectedFrameReadiness } from '../../../lib/musicVideoSceneAttention.js';
import useSceneClipPlayback from './useSceneClipPlayback.js';
import { useVideoFileSrc } from '../../../hooks/useVideoFileSrc.js';
import TabPills, { tabButtonId } from '../../ui/TabPills.jsx';
import SceneFrames from './SceneFrames.jsx';
import ShotReferenceReview from '../shot/ShotReferenceReview.jsx';
import SceneClipCoverageNotice from './SceneClipCoverageNotice.jsx';
import SceneRejectUnused from './SceneRejectUnused.jsx';
import ShotStoryboardPanel from '../shot/ShotStoryboardPanel.jsx';
import { lastRenderTarget } from './SceneRenderTarget.jsx';
import SceneHeaderControls from './SceneHeaderControls.jsx';
import { ScenePromptField } from './ScenePromptField.jsx';
import SceneVideoTakesSection from './SceneVideoTakesSection.jsx';
import { lazyWithReload } from '../../../lib/lazyWithReload.js';
import { CHECK_AGAIN_TITLE, DOWNLOAD_FIELDS, normalizeSceneCardProps } from './sceneCardProps.js';
import { buildSceneRenderPlan } from './sceneCardRenderPlan.js';
import { shotCardRequestProblem } from './SceneRenderInputs.jsx';
import useModelInputPreview from '../../../hooks/useModelInputPreview.js';
import { previewVideoPrompt } from '../../../services/apiImageVideo.js';
import FfmpegSettingsLink from '../../ui/FfmpegSettingsLink.jsx';

// The settings groups are the card's heaviest half and sit beside the picture, so they ship as their own
// chunk fetched with the card. The clip preview stays static: its <video> must be mounted with the card
// to deliver its metadata to this card's playback hook.
const SceneSettingsGroups = lazyWithReload(() => import('./SceneSettingsGroups.jsx'));
// Closed-by-default editors load on first open, keeping them out of the shot card chunk.
const SceneGreyboxMotion = lazyWithReload(() => import('./SceneGreyboxMotion.jsx'));
const SceneTakePicker = lazyWithReload(() => import('./SceneTakePicker.jsx'));

function SceneAboveBodyNotices({
  scene, project, layer, locked, songChange, storyboardId, storyboardShot,
  clipPlayback, showSongRevision, showSpanWarning,
  onEditLocal, applyPatch, moveEnd, onStoryboardBoard,
}) {
  // These rows sit above the card body in their own fieldset, so a locked shot still disables them.
  // Do not move them into the body's fieldset: Chrome 149 lays the @container body out at 0×0
  // when the coverage notice is inserted above it there (fixed by Chrome 159).
  if (!showSongRevision && !storyboardShot && !clipPlayback.underCovered && !showSpanWarning) return null;
  const spanKind = { card: 'title card', code: 'code-drawn shot' }[layer] || 'still';
  return (
    <fieldset disabled={locked} className="min-w-0 space-y-3">
      {showSongRevision && (
        <p className="break-words text-[11px] text-port-warning">
          {songChange.status === 'new'
            ? 'New shot for lines the revised song added.'
            : `Before the song revision: ${songChange.previousLyricText ? `♪ ${songChange.previousLyricText}` : 'instrumental'}`}
        </p>
      )}
      {/* The storyboard panel this shot is drawn from, first: shots and panels are linked 1:1. */}
      <ShotStoryboardPanel projectId={project?.id} storyboardId={storyboardId} scene={scene} linked={storyboardShot}
        onSceneUpdated={onEditLocal} onUnlink={() => applyPatch({ panelId: null, panelRev: null, panelArt: null })} onBoard={onStoryboardBoard} />
      <SceneClipCoverageNotice scene={scene} playback={clipPlayback} onChange={applyPatch} moveEnd={moveEnd} />
      {showSpanWarning && (
        <p role="alert" className="text-[11px] text-port-warning">
          Set a start and end — a {spanKind} runs for exactly its span.
        </p>
      )}
    </fieldset>
  );
}

function SceneFailureBanner({ failure, renderBlocked, videoRefusal, sourceWindow, tierChoices, generateVideo, onCheckAgain, onRetryFrame, onRetryEndFrame }) {
  if (!failure) return null;
  const isVideo = failure.lane === 'video';
  const isEndFrame = !isVideo && failure.slot === 'end';
  return (
    <div role="alert" className="mt-1 flex flex-wrap items-start gap-2 rounded border border-port-error/40 bg-port-error/10 px-2 py-1 text-xs text-port-error">
      <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 basis-40 break-words">
        {isVideo ? 'Video failed' : isEndFrame ? 'End frame render failed' : 'Frame failed'}: {failure.error}
        <FfmpegSettingsLink error={failure.error} />
        {(failure.mode || failure.model) && <span className="block text-port-text-muted" data-testid="scene-failure-backend">{[failure.mode, failure.model].filter(Boolean).join(' · ')}</span>}
      </span>
      {failure.jobId && (
        <Link to={`/media/${isVideo ? 'video' : 'image'}?job=${encodeURIComponent(failure.jobId)}`}
          className="inline-flex min-h-[44px] shrink-0 items-center rounded border border-port-error/40 px-2 py-1 font-medium hover:bg-port-error/10 pointer-fine:sm:min-h-0">
          Open job
        </Link>
      )}
      {isVideo && onCheckAgain && (
        <button type="button" onClick={onCheckAgain} title={CHECK_AGAIN_TITLE}
          className="inline-flex min-h-[44px] shrink-0 items-center rounded border border-port-error/40 px-2 py-1 font-medium hover:bg-port-error/10 pointer-fine:sm:min-h-0">
          Check again (no new charge)
        </button>
      )}
      <button type="button"
        onClick={() => {
          // #16178: repeat the failed tier; a failure with none recorded retries the cheap draft on a tiered lane.
          if (isVideo) { generateVideo(tierChoices ? failure.tier || 'draft' : null); return; }
          if (sourceWindow) return;
          if (isEndFrame) { onRetryEndFrame(); return; }
          onRetryFrame();
        }}
        disabled={(isVideo && renderBlocked) || (!isVideo && !!sourceWindow)}
        title={isVideo ? videoRefusal || undefined : undefined}
        className="inline-flex min-h-[44px] shrink-0 items-center rounded border border-port-error/40 px-2 py-1 font-medium enabled:hover:bg-port-error/10 disabled:opacity-50 pointer-fine:sm:min-h-0">
        Retry
      </button>
    </div>
  );
}

/**
 * One scene on the board: ordering/delete, the shot + reference-frame prompts
 * (optimistic local edit, PATCH on blur), the authored timeline span, and the
 * per-scene reference-frame / clip render controls.
 *
 * Accepts domain-grouped props (`scene`, `project`, `position`, `composition`,
 * `media`, `takes`, `actions`, `locked`) with legacy flat-prop compatibility via
 * `normalizeSceneCardProps`.
 */
export default function SceneCard({
  scene,
  project = null,
  position: positionProp,
  composition: compositionProp,
  media: mediaProp,
  takes: takesProp,
  actions: actionsProp,
  locked = false,
  catalog = null,
  ...legacy
}) {
  const { position, composition, media, takes, actions } = normalizeSceneCardProps({
    position: positionProp, composition: compositionProp, media: mediaProp, takes: takesProp, actions: actionsProp, ...legacy,
  });

  // Keep playback mounted even when this shot shows a still or performance evidence.
  const clipPlayback = useSceneClipPlayback(scene, project?.scenes);
  const { loops, playedSec, spanExtraSec } = clipPlayback;
  const [speakerDirty, setSpeakerDirty] = useState(false);
  const [speakerSaving, setSpeakerSaving] = useState(false);
  const [clipReferenceSaveState, setClipReferenceSaveState] = useState('saved');
  const [subjectSaving, setSubjectSaving] = useState(false);
  const [referenceLane, setReferenceLane] = useState(null);
  const [referenceTarget, setReferenceTarget] = useState(null);
  const [shotSaves, setShotSaves] = useState(0);
  const [shotMoves, setShotMoves] = useState(0);
  const [failedDownloadFields, setFailedDownloadFields] = useState(() => new Set());
  // Which slot's "Swap from unused" picker is open: 'image', 'video' or null.
  const [swapKind, setSwapKind] = useState(null);
  // Fields typed in since they last loaded: a blur saves only those, so an untouched box never writes a stale copy over a newer edit made elsewhere.
  const dirtyFields = useRef(new Set());
  const markDirty = (key) => dirtyFields.current.add(key);
  const clearDirty = (key) => dirtyFields.current.delete(key);
  const [doneSaving, setDoneSaving] = useState(false);
  const doneSavePending = useRef(false);
  const [greyboxSaving, setGreyboxSaving] = useState(false);
  // Live drag preview of in-shot glitches (at/strength/color) before pointer-up/blur saves them.
  const [previewGlitches, setPreviewGlitches] = useState(null);
  const onPreviewGlitches = useCallback((glitches) => {
    setPreviewGlitches(glitches ? { sceneId: scene.sceneId, glitches } : null);
  }, [scene.sceneId]);
  const activePreviewGlitches = previewGlitches?.sceneId === scene.sceneId ? previewGlitches.glitches : null;
  // Where this shot's clip renders: the last pick made on this device, else the project's saved renderer.
  const [initialRender] = useState(() => lastRenderTarget({ performance: isPerformanceScene(scene), saved: media.falVideoSettings || {} }));
  const [renderPick, setRenderPick] = useState(initialRender.pick);
  const [renderOptions, setRenderOptions] = useState(initialRender.options);
  // The card's input toggles (SceneRenderInputs); Whole sung line also re-plans the take below.
  const [renderInputs, setRenderInputs] = useState({});
  // The Frames tab reports the image service for this shot. Retry and Clip from storyboard read it after the tab is hidden.
  const frameImageTarget = useRef(null);
  const onFrameImageTarget = useCallback((target) => { frameImageTarget.current = target; }, []);
  const withFrameTarget = (extra) => {
    const target = frameImageTarget.current;
    if (!target) return extra;
    return extra ? { ...extra, imageTarget: target } : { imageTarget: target };
  };

  const saveShot = (id, patch) => {
    const saved = actions.onSave(id, patch);
    const fields = Object.keys(patch).filter((field) => DOWNLOAD_FIELDS.has(field));
    if (!project?.id || !fields.length) return Promise.resolve(saved);
    const recordResult = (ok) => setFailedDownloadFields((current) => {
      const next = new Set(current);
      for (const field of fields) { if (ok) next.delete(field); else next.add(field); }
      return next;
    });
    if (!saved || typeof saved.then !== 'function') return Promise.resolve(saved);
    setShotSaves((n) => n + 1);
    return Promise.resolve(saved).then((result) => { recordResult(result !== false); return result; }, (err) => { recordResult(false); throw err; })
      .finally(() => setShotSaves((n) => n - 1));
  };

  const saveIfDirty = (key, patch) => {
    if (!dirtyFields.current.has(key)) return;
    dirtyFields.current.delete(key);
    saveShot(scene.sceneId, patch).then((saved) => { if (saved === false) markDirty(key); }, () => markDirty(key));
  };

  const setDone = (checked) => {
    if (locked || doneSavePending.current || !actions.onSetDone) return;
    doneSavePending.current = true;
    setDoneSaving(true);
    Promise.resolve(actions.onSetDone(scene.sceneId, checked))
      .finally(() => { doneSavePending.current = false; setDoneSaving(false); });
  };

  const applyPatch = (patch) => { actions.onEditLocal(scene.sceneId, patch); saveShot(scene.sceneId, patch).catch(() => {}); };
  // A change a route already saved (a color match's takes): shown as saved, never kept as typed text, or
  // every later reply and reload would keep this copy of the shot's takes over the server's (#16275).
  const applySaved = (patch) => (actions.onApplySaved ? actions.onApplySaved(scene.sceneId, patch) : actions.onEditLocal(scene.sceneId, patch));
  const moveCut = (move) => move && ((...args) => {
    const pending = move(...args);
    if (!pending || typeof pending.then !== 'function' || !project?.id || !clipPlayback.clipId) return pending;
    setShotMoves((n) => n + 1);
    return Promise.resolve(pending).finally(() => setShotMoves((n) => n - 1));
  });

  const layer = MUSIC_VIDEO_VISUAL_LAYERS.includes(scene.visualLayer) ? scene.visualLayer : 'footage';
  // A return plays another shot's clip. Its own frame and clip are not rendered.
  const sourceWindow = resolveSourceTake(scene, project?.scenes);
  const sourceNotice = sourceWindow ? `Plays ${sourceWindow.source?.label || 'the source shot'}'s take from ${sourceWindow.offsetSec.toFixed(2)}s` : null;
  const lead = (project?.scenes || []).filter((s) => !isPreMusicShot(s)).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .find((s) => s.videoHistoryId && sceneVisualLayer(s, { layered: composition.layered }) === 'footage');
  const leadFile = useVideoFileSrc(composition.documentComposition ? null : lead?.videoHistoryId, { geometry: true, enabled: composition.layered && layer === 'still' });
  const photoFps = composition.documentComposition ? 24 : leadFile.fps || 24;
  const fieldId = (name) => `mv-scene-${scene.sceneId}-${name}`;
  // #10297: a code shot is drawn by the composition, so it has no frame or clip to make.
  const codeShot = composition.layered && layer === 'code';
  const shownReferenceLane = codeShot || (referenceLane === 'clip' && layer !== 'footage') ? null : referenceLane;
  // The shot sheet's plan for this shot, edited here or on the sheet: one record, so both stay in sync.
  const fromSheet = shotSheetDrivesPrompt(scene);

  const basePlan = buildSceneRenderPlan({
    scene, project, layer, position, composition, media, actions,
    renderPick, renderOptions, renderInputs, sourceNotice,
    greyboxSaving, subjectSaving, speakerDirty, speakerSaving, clipReferenceSaveState,
  });

  const retryFrame = () => {
    const options = withFrameTarget(null);
    if (options) actions.onGenerateFrame?.(scene, options);
    else actions.onGenerateFrame?.(scene);
  };

  // #10152: what needs the director's attention, visible without opening the card.
  const attention = sceneAttention(scene, {
    project, layered: composition.layered, footageOptional: composition.footageOptional,
    lipSyncBackend: media.lipSyncBackend, songDurationSec: composition.songDurationSec,
    clipSec: playedSec, spanExtraSec, failed: media.failedScenes || {}, songReview: composition.songReview,
    inFlight: { frame: { [scene.sceneId]: media.generatingFrame }, endFrame: { [scene.sceneId]: media.generatingEndFrame }, video: { [scene.sceneId]: media.generatingVideo } },
    videoSettings: media.falVideoSettings, scenes: project?.scenes, assetMarks: project?.assetMarks,
  });
  const frameReadiness = selectedFrameReadiness(sourceWindow?.source && sourceWindow.referenceImageId ? sourceWindow.source : scene, {
    assetMarks: project?.assetMarks, layered: composition.layered, ...(sourceWindow && { usesEnd: false }),
  });
  const songChange = composition.songReview?.[scene.sceneId];
  // #10154: the server-persisted failure of the last render, shown until a
  // retry is in flight (or lands a take, which clears it server-side).
  // An end-frame failure stands down while the end frame re-renders, not while the start frame does.
  const failure = lastFailureStands(scene.lastFailure, { frame: media.generatingFrame, endFrame: media.generatingEndFrame, video: media.generatingVideo }) ? scene.lastFailure : null;
  // A composed still shows its picture (the still, or the still playing its image effect) in place of a clip.
  const stillPicture = composition.layered && layer === 'still';
  const endFrameEffect = stillPicture && isEndFrameImageEffect(scene.imageEffect);
  const plainStill = stillPicture && !scene.imageEffect;
  const endFrames = Boolean(actions.onGenerateEndFrame) && (layer === 'footage' || endFrameEffect);
  // The editor shows one picture at a time: the frames, or the clip (the still stands in until it has one).
  const [motionGuideOpen, setMotionGuideOpen] = useState(false);
  const hasMotionGuidePlace = project?.concept?.subjects?.some((subject) => subject.kind === 'place' && subject.ingredientId);
  const [continuityRevision, setContinuityRevision] = useState(0);
  const [view, setView] = useState(() => (scene.videoHistoryId || scene.referenceImageId || stillPicture || basePlan.storyboardDefault ? 'clip' : 'frames'));
  // The provider counts what the server sends, so Render also stops on the previewed prompt's length (provider and
  // clip-reference additions included). Background project updates re-check the preview without dropping its chips.
  const clipPreview = useModelInputPreview(previewVideoPrompt, basePlan.clipPreviewBody, {
    enabled: !!basePlan.clipPreviewBody && view === 'clip',
    revision: JSON.stringify([project?.updatedAt, media.castMedia, continuityRevision]), retainOnContextChange: true,
  });
  const sentCapProblem = shotCardRequestProblem(basePlan.cardRequest, clipPreview.preview?.sentPrompt?.length);
  const renderPlan = sentCapProblem && !basePlan.videoRefusal ? { ...basePlan, videoRefusal: sentCapProblem, renderBlocked: true } : basePlan;
  const generateVideo = (tier = null) => {
    if (renderPlan.renderBlocked) return;
    actions.onGenerateVideo?.(scene, renderPlan.buildVideoPayload(tier));
    // Leaving the house rules out holds for one render.
    setRenderInputs((prev) => ({ ...prev, houseRules: undefined }));
  };
  const generateStoryboardClip = () => {
    if (renderPlan.storyboardRefusal) return;
    const model = renderPlan.renderOverrides?.modelId || renderPlan.renderOverrides?.falModelId || renderPlan.renderOverrides?.runwayModelId;
    actions.onGenerateFrame?.(scene, withFrameTarget({
      thenClip: { ...(renderPlan.renderLane ? { backend: renderPlan.renderLane } : {}), ...(model ? { model } : {}), ...renderPlan.songAudioField },
    }));
  };
  const viewIdPrefix = useId();
  const viewTabId = (id) => `${viewIdPrefix}-${id}`;
  const views = [{ id: viewTabId('frames'), label: endFrames ? 'Frames' : 'Still' },
    { id: viewTabId('clip'), label: stillPicture ? 'Picture' : 'Clip' }];
  const moveStart = moveCut(actions.onMoveStart);
  const moveEnd = moveCut(actions.onMoveEnd);
  const showSongRevision = songChange && !songChange.resolved && songChange.status !== 'kept';
  const showSpanWarning = layer !== 'footage' && composition.layered && !sceneHasAuthoredSpan(scene);

  return (
    <div className="min-w-0">
      <section id={`scene-${scene.sceneId}`} aria-labelledby={`scene-${scene.sceneId}-title`}>
        <SceneHeaderControls
          scene={scene} project={project} posterSrc={position.posterSrc} shotName={position.shotName} fieldId={fieldId}
          frameReadiness={frameReadiness} clipPlayback={clipPlayback} attention={attention}
          locked={locked} doneSaving={doneSaving} onSetDone={actions.onSetDone} onToggleDone={setDone}
          onUndoBoardEdit={actions.onUndoBoardEdit} undoingBoard={actions.undoingBoard}
          stepShot={position.stepShot} onClose={actions.onClose}
          generatingLane={renderPlan.generatingLane} generatingFrame={media.generatingFrame}
          generatingVideo={media.generatingVideo} frameProgress={media.frameProgress} clipJobs={renderPlan.clipJobs} upscaleJobs={media.upscaleJobs}
        />
        <div className="space-y-3">
          {/* Reuse each lane's picker here so both entry points edit the same configuration. */}
          {catalog && <ShotReferenceReview catalog={catalog} sceneId={scene.sceneId} scene={scene} project={project}
            disabled={locked || greyboxSaving || clipReferenceSaveState === 'saving'} onSave={actions.onSave}
            saving={subjectSaving} onSaving={setSubjectSaving} referenceLane={shownReferenceLane} onReferenceTarget={setReferenceTarget}
            onEditFrameReferences={!codeShot ? () => setReferenceLane(lane => lane === 'frames' ? null : 'frames') : null}
            onEditClipReferences={!codeShot && layer === 'footage' ? () => setReferenceLane(lane => lane === 'clip' ? null : 'clip') : null} />}
          {scene.videoHistoryId && <ContinuityReportBadge assetId={scene.videoHistoryId} />}
          {project?.id && <ShotContinuityLedger handoff key={scene.sceneId} kind="music-video" projectId={project.id} shotId={scene.sceneId}
            onChange={() => setContinuityRevision(revision => revision + 1)} />}
          <SceneAboveBodyNotices
            scene={scene} project={project} layer={layer} locked={locked}
            songChange={songChange} storyboardId={composition.storyboardId} storyboardShot={composition.storyboardShot}
            clipPlayback={clipPlayback} showSongRevision={showSongRevision} showSpanWarning={showSpanWarning}
            onEditLocal={actions.onEditLocal} applyPatch={applyPatch} moveEnd={moveEnd} onStoryboardBoard={actions.onStoryboardBoard}
          />
          <fieldset disabled={locked || subjectSaving} className="min-w-0">
            {/* Two columns in a wide drawer: the picture, its takes and Render on the left, the settings groups on the right. */}
            <div className="@container">
              <div className="grid gap-3 @3xl:grid-cols-[minmax(0,5fr)_minmax(0,4fr)] @3xl:items-start">
                <div className="min-w-0 space-y-3">
                  {(layer !== 'footage' || codeShot) && (
                    <ScenePromptField scene={scene} layer={layer} fromSheet={fromSheet} fieldId={fieldId}
                      applyPatch={applyPatch} markDirty={markDirty} clearDirty={clearDirty} saveIfDirty={saveIfDirty}
                      onEditLocal={actions.onEditLocal} onSave={actions.onSave} />
                  )}
                  {codeShot ? (
                    <p className="text-xs text-port-text-muted" data-testid="code-shot-note">
                      The composition draws this shot, so it needs no frame or clip.
                      {!composition.documentComposition && ' A composed render shows it as a black frame under the typography; render from a composition document to draw it.'}
                    </p>
                  ) : (
                    <>
                      <TabPills variant="pills" size="xs" ariaLabel="Show" tabs={views} activeTab={viewTabId(view)}
                        controlsIdPrefix="mv-scene-view" onChange={(id) => setView(id === viewTabId('frames') ? 'frames' : 'clip')} />
                      {/* Finalize the shot: only the frames and clip in use stay candidates. */}
                      <SceneRejectUnused scene={scene} busy={takes.busy} pending={takes.pending} onReject={actions.onRejectUnusedTakes} />
                      {/* Frames: the still this shot starts from and, optionally, the one it ends on (#11173),
                          each with its prompt and Render under it, then the tapped frame's takes. */}
                      <div role="tabpanel" id={`mv-scene-view-${viewTabId('frames')}`} aria-labelledby={tabButtonId('mv-scene-view', viewTabId('frames'))} hidden={view !== 'frames'}>
                        {hasMotionGuidePlace && <button type="button" aria-expanded={motionGuideOpen}
                          className="mb-2 min-h-11 rounded border border-port-border px-3 text-xs hover:bg-port-border"
                          onClick={() => setMotionGuideOpen(!motionGuideOpen)}>Motion guide</button>}
                        <SceneFrames
                          referenceTarget={shownReferenceLane === 'frames' ? referenceTarget : null}
                          project={project} castMedia={media.castMedia} onReloadCastMedia={actions.onReloadCastMedia}
                          greyboxPlaces={media.greyboxPlaces} greyboxSaving={greyboxSaving} onGreyboxSaving={setGreyboxSaving}
                          motionGuide={motionGuideOpen && project?.id && <Suspense fallback={<p className="text-xs text-port-text-muted" role="status">Loading motion guide…</p>}><SceneGreyboxMotion key={JSON.stringify([project.id, scene.sceneId])}
                            project={project} scene={scene} places={media.greyboxPlaces} disabled={locked} shown={view === 'frames'} /></Suspense>}
                          scene={scene} index={position.index} endFrames={endFrames || (Boolean(actions.onGenerateEndFrame) && plainStill)}
                          plainStill={plainStill} endFrameToggle={layer === 'footage' || endFrameEffect || plainStill}
                          generatingFrame={!!media.generatingFrame} generatingEndFrame={!!media.generatingEndFrame}
                          onGenerateFrame={sourceWindow ? undefined : actions.onGenerateFrame}
                          onGenerateEndFrame={sourceWindow ? undefined : actions.onGenerateEndFrame}
                          onImageTargetChange={onFrameImageTarget} onEditLocal={actions.onEditLocal} onSave={actions.onSave}
                          onOpenPreview={actions.onOpenPreview} shown={view === 'frames'} takeBusy={takes.busy} pendingTakes={takes.pending}
                          onSelectTake={actions.onSelectTake} onReviewTake={actions.onReviewTake}
                          onSwap={actions.onPlacePoolItem ? setSwapKind : null}
                          onSwapFrames={actions.onSwapFrames ? () => actions.onSwapFrames(scene) : null}
                          onImportTake={actions.onImportTake}
                          onContinueFromPrevious={layer === 'footage' && position.index > 0 ? actions.onContinueFromPrevious : null}
                          previousHasClip={position.previousHasClip}
                          onEndFromNext={actions.onEndFromNext}
                          nextHasFrame={position.nextHasFrame}
                          assetMarks={project?.assetMarks} onMarkTake={actions.onMarkTake} onMoveTake={actions.onMoveTake} onDeleteTake={actions.onDeleteTake}
                          onCheckTake={actions.onCheckTake} checkingTakes={takes.checking} onApplyCameos={actions.onApplyCameos}
                        />
                      </div>
                      {/* Clip: the picture and its takes, where it renders and its references, the clip prompt, then Render and other ways to get a clip. */}
                      <div role="tabpanel" id={`mv-scene-view-${viewTabId('clip')}`} aria-labelledby={tabButtonId('mv-scene-view', viewTabId('clip'))} hidden={view !== 'clip'}>
                        <SceneVideoTakesSection
                          referenceTarget={shownReferenceLane === 'clip' ? referenceTarget : null}
                          scene={scene} project={project} layer={layer} stillPicture={stillPicture} photoFps={photoFps}
                          fromSheet={fromSheet} locked={locked} sourceWindow={sourceWindow}
                          clipPlayback={clipPlayback} renderPlan={renderPlan} clipPreview={clipPreview}
                          position={position} composition={composition} media={media} takes={takes} actions={actions} fieldId={fieldId}
                          renderPick={renderPick} setRenderPick={setRenderPick}
                          renderOptions={renderOptions} setRenderOptions={setRenderOptions} setRenderInputs={setRenderInputs}
                          clipReferenceSaveState={clipReferenceSaveState} setClipReferenceSaveState={setClipReferenceSaveState}
                          setSpeakerDirty={setSpeakerDirty} setSpeakerSaving={setSpeakerSaving}
                          shotSaves={shotSaves} shotMoves={shotMoves} failedDownloadFields={failedDownloadFields}
                          applyPatch={applyPatch} markDirty={markDirty} clearDirty={clearDirty} saveIfDirty={saveIfDirty} saveShot={saveShot}
                          generateVideo={generateVideo} generateStoryboardClip={generateStoryboardClip}
                          withFrameTarget={withFrameTarget} setSwapKind={setSwapKind}
                          previewGlitches={activePreviewGlitches}
                          onOpenMotionGuide={hasMotionGuidePlace ? () => { setMotionGuideOpen(true); setView('frames'); } : null}
                        />
                      </div>
                    </>
                  )}
                </div>
                <Suspense fallback={<p className="text-xs text-port-text-muted">Loading shot settings…</p>}><SceneSettingsGroups
                  scene={scene} project={project} layer={layer} codeShot={codeShot} fromSheet={fromSheet} loops={loops}
                  sourceWindow={sourceWindow} renderPlan={renderPlan}
                  position={position} composition={composition} actions={actions} fieldId={fieldId}
                  applyPatch={applyPatch} applySaved={applySaved} markDirty={markDirty} saveIfDirty={saveIfDirty} saveShot={saveShot}
                  moveStart={moveStart} moveEnd={moveEnd}
                  setSpeakerDirty={setSpeakerDirty} setSpeakerSaving={setSpeakerSaving}
                  onPreviewGlitches={onPreviewGlitches}
                /></Suspense>
              </div>
            </div>
          </fieldset>
        </div>
        {swapKind && (
          <Suspense fallback={null}><SceneTakePicker open onClose={() => setSwapKind(null)} projectId={composition.projectId} scene={scene} kind={swapKind}
            shotNumbers={composition.shotNumbers} busy={takes.busy} onPlace={(pick) => actions.onPlacePoolItem?.(scene, pick)}
            onMarked={(result) => actions.onPoolMarked?.(composition.projectId, result)} /></Suspense>
        )}
      </section>
      <SceneFailureBanner
        failure={failure} renderBlocked={renderPlan.renderBlocked} videoRefusal={renderPlan.videoRefusal}
        sourceWindow={sourceWindow} tierChoices={renderPlan.tierChoices}
        generateVideo={generateVideo} onCheckAgain={media.hasPaidClip && !media.generatingVideo ? () => actions.onCollectVideo(scene) : null} onRetryFrame={retryFrame} onRetryEndFrame={() => actions.onGenerateEndFrame?.(scene)}
      />
    </div>
  );
}
