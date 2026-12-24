import LtxVideoDecoderSelect from '../../videoGen/LtxVideoDecoderSelect.jsx';
import { Suspense, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity, Clapperboard, Eraser, Maximize2, RefreshCw, Scissors, Shuffle, Video } from '../../icons';
import { musicVideoUpscaleSettings } from '../../../../../server/lib/musicVideo/musicVideoUpscale.js';
import { getVideoHistoryItem } from '../../../services/apiImageVideo.js';
import { trimMusicVideoClipToShot } from '../../../services/apiMusicVideo.js';
import { shotClipTrimRefusal } from '../../../../../server/lib/musicVideo/musicVideoClipTrim.js';
import { lazyWithReload } from '../../../lib/lazyWithReload.js';
import toast from '../../ui/Toast';
import { shotDownloadBasis } from '../../../../../server/lib/musicVideo/musicVideoShotDownloadBasis.js';
import { isPreMusicShot } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';
import { formatUsd } from '../../../lib/formatters.js';
import { LTX_REFERENCES_MIN_FRAMES } from '../../../lib/musicVideoLtxReferences.js';
import { isLowResVideo } from '../../../lib/videoResolution.js';
import { sceneTakeList } from '../../../lib/musicVideoTakes.js';
import { clipReversed } from '../../../lib/musicVideoLayers.js';
import { offsetFramesAtPlayhead } from '../../../lib/musicVideoClipPlayhead.js';
import CastGuidesRetry from '../cast/CastGuidesRetry.jsx';
import PerformanceEvidence from './PerformanceEvidence.jsx';
import SceneCameraControls from './SceneCameraControls.jsx';
import SceneClipLength from './SceneClipLength.jsx';
import SceneClipPreview from './SceneClipPreview.jsx';
import VideoGifExport from '../../media/VideoGifExport.jsx';
import SceneClipReferences from './SceneClipReferences.jsx';
import { FRAME_AS_REFERENCE_BACKENDS } from './sceneCardRenderPlan.js';
import SceneClipTiming from './SceneClipTiming.jsx';
import ScreenTravelSelect from '../../media/ScreenTravelSelect.jsx';
import SceneFinalApproval from './SceneFinalApproval.jsx';
import SceneFrameFit from './SceneFrameFit.jsx';
import SceneImageEffect from './SceneImageEffect.jsx';
import ScenePicturePreview from './ScenePicturePreview.jsx';
import ScenePoster from './ScenePoster.jsx';
import SceneRenderInputs from './SceneRenderInputs.jsx';
import SceneRenderTarget from './SceneRenderTarget.jsx';
import SceneSequenceCoverage from './SceneSequenceCoverage.jsx';
import SceneStoryboardClip from './SceneStoryboardClip.jsx';
// Eager on purpose: lazy-loading it broke the shared song-clock audition in SceneCard.browser.test.js.
import SceneTakeCompareModal from './SceneTakeCompareModal.jsx';
import SceneTakeStrip from './SceneTakeStrip.jsx';
import SceneTimingPlan from './SceneTimingPlan.jsx';
import SharedTakeOffers from '../SharedTakeOffers.jsx';
import ShotDownload from '../shot/ShotDownload.jsx';
import { ScenePromptField, SceneSpeakerField } from './ScenePromptField.jsx';
import { CHECK_AGAIN_TITLE, PRIMARY_BUTTON, SECONDARY_BUTTON } from './sceneCardProps.js';

const VideoEraseDrawer = lazyWithReload(() => import('../../media/VideoEraseDrawer.jsx'));
const VideoUpscaleDrawer = lazyWithReload(() => import('../../media/VideoUpscaleDrawer.jsx'));
const SceneClipRefinement = lazyWithReload(() => import('./SceneClipRefinement.jsx'));

// The Offset that opens `scene` on the frame its source clip player shows; pauses the player so the frame stays put.
function clipOffsetAtPlayhead(scene, { clipPlayerRef, edit }) {
  const el = clipPlayerRef.current;
  if (!el) return null;
  el.pause();
  return offsetFramesAtPlayhead({ timeSec: el.currentTime, inSec: edit?.inSec ?? 0, durationSec: el.duration, reversed: clipReversed(scene) });
}

