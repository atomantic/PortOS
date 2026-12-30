// Maps a Music Video shot to the shared clip form, with its song, camera and shared-take controls in the form's slots.

import { Clapperboard, Eraser, Maximize2, RefreshCw, Scissors, Shuffle, Video } from '../../icons';
import { isPreMusicShot } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';
import { formatUsd } from '../../../lib/formatters.js';
import { LTX_REFERENCES_MIN_FRAMES } from '../../../lib/musicVideoLtxReferences.js';
import ShotClipForm from '../../shotStudio/ShotClipForm.jsx';
import LtxVideoDecoderSelect from '../../videoGen/LtxVideoDecoderSelect.jsx';
import SharedTakeOffers from '../SharedTakeOffers.jsx';
import { castGuidesNotice } from '../cast/castGuidesNotice.js';
import SceneCameraControls from './SceneCameraControls.jsx';
import SceneSequenceCoverage from './SceneSequenceCoverage.jsx';
import SceneTimingPlan from './SceneTimingPlan.jsx';
import { clipPrompt } from './clipPrompt.js';
import { clipReferences } from './clipReferences.js';
import { useClipRenderer } from './clipRenderer.js';
import { clipRequest } from './clipRequest.js';
import { CHECK_AGAIN_TITLE } from './sceneCardProps.js';
import { FRAME_AS_REFERENCE_BACKENDS } from './sceneCardRenderPlan.js';
import { storyboardClipActions } from './storyboardClip.js';

/** How the start frame and references are sent on renderers that offer a choice, and why one is not offered. */
function clipOptions({ scene, renderPlan, fieldId, setRenderInputs }) {
  const {
    performance, referenceBackend, storyboardDefault, startFrameLayout, frameOnly,
    canUseLtxReferences, ltxReferencesGreyboxBlocked, ltxReferencesReason, useLtxReferences,
  } = renderPlan;
  const setInputs = (patch) => setRenderInputs((prev) => ({ ...prev, ...patch }));
  return {
    options: [
      canUseLtxReferences && {
        id: fieldId('ltx-references'), label: 'Use LTX reference images (Ingredients adapter; 5s minimum; no song audio or end frame)',
        checked: useLtxReferences, disabled: ltxReferencesGreyboxBlocked,
        onChange: (on) => setInputs({ ltxReferences: on, ...(on ? { songAudio: false, endFrame: false } : {}) }),
      },
      referenceBackend === 'grok' && !storyboardDefault && scene.referenceImageId && {
        id: fieldId('start-frame-layout'), checked: startFrameLayout, onChange: (on) => setInputs({ startFrameLayout: on }),
        label: 'Start frame for layout only (its people take the clip references\' looks; the clip may not open on it exactly)',
      },
      FRAME_AS_REFERENCE_BACKENDS.has(referenceBackend) && !performance && scene.referenceImageId && {
        id: fieldId('frame-route'), checked: frameOnly, onChange: (on) => setInputs({ frameRoute: on ? 'image' : undefined }),
        label: frameOnly ? 'Image-to-video from the start frame (clip references left out)'
          : 'Route: start frame sent as the first reference image when the shot has clip references; tick for plain image-to-video',
      },
    ],
    frameNotices: [
      useLtxReferences && !ltxReferencesGreyboxBlocked && {
        id: 'ltx-length', text: 'For a 1–4s clip, turn off LTX reference images and pick a shorter Clip length. The opening frame still guides the render.',
      },
      ltxReferencesReason && { id: 'ltx-reason', text: ltxReferencesReason },
      canUseLtxReferences && ltxReferencesGreyboxBlocked && { id: 'ltx-greybox', text: 'Clear the greybox reference to use LTX reference images.' },
    ],
  };
}

