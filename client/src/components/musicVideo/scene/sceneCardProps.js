import { sceneButtonClass as SECONDARY_BUTTON } from '../controlClasses.js';
import { CLIP_TIMING_FPS } from '../../../lib/musicVideoLayers.js';

// #8985: what a composed render shows for this scene's span.
export const LAYER_LABELS = { footage: 'Footage', still: 'Still image', card: 'Title card', code: 'Code-drawn' };
export const STILL_MOVE_LABELS = [['hold', 'Hold'], ['push', 'Push in'], ['pan', 'Pan']];
// #10583: the shared lyric type's zone and style for this shot (composition documents).
export const SHOT_MODE_LABELS = { cutaway: 'Cutaway', performance: 'Performance (lip-sync)', music: 'Performance (music-driven)' };
export const PRIMARY_BUTTON = 'port-studio-btn port-studio-btn-primary flex gap-1 min-h-[44px] pointer-fine:sm:min-h-0 whitespace-nowrap';
export const DOWNLOAD_FIELDS = new Set(['startSec', 'endSec', 'offsetFrames', 'speedFps', 'reverse', 'mirror', 'loop', 'holdLastFrame', 'sourceTake', 'videoHistoryId', 'frameFit', 'imageTreatments']);
// The two timeline-bound scene fields rendered as identical number inputs.
export const SCENE_TIME_FIELDS = [['Start', 'startSec'], ['End', 'endSec']];

// A time as a frame of the 24 fps cut grid, the numbers the director counts in.
export const frameAt = (sec) => Math.round(sec * CLIP_TIMING_FPS);
export const frameSpan = (scene) => `fr ${frameAt(scene.startSec)}–${frameAt(scene.endSec)}`;

// A clip already rendering never blocks another (#15128): a shot can render locally and on grok at once.
// #11040: the one owner of whether a video render may start.
export function videoGenerationRefusal({ settingsSaving, speakerUnsaved, referenceImageId, videoBlockedReason, performanceBlocked, needsStill = true }) {
  if (videoBlockedReason) return videoBlockedReason;
  if (performanceBlocked) return performanceBlocked;
  if (speakerUnsaved) return 'Save the speaker / singer edit first';
  if (settingsSaving) return 'Saving settings…';
  if (needsStill && !referenceImageId) return 'Generate a reference frame first';
  return null;
}

const pick = (group, key, fallback = undefined) => (group && group[key] !== undefined ? group[key] : fallback);