function SceneClipMediaPreview({
  scene, project, layer, posterSrc, index, aspect, sourceWindow,
  clipPlayback, renderPlan, media, takes, actions, fieldId, applyPatch,
  shotSaves, shotMoves, failedDownloadFields, upscale,
}) {
  const { clipSrc, clipSize, clipId } = clipPlayback;
  const { performance, repairPlan, renderSettings } = renderPlan;
  const instruction = scene.takes?.find((take) => take.kind === 'video' && take.assetId === scene.videoHistoryId)?.shotInstruction;
  const downloadDisabled = shotSaves > 0 || shotMoves > 0 || failedDownloadFields.size > 0 || takes.busy || media.settingsSaving || !!media.generatingVideo;
  const downloadBasis = shotDownloadBasis(project, scene);

  return (
    <>
      {scene.videoHistoryId && performance && (
        <PerformanceEvidence key={scene.videoHistoryId} clipSrc={clipSrc} instruction={instruction}
          temporal={media.performanceReview?.shot} excerptStartSec={media.performanceReview?.excerptStartSec || 0}
          repair={repairPlan} repairBusy={media.repairBusy || media.settingsSaving || media.generatingVideo || takes.busy}
          onRepair={actions.onRepairPerformance ? () => actions.onRepairPerformance(scene.sceneId, {
            excerptId: media.performanceReview.excerptId, sourceAssetId: repairPlan.sourceAssetId, boundarySec: repairPlan.boundarySec,
          }) : null} />
      )}
      <SceneClipPreview project={project} scene={scene} index={index} performance={performance} playback={clipPlayback}
        onOpenPreview={actions.onOpenPreview} onTrimClip={actions.onTrimClip} onHandheldClip={actions.onHandheldClip}
        takeBusy={takes.busy} generatingVideo={media.generatingVideo} settingsBusy={downloadDisabled} />
      {project?.id && clipId && layer === 'footage' && !isPreMusicShot(scene) && (
        <ShotDownload
          key={`${project.id}:${scene.sceneId}:${downloadBasis}:${downloadDisabled ? 1 : 0}:${failedDownloadFields.size > 0 ? 1 : 0}`}
          projectId={project.id} sceneId={scene.sceneId} basis={downloadBasis}
          startSec={scene.startSec} endSec={scene.endSec} saveFailed={failedDownloadFields.size > 0} disabled={downloadDisabled} />
      )}
      {/* One take cut across shots needs a source clip longer than this shot's span, and may need another model. */}
      {layer === 'footage' && !performance && (
        <SceneClipLength fieldId={fieldId} scene={scene} settings={renderSettings || {}} onChange={applyPatch} />
      )}
      {/* #25030: which way the shot travels; told to the clip prompt, and a take going the other way says so. */}
      {layer === 'footage' && !performance && (
        <ScreenTravelSelect id={fieldId('screen-travel')} value={scene.screenTravel ?? null}
          disabled={takes.busy || takes.pending?.size > 0} onChange={(screenTravel) => applyPatch({ screenTravel })} />
      )}
      {/* Speed and offset by hand, from the same clip file, in the player and the final render. */}
      {/* The Blender film is seeked from its own renders and never reads a shot's clip flip, so Mirror is not offered there. */}
      {scene.videoHistoryId && layer === 'footage' && (
        <SceneClipTiming fieldId={fieldId} scene={scene} clipSec={clipPlayback.clipSec} shotSec={clipPlayback.spanSec}
          onChange={applyPatch} disabled={takes.busy || takes.pending?.size > 0}
          mirrorAvailable={project?.composition?.mode !== 'blender'}
          clipInSec={clipPlayback.edit?.inSec ?? 0}
          onPreviewClipSec={(sec) => {
            const el = clipPlayback.clipPlayerRef.current;
            if (el && Number.isFinite(sec)) el.currentTime = sec;
          }}
          playheadOffset={clipId && !performance ? () => clipOffsetAtPlayhead(scene, clipPlayback) : null} />
      )}
      {/* A clip of another shape (a 3:2 local render) zooms to fill, or keeps its ratio with covered edges. */}
      {clipId && (
        <SceneFrameFit id={fieldId('frame-fit')} scene={scene} clipSize={clipSize} aspect={aspect}
          onChange={(frameFit) => applyPatch({ frameFit })} />
      )}
      {/* A clip under 720p (grok's 480p default) goes soft in a 1080p render. */}
      {clipId && clipSize && isLowResVideo(clipSize) && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-port-warning" data-testid="clip-low-res">
          <span>Low-res clip: {clipSize.width}×{clipSize.height}, under 720p. Upscale or regenerate it before the final render.</span>
          {upscale?.canUpscale && scene.videoHistoryId === clipId && (
            <button type="button" className={SECONDARY_BUTTON} disabled={upscale.disabled} onClick={upscale.openUpscale}>
              <Maximize2 size={14} aria-hidden="true" /> {upscale.pending ? 'Opening upscale…' : 'Upscale clip'}
            </button>
          )}
        </div>
      )}
      {/* Until the clip exists its still stands in, so the player is never an empty box. */}
      {!clipId && layer === 'footage' && (
        <div className="relative" data-testid="clip-placeholder">
          <ScenePoster src={posterSrc} scene={scene} scenes={project?.scenes} className="aspect-video w-full rounded border border-port-border" />
          <span className="absolute right-1.5 top-1.5 rounded port-media-overlay px-1.5 py-0.5 text-[10px]">
            {(scene.referenceImageId || sourceWindow?.referenceImageId) ? 'Still · no clip yet' : 'No clip yet'}
          </span>
        </div>
      )}
    </>
  );
}