/** Render, and the other ways to fill the shot. */
function clipActions({ scene, sourceWindow, renderPlan, media, takes, actions, generateVideo, generateStoryboardClip, withFrameTarget, setSwapKind, upscale, erase, trimToShot }) {
  const { storyboardDefault, storyboardRefusal, tierChoices, tierPriced, renderBlocked, sendingClip, videoRefusal, performance, capability, renderCost, clipJobs } = renderPlan;
  const storyboard = storyboardDefault ? storyboardClipActions({
    refusal: storyboardRefusal, generatingFrame: Boolean(media.generatingFrame), onClip: generateStoryboardClip,
    onStill: actions.onGenerateFrame && !sourceWindow ? () => {
      const options = withFrameTarget(null);
      if (options) actions.onGenerateFrame(scene, options);
      else actions.onGenerateFrame(scene);
    } : null,
  }) : [];
  const renders = storyboardDefault ? [] : tierChoices ? tierChoices.map(({ tier, resolution, costUsd }) => ({
    id: tier, testId: `render-${tier}`, label: sendingClip ? 'Sending…' : `Render ${tier}`, icon: Video, busy: sendingClip, disabled: renderBlocked,
    emphasis: tier === 'final' ? 'primary' : undefined, detail: `${resolution}${tierPriced && costUsd != null ? ` · ${formatUsd(costUsd)}` : ''}`,
    title: videoRefusal || `Render this shot's clip as a ${tier} at ${resolution}`, onClick: () => generateVideo(tier),
  })) : [{
    id: 'render', label: sendingClip ? 'Sending…' : `Render${scene.videoHistoryId || clipJobs.length ? ' again' : ''}`, icon: Video, busy: sendingClip,
    emphasis: 'primary', disabled: renderBlocked, onClick: () => generateVideo(),
    title: videoRefusal || (performance
      ? `${capability.style === 'music' ? "Animate this scene's frame to the song" : "Lip-sync this scene's frame to the song"} via ${capability.label} — ${renderCost}`
      : "Render this shot's clip from its still"),
  }];
  return [
    ...storyboard,
    // Before Render, so a paid clip is looked for before it is paid for again.
    media.hasPaidClip && !media.generatingVideo && {
      id: 'collect', label: 'Check again (no new charge)', icon: RefreshCw, title: CHECK_AGAIN_TITLE, onClick: () => actions.onCollectVideo(scene),
    },
    ...renders,
    upscale.canUpscale && { id: 'upscale', label: upscale.pending ? 'Opening upscale…' : 'Upscale', icon: Maximize2, disabled: upscale.disabled, onClick: upscale.openUpscale },
    trimToShot.canTrim && {
      id: 'trim', label: trimToShot.trimming ? 'Trimming…' : 'Trim to shot', icon: Scissors, busy: trimToShot.trimming, disabled: trimToShot.disabled, onClick: trimToShot.trim,
      title: 'Cut this clip to the frames the shot plays (offset, length and speed), so an upscale pays only for those. The full clip stays as a take.',
    },
    erase.canErase && {
      id: 'erase', label: erase.pending ? 'Opening eraser…' : 'Erase object', icon: Eraser, disabled: erase.disabled, onClick: erase.openErase,
      title: 'Paint over an unwanted object in this clip and erase it without re-rendering the shot',
    },
    actions.onPlacePoolItem && {
      id: 'swap', label: 'Swap from unused', icon: Shuffle, disabled: takes.busy, onClick: () => setSwapKind('video'),
      title: 'Pick a clip made for this video that no shot uses: this shot\'s other takes, other shots\', or the floor',
    },
    scene.videoHistoryId && media.canContinueShot && {
      id: 'continue', label: 'Continue shot', icon: Video, disabled: media.settingsSaving || Boolean(media.generatingVideo), onClick: () => actions.onContinueVideo(scene),
      title: 'Native-extend this clip from its final latent frames and attach the longer result to this scene',
    },
    actions.onImportClipTake && {
      id: 'import', label: 'Import clip take', icon: Clapperboard, disabled: takes.busy, onClick: () => actions.onImportClipTake(scene),
      title: 'Pick an existing clip from the gallery (e.g. made in an external tool) as a take',
    },
  ];
}

/** Why Render is off, on the card itself: a tooltip never shows on a phone. */
function clipRefusals({ layer, sourceWindow, renderPlan, actions, applyPatch }) {
  const { storyboardDefault, storyboardRefusal, videoRefusal, performanceBlocked, guidesFailed } = renderPlan;
  if (storyboardDefault) return [storyboardRefusal && { id: 'storyboard', testId: 'storyboard-clip-refusal', tone: 'warning', text: storyboardRefusal }];
  if (layer !== 'footage') return [];
  return [
    videoRefusal && videoRefusal !== performanceBlocked && {
      id: 'refusal', testId: 'render-refusal', tone: 'warning', text: videoRefusal,
      action: sourceWindow && { label: 'Use its own clip', onClick: () => applyPatch({ sourceTake: null }) },
    },
    guidesFailed && actions.onReloadCastMedia && castGuidesNotice(actions.onReloadCastMedia, 'this clip'),
  ];
}

/**
 * Where the shot's clip renders, what it sends and its render actions. `renderPlan` (`buildSceneRenderPlan`)
 * decides what is offered; `inputs` holds the card's render picks and their setters, and `editing` its save helpers.
 */