/** Normalizes SceneCard's domain-grouped props (`position`, `composition`, `media`, `takes`, `actions`) with defaults. */
export function normalizeSceneCardProps({ position, composition, media, takes, actions }) {
  const pos = {
    index: pick(position, 'index'),
    isLast: pick(position, 'isLast'),
    shotName: pick(position, 'shotName', null),
    posterSrc: pick(position, 'posterSrc'),
    prevStartSec: pick(position, 'prevStartSec', null),
    nextEndSec: pick(position, 'nextEndSec', null),
    previousHasClip: pick(position, 'previousHasClip', false),
    nextHasFrame: pick(position, 'nextHasFrame', false),
    stepShot: pick(position, 'stepShot', null),
  };

  const comp = {
    projectId: pick(composition, 'projectId', null),
    aspect: pick(composition, 'aspect', '16:9'),
    shotNumbers: pick(composition, 'shotNumbers', undefined),
    layered: pick(composition, 'layered', false),
    documentComposition: pick(composition, 'documentComposition', false),
    manifestOwnsShots: pick(composition, 'manifestOwnsShots', false),
    shotOrderOwner: pick(composition, 'shotOrderOwner', 'the composition document'),
    footageOptional: pick(composition, 'footageOptional', false),
    songDurationSec: pick(composition, 'songDurationSec', null),
    songAudioUrl: pick(composition, 'songAudioUrl', null),
    songReview: pick(composition, 'songReview', null),
    storyboardId: pick(composition, 'storyboardId', null),
    storyboardShot: pick(composition, 'storyboardShot', null),
  };

  const med = {
    generatingFrame: pick(media, 'generatingFrame'),
    generatingVideo: pick(media, 'generatingVideo'),
    generatingEndFrame: pick(media, 'generatingEndFrame', false),
    frameProgress: pick(media, 'frameProgress', null),
    videoProgress: pick(media, 'videoProgress', null),
    videoJobs: pick(media, 'videoJobs', null),
    hasPaidClip: pick(media, 'hasPaidClip', false),
    upscaleJobs: pick(media, 'upscaleJobs', []),
    falEnabled: pick(media, 'falEnabled', false),
    settingsSaving: pick(media, 'settingsSaving'),
    videoBlockedReason: pick(media, 'videoBlockedReason'),
    videoBlockedReasonFor: pick(media, 'videoBlockedReasonFor', null),
    lipSyncBackend: pick(media, 'lipSyncBackend', ''),
    falVideoSettings: pick(media, 'falVideoSettings', null),
    videoModels: pick(media, 'videoModels', []),
    defaultVideoModel: pick(media, 'defaultVideoModel', ''),
    canContinueShot: pick(media, 'canContinueShot'),
    castMedia: pick(media, 'castMedia', null),
    greyboxPlaces: pick(media, 'greyboxPlaces', {}),
    failedScenes: pick(media, 'failedScenes', null),
    performanceReview: pick(media, 'performanceReview', null),
    repairBusy: pick(media, 'repairBusy', false),
  };

  const tk = {
    busy: pick(takes, 'busy', false),
    pending: pick(takes, 'pending', null),
    checking: pick(takes, 'checking', null),
  };

  const act = {
    onMove: pick(actions, 'onMove'),
    onDelete: pick(actions, 'onDelete'),
    onEditLocal: pick(actions, 'onEditLocal'),
    onSave: pick(actions, 'onSave'),
    onApplySaved: pick(actions, 'onApplySaved', null),
    onSetDone: pick(actions, 'onSetDone', null),
    onApproveFinal: pick(actions, 'onApproveFinal', null),
    onUpscaleQueued: pick(actions, 'onUpscaleQueued', null),
    onSplit: pick(actions, 'onSplit'),
    onMergeNext: pick(actions, 'onMergeNext'),
    onMergePrevious: pick(actions, 'onMergePrevious', null),
    onUndoBoardEdit: pick(actions, 'onUndoBoardEdit', null),
    undoingBoard: pick(actions, 'undoingBoard', false),
    onMoveStart: pick(actions, 'onMoveStart', null),
    onMoveEnd: pick(actions, 'onMoveEnd', null),
    onRepairPerformance: pick(actions, 'onRepairPerformance'),
    onGenerateFrame: pick(actions, 'onGenerateFrame'),
    onGenerateEndFrame: pick(actions, 'onGenerateEndFrame'),
    onGenerateVideo: pick(actions, 'onGenerateVideo'),
    onCollectVideo: pick(actions, 'onCollectVideo', null),
    onContinueVideo: pick(actions, 'onContinueVideo'),
    onReloadCastMedia: pick(actions, 'onReloadCastMedia', null),
    onOpenPreview: pick(actions, 'onOpenPreview'),
    onSelectTake: pick(actions, 'onSelectTake'),
    onReviewTake: pick(actions, 'onReviewTake'),
    onRejectUnusedTakes: pick(actions, 'onRejectUnusedTakes', null),
    onSwapFrames: pick(actions, 'onSwapFrames', null),
    onMarkTake: pick(actions, 'onMarkTake', null),
    onMoveTake: pick(actions, 'onMoveTake', null),
    onDeleteTake: pick(actions, 'onDeleteTake', null),
    onCheckTake: pick(actions, 'onCheckTake', null),
    onPoolMarked: pick(actions, 'onPoolMarked', null),
    onImportTake: pick(actions, 'onImportTake'),
    onImportClipTake: pick(actions, 'onImportClipTake'),
    onPlacePoolItem: pick(actions, 'onPlacePoolItem'),
    onTrimClip: pick(actions, 'onTrimClip'),
    onHandheldClip: pick(actions, 'onHandheldClip', null),
    onContinueFromPrevious: pick(actions, 'onContinueFromPrevious'),
    onEndFromNext: pick(actions, 'onEndFromNext'),
    onStoryboardBoard: pick(actions, 'onStoryboardBoard', null),
    onApplyCameos: pick(actions, 'onApplyCameos', null),
    onVaryWipes: pick(actions, 'onVaryWipes', null),
    shotCode: pick(actions, 'shotCode', null),
    onClose: pick(actions, 'onClose', null),
  };

  return { position: pos, composition: comp, media: med, takes: tk, actions: act };
}

export const CHECK_AGAIN_TITLE = 'The provider accepted this clip, but it never arrived. Fetch it without paying again.';

export { SECONDARY_BUTTON };