function SceneClipRenderControls({
  scene, project, layer, fromSheet, renderPlan, media, actions, fieldId, clipPreview,
  renderPick, setRenderPick, renderOptions, setRenderOptions, setRenderInputs,
  clipReferenceSaveState, setClipReferenceSaveState, referenceTarget,
  applyPatch, markDirty, clearDirty, saveIfDirty, saveShot,
}) {
  const {
    renderLane, timing, performance, endFramePlan,
    referenceBackend, referenceModel, storyboardDefault,
    canUseLtxReferences, ltxReferencesGreyboxBlocked, ltxReferencesReason, useLtxReferences,
    cardRequest, runwayEndFrameOn, endFrameBlocksReferences, startFrameLayout,
    frameOnly, referenceCapacity, previewRequest,
    renderCost, tierChoices, showLtxVideoDecoder, ltxVideoDecoder,
  } = renderPlan;
  const clipReferences = (
    <SceneClipReferences editStoredPicks={Boolean(referenceTarget)} project={project} scene={scene} castMedia={media.castMedia} startFrameLayout={startFrameLayout}
      backend={referenceBackend} model={referenceModel} songAudio={cardRequest.songAudio.state === 'on'}
      capacityOverride={useLtxReferences ? 8 : runwayEndFrameOn ? referenceCapacity : undefined}
      endFrameBlocksReferences={endFrameBlocksReferences} ltxReferencesOff={canUseLtxReferences && !useLtxReferences}
      onEditLocal={actions.onEditLocal} onSave={actions.onSave}
      saveState={clipReferenceSaveState} onSaveState={setClipReferenceSaveState} />
  );
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <SceneRenderTarget id={fieldId('render-on')} value={renderPick} onChange={setRenderPick} performance={performance}
          options={renderOptions} onOptionsChange={setRenderOptions} scene={scene} scenes={project?.scenes}
          models={media.videoModels} defaultModel={media.defaultVideoModel}
          saved={media.falVideoSettings || {}} minFrames={useLtxReferences ? LTX_REFERENCES_MIN_FRAMES : null} />
        {showLtxVideoDecoder && (
          <LtxVideoDecoderSelect id={fieldId('video-decoder')} value={ltxVideoDecoder}
            onChange={(value) => setRenderInputs((prev) => ({ ...prev, ltxVideoDecoder: value }))} />
        )}
        {renderCost && !tierChoices && <span className="text-[11px] text-port-text-muted">{renderCost}</span>}
      </div>
      {layer === 'footage' && canUseLtxReferences && (
        <label className="flex items-center gap-2 text-xs text-port-text-muted">
          <input type="checkbox" checked={useLtxReferences} disabled={ltxReferencesGreyboxBlocked}
            onChange={(event) => setRenderInputs((prev) => ({
              ...prev, ltxReferences: event.target.checked,
              ...(event.target.checked ? { songAudio: false, endFrame: false } : {}),
            }))} />
          Use LTX reference images (Ingredients adapter; 5s minimum; no song audio or end frame)
        </label>
      )}
      {useLtxReferences && !ltxReferencesGreyboxBlocked && (
        <p className="text-xs text-port-text-muted">
          For a 1–4s clip, turn off LTX reference images and pick a shorter Clip length. The opening frame still guides the render.
        </p>
      )}
      {ltxReferencesReason && <p className="text-xs text-port-text-muted">{ltxReferencesReason}</p>}
      {canUseLtxReferences && ltxReferencesGreyboxBlocked && (
        <p className="text-xs text-port-text-muted">Clear the greybox reference to use LTX reference images.</p>
      )}
      {layer === 'footage' && referenceBackend === 'grok' && !storyboardDefault && scene.referenceImageId && (
        <label className="flex items-center gap-2 text-xs text-port-text-muted">
          <input type="checkbox" checked={startFrameLayout}
            onChange={(event) => setRenderInputs((prev) => ({ ...prev, startFrameLayout: event.target.checked }))} />
          Start frame for layout only (its people take the clip references' looks; the clip may not open on it exactly)
        </label>
      )}
      {layer === 'footage' && FRAME_AS_REFERENCE_BACKENDS.has(referenceBackend) && !performance && scene.referenceImageId && (
        <label className="flex items-center gap-2 text-xs text-port-text-muted">
          <input type="checkbox" checked={frameOnly}
            onChange={(event) => setRenderInputs((prev) => ({ ...prev, frameRoute: event.target.checked ? 'image' : undefined }))} />
          {frameOnly
            ? 'Image-to-video from the start frame (clip references left out)'
            : 'Route: start frame sent as the first reference image when the shot has clip references; tick for plain image-to-video'}
        </label>
      )}
      {layer === 'footage' && (referenceTarget ? createPortal(clipReferences, referenceTarget) : clipReferences)}
      {/* The clip prompt sits under the clip's references, like each frame's prompt under its frame. */}
      {layer === 'footage' && (
        <ScenePromptField scene={scene} layer={layer} fromSheet={fromSheet} fieldId={fieldId}
          applyPatch={applyPatch} markDirty={markDirty} clearDirty={clearDirty} saveIfDirty={saveIfDirty}
          onEditLocal={actions.onEditLocal} onSave={actions.onSave} />
      )}
      {/* The camera move sits with the clip prompt and shows the text it adds to it. */}
      {layer === 'footage' && (
        <SceneCameraControls scene={scene} fieldId={fieldId} onEditLocal={actions.onEditLocal} onSave={actions.onSave}
          adds={cardRequest.promptAdditions.find((item) => item.id === 'camera-move')?.text || null} />
      )}
      {!isPreMusicShot(scene) && <SceneTimingPlan timing={timing} lipSyncBackend={renderLane} />}
      {layer === 'footage' && (
        <SceneRenderInputs id={fieldId('inputs')} request={previewRequest}
          onChange={(patch) => setRenderInputs((prev) => ({
            ...prev, ...patch,
            ...(patch.songAudio === true || patch.endFrame === true ? { ltxReferences: false } : {}),
          }))}
          previewBody={renderPlan.clipPreviewBody} preview={clipPreview} />
      )}
      {layer === 'footage' && scene.coverage === 'sequence' && <SceneSequenceCoverage project={project} scene={scene} />}
      {layer === 'footage' && (
        <SharedTakeOffers scenes={project?.scenes || []} sceneId={scene.sceneId}
          onSave={(sceneId, patch) => { actions.onEditLocal(sceneId, patch); return saveShot(sceneId, patch); }} />
      )}
      {endFramePlan.endImageId && (
        <p className={`text-[11px] ${endFramePlan.used ? 'text-port-text-muted' : 'text-port-warning'}`} data-testid="end-frame-plan">
          {endFramePlan.used ? 'The clip ends on the end frame.' : `${endFramePlan.reason}.`}
        </p>
      )}
    </>
  );
}