export default function SceneClipForm({
  scene, project, layer, fromSheet, sourceWindow, renderPlan, media, takes, actions, fieldId, clipPreview, inputs, editing, saveShot, referenceTarget,
  generateVideo, generateStoryboardClip, withFrameTarget, setSwapKind, upscale, erase, trimToShot,
}) {
  const { renderPick, setRenderPick, renderOptions, setRenderOptions, setRenderInputs, clipReferenceSaveState, setClipReferenceSaveState } = inputs;
  const { cardRequest, canUseLtxReferences, useLtxReferences, endFramePlan, renderCost, tierChoices } = renderPlan;
  const footage = layer === 'footage';
  const { onEditLocal, onSave } = actions;
  const renderer = useClipRenderer({
    id: fieldId('render-on'), value: renderPick, onChange: setRenderPick, options: renderOptions, onOptionsChange: setRenderOptions,
    performance: renderPlan.performance, scene, scenes: project?.scenes, models: media.videoModels, defaultModel: media.defaultVideoModel,
    saved: media.falVideoSettings || {}, minFrames: useLtxReferences ? LTX_REFERENCES_MIN_FRAMES : null,
  });
  const form = {
    renderer: { ...renderer, notices: [renderCost && !tierChoices && { id: 'cost', text: renderCost }] },
    ...(footage ? {
      ...clipOptions({ scene, renderPlan, fieldId, setRenderInputs }),
      references: clipReferences({
        editStoredPicks: Boolean(referenceTarget), project, scene, castMedia: media.castMedia, startFrameLayout: renderPlan.startFrameLayout,
        backend: renderPlan.referenceBackend, model: renderPlan.referenceModel, songAudio: cardRequest.songAudio.state === 'on',
        capacityOverride: useLtxReferences ? 8 : renderPlan.runwayEndFrameOn ? renderPlan.referenceCapacity : undefined,
        endFrameBlocksReferences: renderPlan.endFrameBlocksReferences, ltxReferencesOff: canUseLtxReferences && !useLtxReferences,
        onEditLocal, onSave, saveState: clipReferenceSaveState, onSaveState: setClipReferenceSaveState,
      }),
      prompt: clipPrompt({ scene, layer, fromSheet, fieldId, onEditLocal, onSave, ...editing }),
      request: clipRequest({
        id: fieldId('inputs'), request: renderPlan.previewRequest, previewBody: renderPlan.clipPreviewBody, preview: clipPreview,
        onChange: (patch) => setRenderInputs((prev) => ({
          ...prev, ...patch, ...(patch.songAudio === true || patch.endFrame === true ? { ltxReferences: false } : {}),
        })),
      }),
    } : {}),
    notices: [endFramePlan.endImageId && {
      id: 'end-frame', testId: 'end-frame-plan', tone: endFramePlan.used ? 'muted' : 'warning', text: endFramePlan.used ? 'The clip ends on the end frame.' : `${endFramePlan.reason}.`,
    }],
    actionsTestId: 'clip-actions',
    actions: clipActions({ scene, sourceWindow, renderPlan, media, takes, actions, generateVideo, generateStoryboardClip, withFrameTarget, setSwapKind, upscale, erase, trimToShot }),
    refusals: clipRefusals({ layer, sourceWindow, renderPlan, actions, applyPatch: editing.applyPatch }),
  };
  const slots = {
    renderer: renderPlan.showLtxVideoDecoder && (
      <LtxVideoDecoderSelect id={fieldId('video-decoder')} value={renderPlan.ltxVideoDecoder}
        onChange={(value) => setRenderInputs((prev) => ({ ...prev, ltxVideoDecoder: value }))} />
    ),
    direction: (
      <>
        {/* The camera move sits with the clip prompt and shows the text it adds to it. */}
        {footage && (
          <SceneCameraControls scene={scene} fieldId={fieldId} onEditLocal={onEditLocal} onSave={onSave}
            adds={cardRequest.promptAdditions.find((item) => item.id === 'camera-move')?.text || null} />
        )}
        {!isPreMusicShot(scene) && <SceneTimingPlan timing={renderPlan.timing} lipSyncBackend={renderPlan.renderLane} />}
      </>
    ),
    coverage: footage && (
      <>
        {scene.coverage === 'sequence' && <SceneSequenceCoverage project={project} scene={scene} />}
        <SharedTakeOffers scenes={project?.scenes || []} sceneId={scene.sceneId}
          onSave={(sceneId, patch) => { onEditLocal(sceneId, patch); return saveShot(sceneId, patch); }} />
      </>
    ),
  };
  return <ShotClipForm form={form} slots={slots} referenceTarget={referenceTarget} />;
}