function useSelectedClipItem(canOpen, videoHistoryId) {
  const [sourceId, setSourceId] = useState(null);
  const [item, setItem] = useState(null);
  const activeId = canOpen && sourceId === videoHistoryId ? sourceId : null;
  useEffect(() => {
    if (!activeId) return undefined;
    let active = true;
    getVideoHistoryItem(activeId, { silent: true }).then((clip) => {
      if (!active) return;
      if (clip?.id !== activeId) throw new Error('The selected clip is missing from video history.');
      setItem(clip);
    }).catch((error) => {
      if (!active) return;
      setSourceId(null);
      toast.error(error.message || 'Could not load the selected clip');
    });
    return () => { active = false; };
  }, [activeId]);
  const open = () => {
    if (!canOpen) return;
    setItem(null);
    setSourceId(videoHistoryId);
  };
  const close = () => {
    setItem(null);
    setSourceId(null);
  };
  return {
    item: activeId && item?.id === activeId ? item : null,
    pending: Boolean(activeId && item?.id !== activeId),
    open,
    close,
  };
}

function useShotUpscale({ project, scene, media, takes, actions }) {
  const canUpscale = Boolean(project?.id && scene.videoHistoryId);
  const { item, pending, open: openUpscale, close } = useSelectedClipItem(canUpscale, scene.videoHistoryId);
  const defaults = musicVideoUpscaleSettings(project?.videoSettings, media.falEnabled);
  const disabled = pending || takes.busy || media.settingsSaving || media.upscaleJobs.length > 0;
  const drawer = item ? (
    <Suspense fallback={null}><VideoUpscaleDrawer item={item} onClose={close} musicVideo={{ projectId: project.id, sceneId: scene.sceneId }}
      defaultMethod={defaults.upscaleMethod} defaultTargetResolution={defaults.upscaleTargetResolution}
      onQueued={(job) => actions.onUpscaleQueued?.(job.jobId, scene.sceneId)}
      onUpscaled={(_video, updated) => {
        if (updated) actions.onApplySaved?.(scene.sceneId, {
          videoHistoryId: updated.videoHistoryId, takes: updated.takes, lastFailure: updated.lastFailure ?? null,
        });
      }} /></Suspense>
  ) : null;
  return { canUpscale, pending, disabled, openUpscale, drawer };
}

// "Trim to shot": the selected clip cut to the frames the shot plays (its offset, span and speed),
// so an upscale or other pass on it pays only for those. The trimmed copy becomes the selected take.
function useShotTrimToShot({ project, scene, media, takes, actions }) {
  const [trimming, setTrimming] = useState(false);
  // A shot whose edit reads more of the clip than its window (a loop, a return, intercut) is not offered the step.
  const canTrim = Boolean(project?.id && scene.videoHistoryId) && !shotClipTrimRefusal(project, scene);
  const disabled = trimming || takes.busy || takes.pending?.size > 0 || media.settingsSaving
    || !!media.generatingVideo || media.upscaleJobs.length > 0;
  const trim = () => {
    if (disabled) return;
    const { sceneId, videoHistoryId } = scene;
    setTrimming(true);
    trimMusicVideoClipToShot(project.id, sceneId, videoHistoryId, { silent: true })
      .then(({ scene: updated, selected, keptFrames, totalFrames }) => {
        actions.onApplySaved?.(sceneId, {
          videoHistoryId: updated.videoHistoryId, takes: updated.takes, offsetFrames: updated.offsetFrames ?? null,
          lastFailure: updated.lastFailure ?? null,
        });
        if (selected) toast.success(`Clip trimmed to the ${keptFrames} of ${totalFrames} frames this shot plays`);
        else toast('The shot changed while trimming, so the trimmed clip was added as a take without selecting it');
      })
      .catch((error) => toast.error(error.message || 'Failed to trim the clip to the shot'))
      .finally(() => setTrimming(false));
  };
  return { canTrim, trimming, disabled, trim };
}

function useShotErase({ project, scene, media, takes }) {
  const canErase = Boolean(project?.id && scene.videoHistoryId);
  const { item, pending, open: openErase, close } = useSelectedClipItem(canErase, scene.videoHistoryId);
  const disabled = pending || takes.busy || media.settingsSaving || !!media.generatingVideo;
  const drawer = item ? (
    <Suspense fallback={null}><VideoEraseDrawer item={item} onClose={close} musicVideo={{ projectId: project.id, sceneId: scene.sceneId }} /></Suspense>
  ) : null;
  return { canErase, pending, disabled, openErase, drawer };
}

function SceneClipActionBar({
  scene, layer, sourceWindow, renderPlan, media, takes, actions,
  applyPatch, generateVideo, generateStoryboardClip, withFrameTarget, setSwapKind, upscale, erase, trimToShot,
}) {
  const {
    storyboardDefault, storyboardRefusal, tierChoices, tierPriced,
    renderBlocked, sendingClip, videoRefusal, performance, capability,
    renderCost, performanceBlocked, clipJobs, guidesFailed,
  } = renderPlan;
  const renderTitle = videoRefusal || (performance
    ? `${capability.style === 'music' ? "Animate this scene's frame to the song" : "Lip-sync this scene's frame to the song"} via ${capability.label} — ${renderCost}`
    : "Render this shot's clip from its still");

  return (
    <>
      {/* Render and the other ways to fill the shot, under all its prompts and settings. */}
      <div className="flex flex-wrap items-center gap-2" data-testid="clip-actions">
        {storyboardDefault && (
          <SceneStoryboardClip refusal={storyboardRefusal} generatingFrame={!!media.generatingFrame}
            onClip={generateStoryboardClip} onStill={actions.onGenerateFrame && !sourceWindow ? () => {
              const options = withFrameTarget(null);
              if (options) actions.onGenerateFrame(scene, options);
              else actions.onGenerateFrame(scene);
            } : null} />
        )}
        {media.hasPaidClip && !media.generatingVideo && (
          <button type="button" onClick={() => actions.onCollectVideo(scene)} className={SECONDARY_BUTTON} title={CHECK_AGAIN_TITLE}>
            <RefreshCw size={14} aria-hidden="true" /> Check again (no new charge)
          </button>
        )}
        {!storyboardDefault && tierChoices && tierChoices.map(({ tier, resolution, costUsd }) => (
          <button key={tier} type="button" onClick={() => generateVideo(tier)} disabled={renderBlocked}
            className={tier === 'final' ? PRIMARY_BUTTON : SECONDARY_BUTTON} data-testid={`render-${tier}`}
            title={videoRefusal || `Render this shot's clip as a ${tier} at ${resolution}`}>
            {sendingClip ? <Activity size={14} className="animate-spin" /> : <Video size={14} />}
            {sendingClip ? 'Sending…' : `Render ${tier}`}
            <span>{`${resolution}${tierPriced && costUsd != null ? ` · ${formatUsd(costUsd)}` : ''}`}</span>
          </button>
        ))}
        {!storyboardDefault && !tierChoices && (
          <button onClick={() => generateVideo()} disabled={renderBlocked} className={PRIMARY_BUTTON} title={renderTitle}>
            {sendingClip ? <Activity size={14} className="animate-spin" /> : <Video size={14} />}
            {sendingClip ? 'Sending…' : `Render${scene.videoHistoryId || clipJobs.length ? ' again' : ''}`}
          </button>
        )}
        {upscale?.canUpscale && (
          <button type="button" className={SECONDARY_BUTTON} disabled={upscale.disabled} onClick={upscale.openUpscale}>
            <Maximize2 size={14} aria-hidden="true" /> {upscale.pending ? 'Opening upscale…' : 'Upscale'}
          </button>
        )}
        {trimToShot?.canTrim && (
          <button type="button" className={SECONDARY_BUTTON} disabled={trimToShot.disabled} onClick={trimToShot.trim}
            title="Cut this clip to the frames the shot plays (offset, length and speed), so an upscale pays only for those. The full clip stays as a take.">
            {trimToShot.trimming ? <Activity size={14} className="animate-spin" aria-hidden="true" /> : <Scissors size={14} aria-hidden="true" />}
            {trimToShot.trimming ? 'Trimming…' : 'Trim to shot'}
          </button>
        )}
        {erase?.canErase && (
          <button type="button" className={SECONDARY_BUTTON} disabled={erase.disabled} onClick={erase.openErase}
            title="Paint over an unwanted object in this clip and erase it without re-rendering the shot">
            <Eraser size={14} aria-hidden="true" /> {erase.pending ? 'Opening eraser…' : 'Erase object'}
          </button>
        )}
        {actions.onPlacePoolItem && (
          <button type="button" onClick={() => setSwapKind('video')} disabled={takes.busy} className={SECONDARY_BUTTON}
            title="Pick a clip made for this video that no shot uses: this shot's other takes, other shots', or the floor">
            <Shuffle size={14} /> Swap from unused
          </button>
        )}
        {scene.videoHistoryId && media.canContinueShot && (
          <button onClick={() => actions.onContinueVideo(scene)} disabled={media.settingsSaving || !!media.generatingVideo}
            className={SECONDARY_BUTTON}
            title="Native-extend this clip from its final latent frames and attach the longer result to this scene">
            <Video size={14} /> Continue shot
          </button>
        )}
        {actions.onImportClipTake && (
          <button type="button" onClick={() => actions.onImportClipTake(scene)} disabled={takes.busy} className={SECONDARY_BUTTON}
            title="Pick an existing clip from the gallery (e.g. made in an external tool) as a take">
            <Clapperboard size={14} /> Import clip take
          </button>
        )}
      </div>
      {/* Why Render is off, on the card itself: a tooltip never shows on a phone. */}
      {videoRefusal && videoRefusal !== performanceBlocked && layer === 'footage' && !storyboardDefault && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-port-warning" data-testid="render-refusal">
          <span>{videoRefusal}</span>
          {sourceWindow && (
            <button type="button" className={SECONDARY_BUTTON} onClick={() => applyPatch({ sourceTake: null })}>
              Use its own clip
            </button>
          )}
        </div>
      )}
      {guidesFailed && actions.onReloadCastMedia && layer === 'footage' && !storyboardDefault && (
        <CastGuidesRetry onRetry={actions.onReloadCastMedia} consequence="this clip" />
      )}
    </>
  );
}

/**
 * Clip/Picture tab section of SceneCard: picture preview or clip playback/takes/approval,
 * renderer & reference controls, clip prompt, timing plan, and render action buttons.
 */
export default function SceneVideoTakesSection({
  scene, project, layer, stillPicture, photoFps, fromSheet, locked, sourceWindow, clipPreview,
  clipPlayback, renderPlan, position, composition, media, takes, actions, fieldId,
  renderPick, setRenderPick, renderOptions, setRenderOptions, setRenderInputs,
  clipReferenceSaveState, setClipReferenceSaveState, referenceTarget, setSpeakerDirty, setSpeakerSaving,
  shotSaves, shotMoves, failedDownloadFields,
  applyPatch, markDirty, clearDirty, saveIfDirty, saveShot,
  generateVideo, generateStoryboardClip, withFrameTarget, setSwapKind, previewGlitches = null, onOpenMotionGuide,
}) {
  const previewScene = previewGlitches ? { ...scene, glitches: previewGlitches } : scene;
  const upscale = useShotUpscale({ project, scene, media, takes, actions });
  const erase = useShotErase({ project, scene, media, takes });
  const trimToShot = useShotTrimToShot({ project, scene, media, takes, actions });
  const [refineTarget, setRefineTarget] = useState(null);
  const [comparing, setComparing] = useState(false);
  const videoTakes = sceneTakeList(scene, 'video');
  const canCompare = videoTakes.length >= 2;
  const preMusic = isPreMusicShot(scene);
  const songUrl = preMusic ? null : composition.songAudioUrl;
  const refineClipId = refineTarget?.sceneId === scene.sceneId && refineTarget?.projectId === project?.id ? refineTarget?.sourceId : null;
  return (
    <section aria-label="Render" className="min-w-0 space-y-2">
      {/* A clip, the still, or the still playing a code-drawn image effect (no model call). */}
      {composition.layered && (layer === 'footage' || layer === 'still') && (
        <SceneImageEffect fieldId={fieldId} scene={scene} onChange={applyPatch} beats={project?.audioAnalysis?.beats} fps={photoFps} />
      )}
      {canCompare && <button type="button" className={SECONDARY_BUTTON} onClick={() => setComparing(true)}>Compare takes</button>}
      {canCompare && comparing && (
        <SceneTakeCompareModal key={JSON.stringify([project?.id, scene.sceneId, songUrl, project?.audioRevision])}
          project={project} scene={scene} videoTakes={videoTakes} songUrl={songUrl} preMusic={preMusic} aspect={composition.aspect} onClose={() => setComparing(false)}
          onSelect={!locked && actions.onSelectTake ? (take) => actions.onSelectTake(scene, take) : null}
          busy={takes.busy || takes.pending?.size > 0 || shotSaves > 0 || shotMoves > 0} />
      )}
      {stillPicture ? (
        <ScenePicturePreview scene={previewScene} projectId={project?.id} beats={project?.audioAnalysis?.beats} fps={photoFps} cameras={project?.cameras} />
      ) : (
        <>
          <SceneClipMediaPreview
            scene={scene} project={project} layer={layer} posterSrc={position.posterSrc} index={position.index}
            aspect={composition.aspect} sourceWindow={sourceWindow} clipPlayback={clipPlayback}
            renderPlan={renderPlan} media={media} takes={takes} actions={actions} fieldId={fieldId}
            applyPatch={applyPatch} shotSaves={shotSaves} shotMoves={shotMoves} failedDownloadFields={failedDownloadFields}
            upscale={upscale}
          />
          {onOpenMotionGuide && <button type="button" onClick={onOpenMotionGuide}
            className="min-h-11 rounded border border-port-border px-3 text-xs hover:bg-port-border">Open motion guide</button>}
          <SceneTakeStrip greyboxPlaces={media.greyboxPlaces} project={project} scene={scene} kind="video" busy={takes.busy} saving={takes.pending} grid pending={renderPlan.clipJobs}
            onSelect={(take) => actions.onSelectTake?.(scene, take)}
            onReview={(take, review) => actions.onReviewTake?.(scene, take, review)}
            onOpenPreview={actions.onOpenPreview} marks={project?.assetMarks} onMark={actions.onMarkTake}
            onRefine={project?.id && !locked ? (take) => setRefineTarget({ projectId: project.id, sceneId: scene.sceneId, sourceId: take.assetId }) : null}
            refineDisabled={media.settingsSaving || !!media.generatingVideo}
            onDelete={actions.onDeleteTake ? (take, options) => actions.onDeleteTake(scene, take, options) : null}
            onMove={actions.onMoveTake ? (take, toSceneId) => actions.onMoveTake(scene, take, toSceneId) : null}
            travel={layer === 'footage' ? {
              // The Blender film never reads a shot's Mirror, so only a trim is offered there.
              onMirror: project?.composition?.mode !== 'blender' ? () => applyPatch({ mirror: scene.mirror === true ? null : true }) : null,
              onTrim: actions.onTrimClip ? (take, range) => actions.onTrimClip(scene, range, take.assetId) : null,
            } : null} />
          {layer === 'footage' && (
            <SceneFinalApproval scene={scene} locked={locked} busy={takes.busy} onApprove={actions.onApproveFinal} onSelectTake={actions.onSelectTake} />
          )}
          <SceneSpeakerField scene={scene} performance={renderPlan.performance} fieldId={fieldId}
            onEditLocal={actions.onEditLocal} onSave={actions.onSave}
            setSpeakerDirty={setSpeakerDirty} setSpeakerSaving={setSpeakerSaving} />
          <SceneClipRenderControls clipPreview={clipPreview}
            scene={scene} project={project} layer={layer} fromSheet={fromSheet}
            renderPlan={renderPlan} media={media} actions={actions} fieldId={fieldId}
            renderPick={renderPick} setRenderPick={setRenderPick}
            renderOptions={renderOptions} setRenderOptions={setRenderOptions} setRenderInputs={setRenderInputs}
            clipReferenceSaveState={clipReferenceSaveState} setClipReferenceSaveState={setClipReferenceSaveState} referenceTarget={referenceTarget}
            applyPatch={applyPatch} markDirty={markDirty} clearDirty={clearDirty} saveIfDirty={saveIfDirty} saveShot={saveShot}
          />
          <SceneClipActionBar
            scene={scene} layer={layer} sourceWindow={sourceWindow} renderPlan={renderPlan}
            media={media} takes={takes} actions={actions} applyPatch={applyPatch}
            generateVideo={generateVideo} generateStoryboardClip={generateStoryboardClip}
            withFrameTarget={withFrameTarget} setSwapKind={setSwapKind} upscale={upscale} erase={erase} trimToShot={trimToShot}
          />
          {scene.videoHistoryId && <VideoGifExport key={scene.videoHistoryId} videoId={scene.videoHistoryId} title="Make a GIF from the selected source clip" />}
          {upscale.drawer}
          {erase.drawer}
          {refineClipId && <Suspense fallback={null}><SceneClipRefinement key={JSON.stringify([project.id, scene.sceneId, refineClipId])}
            projectId={project.id} sceneId={scene.sceneId} sourceId={refineClipId} onClose={() => setRefineTarget((current) => current === refineTarget ? null : current)} /></Suspense>}
        </>
      )}
    </section>
  );
}
