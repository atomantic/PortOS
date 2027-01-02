// Dockable Film Editor workspace composing Stage, Ingredients, Timeline, Shots, Shot Inspector, Script, Cast, Soundtrack, Guide, and Development panes.

import { filmShotLabel } from './filmShotLabel.js';
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { releaseMediaLevel, setMediaLevel } from '../../lib/mediaLevel.js';
import { safeWriteJsonStorage } from '../../lib/safeStorage.js';
import { formatDurationSec, } from '../../lib/formatters.js';
import { lazyWithReload } from '../../lib/lazyWithReload.js';
import { findPaneForPanel, focusDockPanel } from '../../lib/dockLayout.js';
import { isFilmLookNeutral } from '../../lib/filmLook.js';
import { shotEffectCount } from '../../lib/musicVideoShotEffects.js';
import useFileObjectUrl from '../../hooks/useFileObjectUrl.js';
import useMounted from '../../hooks/useMounted.js';
import useFilmPlayheadFrame from '../../hooks/useFilmPlayheadFrame.js';
import { Aperture, BookOpen, Box, Camera, Clapperboard, FileText, Film as FilmIcon, FolderOpen, Frame, Library, List, Music, SlidersHorizontal, Sparkles, Type, Users, Zap } from '../icons';
import { trackAudioUrl } from '../../services/apiTracks.js';
import { trimVideo, uploadGalleryImage, uploadGalleryVideo } from '../../services/apiImageVideo.js';
import { createFilmHandoffFrame } from '../../services/apiFilm.js';
import toast from '../ui/Toast';
import { shotFilmLook } from '../../../../server/lib/musicVideo/musicVideoFilmLook.js';
import { defaultFilmPrevizShot, filmPrevizFrameAt, filmPrevizProblems, filmPrevizProject, filmPrevizSet } from '../../../../server/lib/film/filmPreviz.js';
import ShotTimeline from '../musicVideo/shot/ShotTimeline';
import { ON_START_SEC, RESTART_SEC } from '../musicVideo/shot/ShotStepper';
import PlanCoveragePanel from '../musicVideo/planCoverage/PlanCoveragePanel.jsx';
import { filmCoverageInput, filmShotRetimed } from '../../../../server/lib/video/coveragePlanInputs.js';
import { filmCoverageApply } from '../../../../server/lib/video/coveragePlanApply.js';
import { hashString } from '../../lib/hashString.js';
import VideoEditorWorkspace from '../videoEditor/VideoEditorWorkspace.jsx';
import { CaptionedAudio } from '../media/CaptionedMedia.jsx';
import { useEditorMonitor } from '../../hooks/useEditorMonitor.js';
import useFilmTimelineAudio from './soundtrack/useFilmTimelineAudio.js';
import useFollowShots from './soundtrack/useFollowShots.js';
import FilmLookStudioPanel from './FilmLookStudioPanel.jsx';
import FilmUndoButtons from './undo/FilmUndoButtons.jsx';
import FilmCameraPanel from './camera/FilmCameraPanel.jsx';
import FilmTextPanel from './text/FilmTextPanel.jsx';
import { shotCrop } from '../../../../server/lib/film/filmFrame.js';
import { shotTextWindow } from '../../../../server/lib/film/shotText.js';
import { MUSIC_VIDEO_SHOT_GLITCH_LIMIT } from '../../../../server/lib/musicVideo/signalTuning.js';
import { filmCameraMarkers, filmCameraRows } from '../../../../server/lib/film/camera/filmCameraCuts.js';
import { filmShotCamera } from '../../../../server/lib/film/camera/filmCameraSetups.js';
import FilmScriptEditor from './FilmScriptEditor';
import useFilmPlayback from './useFilmPlayback';
import { timelineShotAt } from '../../lib/musicVideoTimeline.js';
import { filmChangeRanges } from './versions/filmVersionText.js';
import { filmCuePictureStale } from '../../../../server/lib/film/soundtrack/cuePicture.js';
import FilmSoundtrackPanel from './FilmSoundtrackPanel';
import FilmPrevizPanel from './FilmPrevizPanel.jsx';
import FilmDevelopmentPanel, { linkableShots } from './FilmDevelopmentPanel.jsx';
import useFilmPrevizCatalog from './useFilmPrevizCatalog.js';
import useFilmShotLength from './useFilmShotLength.js';
import useFilmPromptCast from './useFilmPromptCast.js';
import { composeShotPrompt, scriptShotPrompt } from '../../lib/filmShotPrompt.js';
import FilmShotEditor from './FilmShotEditor.jsx';
import useFilmTakeDelete from './useFilmTakeDelete.js';
import { joinChanges } from './undo/settingChanges.js';
import { useFilmTakeFacts } from './useFilmTakeShortfalls.js';
import useClipTravelAdvice from '../../hooks/useClipTravelAdvice.js';
import { FilmTakesPromptPanel, filmTakeTravelEntries } from './FilmShotPrompt.jsx';
import { FilmShotsPanel } from './FilmShotsPanel.jsx';
import FilmApplySettings from './apply/FilmApplySettings.jsx';
import FilmShotInspector from './FilmShotInspector.jsx';
import { isFilmInspectorSection } from './filmDockLayout.js';
import { filmShotActions } from './filmShotActions.js';
import { FilmGuidePanel, FilmStagePanel } from './FilmStagePanel.jsx';
import { shotChoices, shotPosters } from './filmTakes.js';
import { approveFilmTake, filmDefaultTake, followShotsTrack, hasUsableFilmClip, stableFilmShotIds, filmScript, filmSpeakers, filmSrt, filmVoiceLinesStatus, filmVoiceSource, insertFilmNote, insertFilmShotAfter, insertFilmTake, promoteFilmShot, rejectFilmTakes, setFilmTakeNote, lengthenFilmShot, mergeFilmShot, removeFilmShot, moveFilmShotCut, moveFilmTakeFirst, removeFilmNote, removeFilmTake, filmShotMoveBlock, planFilmShotMove, resolveSoundtrackCues, selectTrackTake, setFilmStartStill, setFilmTakeReview, soundtrackTrackKey, splitFilmShot } from '../../lib/filmScript.js';
import { filmOpenScriptRecoveryAction, toastFilmRecoveryError } from './filmRecoveryToast.jsx';
import { movedCuts } from '../../../../server/lib/film/retime/rolledCutPatch.js';
import { staleShotFinishingIds } from '../../../../server/lib/film/shotFinishing.js';
import { takeRepairNeighbors } from '../../../../server/lib/film/takeRepair/takeRepairPin.js';
import { FILM_EFFECT_OPTIONS } from './filmEffectOptions.js';

const CatalogCastPanel = lazyWithReload(() => import('../CatalogCastPanel'));
const FilmIngredientsPanel = lazyWithReload(() => import('./ingredients/FilmIngredientsPanel.jsx'));
const FilmSceneStudy = lazyWithReload(() => import('./study/FilmSceneStudy.jsx'));
const FilmClipRefinement = lazyWithReload(() => import('./refine/FilmClipRefinement.jsx'));
const shotName = (shot) => `shot ${filmShotLabel(shot)}`;
const time = formatDurationSec;
const _FILM_FPS = 24;
const EMPTY_FINISHING = Object.freeze({
  filmLook: null,
  frame: { aspect: '16:9', height: 1080 },
  shots: {},
  cameras: null,
  available: false,
  busy: false,
  setFilmLookLocal: () => {},
  saveFilmLook: () => {},
  saveFrame: () => {},
  patchShot: () => {},
  editCameras: () => {},
  previewShot: () => {},
  settleShot: () => {},
});
const NO_SCENES = Object.freeze([]);
// What a moved cut could not keep in film time (server/lib/film/retime/rolledCutPatch.js), by shot.
const ROLL_LOSSES = Object.freeze({
  clip: (id) => `Shot ${id}'s clip could not keep its place, so its picture moved with the cut.`,
  text: (id) => `Shot ${id}'s text ended before the cut and is now hidden.`,
  glitch: (id) => `Shot ${id} lost a glitch that fell before the cut.`,
  cue: (id) => `A sound cue placed at shot ${id} could not keep its time, so it now starts with the shot.`,
});
const FilmCreditsEditor = lazyWithReload(() => import('./FilmCreditsEditor.jsx'));

const EMPTY_PREVIZ = Object.freeze({ previz: { cast: [], shots: {} }, available: false, busy: false, commit: () => {} });
// The Film page owns the still jobs (#24684) so its version controls can see them.
const NO_STILL_JOBS = Object.freeze({ rendering: new Set(), add: () => {} });
const NO_CLIP_JOBS = Object.freeze({ rendering: new Set(), add: () => {} });
const EMPTY_DEVELOPMENT = Object.freeze({ library: null, studies: [], count: null, busy: false, error: null });

function SoundtrackAudio({ trackKey, registry, gain, ...props }) {
  const media = useRef(null);
  useLayoutEffect(() => {
    const element = media.current;
    registry.set(trackKey, element);
    return () => {
      element.pause();
      releaseMediaLevel(element);
      registry.delete(trackKey);
    };
  }, [registry, trackKey]);
  useLayoutEffect(() => { setMediaLevel(media.current, gain, { mix: true }); }, [gain]);
  return <CaptionedAudio ref={media} data-soundtrack={trackKey} {...props} />;
}

function cueSheet(plan) {
  return plan.scenes.flatMap((shot) => shot.blocks.filter((line) => line.name).map((line) =>
    `${time(shot.startSec)} – ${time(shot.endSec)}   ${line.name}\n${line.text}`)).join('\n\n');
}


function FilmCastPane({ workId, title, universeId, loaded, onLoad, onChange }) {
  if (!loaded) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-3 text-center">
        <p className="text-xs text-port-text-muted">Link characters and ingredients from your Catalog.</p>
        <button type="button" className="port-studio-btn" onClick={onLoad}>Load cast</button>
      </div>
    );
  }
  return (
    <Suspense fallback={<p role="status" className="text-xs text-port-text-muted">Opening cast…</p>}>
      <CatalogCastPanel refKind="work" refId={workId} refLabel={title} preferUniverseId={universeId} onChange={onChange} />
    </Suspense>
  );
}

// onChange applies a script edit the open shot editor follows (it folds any outside body change into its frozen excerpt);
// onReplaceBody is for a rewrite it cannot follow and remounts the editor.
// Both take the edit's undo label as a second argument; the script editor's typing passes none and is not undoable here.
// A labelled onChange also saves itself when nothing else was unsaved (`autosaving` until it lands); a rewrite does with `{ save: true }`.
// `settings` names the saved settings the edit changed with the text, so its Undo takes both back (undo/useFilmBodyEdits.js).
export default function FilmWorkspace({
  workId, posterFile = '', onSetPoster = null, title, moodBoardId = null, universeId = null, body, plan, shotId, reading, scriptEditReset, onChange: onEditScript, onReplaceBody, onDropDeleted, lastEdit = null, nextEdit = null, onSave, saving, autosaving = false, onView, onGenerate, generateBlocked = false, worldStyle = '', imageStyle, onStyleChange,
  disabled, dirty, missing, playingShotRef, changeRequest = null, onChangeRequestTaken, onDraftSaved = null, soundtrack, finishing = EMPTY_FINISHING, previz = EMPTY_PREVIZ,
  onSaveCredits = null, development = EMPTY_DEVELOPMENT, cuts, drafts = [], activeDraftId = null, stillJobs = NO_STILL_JOBS, clipJobs = NO_CLIP_JOBS,
  dockLayout, panelRequest = null, showIngredients = false, activeDraftTextPending = false, initialInspectorSection = null, inspectorSectionRequest = null, onDockLayoutChange, onFocusPanel = null, castLoaded, onLoadCast, takes, setTakes, recording, setRecording,
}) {
  const [inspectorSection, setInspectorSection] = useState(() => (
    isFilmInspectorSection(initialInspectorSection) ? initialInspectorSection : 'takes'
  ));
  useEffect(() => {
    if (inspectorSectionRequest?.sectionId) setInspectorSection(inspectorSectionRequest.sectionId);
  }, [inspectorSectionRequest]);
  const [editRequest, setEditRequest] = useState(null);
  // Cleared on leaving the script. Clearing while it is closed would also drop an Edit shot click made as the page shows.
  useEffect(() => (reading ? () => setEditRequest(null) : undefined), [reading]);
  const [studying, setStudying] = useState(false);
  const studyShots = useMemo(() => linkableShots(plan), [plan]);
  const startStudy = useCallback(() => setStudying(true), []);
  const [editorSection, setEditorSection] = useState(null);
  const reviewing = editorSection !== null;
  // The shot editor has its own Undo button, so its edits raise no toast over its controls.
  const onChange = (next, label, options) => onEditScript(next, label, { announce: !reviewing, ...options });
  const [creditEditor, setCreditEditor] = useState(null);
  // The version comparison the shot editor was opened for, if any (#25769).
  const [versionCompare, setVersionCompare] = useState(null);
  // The saved clip take Edit clip is open for (#25120).
  const [refining, setRefining] = useState(null);
  // The still the shot editor was opened to edit, if any.
  const [editingStill, setEditingStill] = useState(null);
  // The id of the shot whose settings are being copied to others.
  const [settingsSourceId, setSettingsSourceId] = useState(null);
  // The default clip's own length, read from the stage player once its metadata loads; null until then (or when it reports none).
  const [loadedClip, setLoadedClip] = useState(null);
  const reportClipLength = useCallback((src, sec) => {
    setLoadedClip(Number.isFinite(sec) && sec > 0 ? { src, sec } : null);
  }, []);
  const [keeping, setKeeping] = useState(false);
  const [handingOff, setHandingOff] = useState(false);
  const mounted = useMounted();
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const [effectsEl, setEffectsEl] = useState(null);
  const [stageLookOn, setStageLookOn] = useState(true);
  const [stage3d, setStage3d] = useState(false);
  const [orbit, setOrbit] = useState(false);
  const [loopShot, setLoopShot] = useState(false);
  const stageMediaRef = useRef(null);
  const internalPlayingShot = useRef(null);
  const playingShot = playingShotRef || internalPlayingShot;
  const stillsRevision = drafts.find((item) => item.id === activeDraftId) || null;
  // Batches and credit cards use the saved frame. A failed edit stays visible until Retry.
  const frameBlock = finishing.framePending
    ? (finishing.error ? 'Retry the frame save in Project.' : 'Saving the project frame…')
    : null;
  const renderBlock = action => dirty || saving || disabled || !stillsRevision?.contentHash ? `Save the script before ${action}.` : frameBlock;
  const ready = !plan.issues.length && !!plan.scenes.length;
  const selected = plan.scenes.find((item) => item.sceneId === shotId);
  const staleShot = !reading && ready && Boolean(shotId) && !selected;

  const open = useCallback((id, options) => (options ? onView(id, false, options) : onView(id, false)), [onView]);
  const script = useCallback((id) => onView(id, true), [onView]);
  const editShot = useCallback((id) => {
    setEditRequest(previous => ({ id, sequence: (previous?.sequence ?? 0) + 1 }));
    script(id);
  }, [script]);
  const canPromote = !disabled && !saving && !autosaving && !activeDraftTextPending && !plan.issues.length;
  // Ids a removed shot left behind (saved finishing, blocking, render jobs): a new shot reusing one would inherit them.
  const reservedShotIds = () => [
    ...Object.keys(finishing.shots ?? {}), ...Object.keys(previz.previz?.shots ?? {}),
    ...stillJobs.rendering, ...(stillJobs.failed?.keys() ?? []), ...clipJobs.rendering, ...(clipJobs.failed?.keys() ?? []),
  ];
  const openShotInScript = (targetId) => {
    setEditorSection(null);
    if (targetId == null) {
      setEditRequest(null);
      script(undefined);
      return;
    }
    editShot(targetId);
  };
  const recoveryLiveRef = useRef(null);
  recoveryLiveRef.current = {
    workId,
    activeDraftId,
    finishing,
    soundtrack,
    previz,
    canPromote,
    reservedShotIds,
    onReplaceBody,
    carrySplits,
    rollCuts,
    open,
    openShotInScript,
  };
  const recoveryToastIdsRef = useRef(new Set());
  useEffect(() => () => {
    for (const id of recoveryToastIdsRef.current) toast.dismiss?.(id);
    recoveryToastIdsRef.current.clear();
  }, [workId, activeDraftId]);
  const showRecoveryError = (message, action, options) => {
    const id = toastFilmRecoveryError(message, action, options);
    if (id) recoveryToastIdsRef.current.add(id);
  };
  const promoteShot = (targetId, fence = null) => {
    const live = recoveryLiveRef.current;
    if (!mounted.current || !live?.canPromote || !targetId) return null;
    if (fence) {
      if (live.workId !== fence.expectedWorkId || live.activeDraftId !== fence.expectedDraftId) return null;
      if (bodyRef.current !== fence.expectedBody) return null;
    }
    const result = promoteFilmShot(bodyRef.current, targetId, { reserved: live.reservedShotIds() });
    if (!result) return null;
    live.onReplaceBody(result.body, 'Name shot', { save: true });
    live.open(result.sceneId);
    return result.sceneId;
  };
  const recoveryActionFor = (targetId, fence = null) => {
    const live = recoveryLiveRef.current;
    const snapshotBody = bodyRef.current;
    const snapshotWorkId = live.workId;
    const snapshotDraftId = live.activeDraftId;
    if (fence && (snapshotWorkId !== fence.expectedWorkId || snapshotDraftId !== fence.expectedDraftId)) {
      return null;
    }
    const expectedBody = fence ? fence.expectedBody : snapshotBody;
    const bodyUnchanged = snapshotBody === expectedBody;
    const current = targetId ? filmScript(snapshotBody).scenes.find((item) => item.sceneId === targetId) : null;
    if (bodyUnchanged && current?.estimated && live.canPromote) {
      const expected = { expectedBody: snapshotBody, expectedWorkId: snapshotWorkId, expectedDraftId: snapshotDraftId };
      return { label: 'Name this shot', onClick: () => promoteShot(targetId, expected) };
    }
    return filmOpenScriptRecoveryAction({
      targetId,
      snapshotBody,
      expectedBody,
      getBody: () => bodyRef.current,
      isCurrentContext: () => {
        const currentLive = recoveryLiveRef.current;
        return mounted.current && currentLive.workId === snapshotWorkId && currentLive.activeDraftId === snapshotDraftId;
      },
      onOpenScript: (id) => recoveryLiveRef.current.openShotInScript(id),
    });
  };
  recoveryLiveRef.current.showRecoveryError = showRecoveryError;
  recoveryLiveRef.current.recoveryActionFor = recoveryActionFor;

  // Merge persisted film look + per-shot looks & start/mid/end shot effects onto the screenplay scenes.
  const filmProject = useMemo(() => ({
    id: workId,
    filmLook: finishing.filmLook ?? null,
    scenes: plan.scenes.map((scene) => {
      const extra = finishing.shots?.[scene.sceneId];
      const crop = shotCrop(finishing.frame, extra);
      return extra || crop ? { ...scene, ...extra, crop } : scene;
    }),
  }), [workId, finishing.filmLook, finishing.frame?.fit, finishing.shots, plan.scenes]);

  const liveShotIds = useMemo(() => plan.scenes.map((scene) => scene.sceneId), [plan.scenes]);
  const staleFinishingIds = useMemo(() => staleShotFinishingIds(finishing.shots, liveShotIds), [finishing.shots, liveShotIds]);

  const totalEffects = useMemo(
    () => filmProject.scenes.reduce((sum, scene) => sum + shotEffectCount(scene, FILM_EFFECT_OPTIONS), 0),
    [filmProject.scenes],
  );
  const lookActive = !isFilmLookNeutral(finishing.filmLook)
    || filmProject.scenes.some((scene) => !isFilmLookNeutral(scene.filmLook));

  // Keep route mode (/script vs /shot) synchronized with the pane hosting Stage / Script.
  useEffect(() => {
    onDockLayoutChange((prev) => {
      if (reading) {
        const pane = findPaneForPanel(prev, 'script');
        if (!pane || pane.activeTab === 'script') return prev;
        return activateInTree(prev, pane.id, 'script');
      }
      const stagePane = findPaneForPanel(prev, 'stage');
      const sharedWithScript = stagePane?.tabs.includes('script');
      if (!stagePane || !sharedWithScript || stagePane.activeTab === 'stage') return prev;
      return activateInTree(prev, stagePane.id, 'stage');
    });
  }, [reading, onDockLayoutChange]);

  // Activate cast lazy loading automatically if the user clicks the Cast tab in the dock.
  const castPane = findPaneForPanel(dockLayout, 'cast');
  const castTabActive = castPane?.activeTab === 'cast';
  const prevCastActive = useRef(castTabActive);
  useEffect(() => {
    if (!prevCastActive.current && castTabActive && !castLoaded) onLoadCast?.();
    prevCastActive.current = castTabActive;
  }, [castTabActive, castLoaded, onLoadCast]);

  const audioUrl = useFileObjectUrl(recording);
  const clipStarts = useMemo(() => Object.fromEntries(Object.entries(finishing.shots ?? {})
    .filter(([, entry]) => entry?.clipStartSec > 0).map(([id, entry]) => [id, entry.clipStartSec])), [finishing.shots]);
  const [audition, setAudition] = useState(null);
  const candidate = soundtrack.audioCue;
  // A generated candidate is heard until it changes or goes stale; a take while the track it stands in for exists.
  const auditionLives = audition && (audition.candidateId ? candidate?.id === audition.candidateId && !filmCuePictureStale(candidate, plan.scenes, finishing)
    : !audition.replaces || soundtrack.tracks.some(track => soundtrackTrackKey(track) === audition.replaces));
  const activeAudition = auditionLives && (!audition.local || audition.draftId === activeDraftId) ? audition : null;
  const follow = useFollowShots({ workId, draft: stillsRevision, plan, shots: finishing.shots, tracks: soundtrack.tracks });
  const listeningTracks = useMemo(() => (!activeAudition ? soundtrack.tracks
    : activeAudition.replaces ? soundtrack.tracks.map(track => soundtrackTrackKey(track) === activeAudition.replaces ? activeAudition.track : track)
      : [...soundtrack.tracks, activeAudition.track]).flatMap(track => follow.play(track) ?? []), [soundtrack.tracks, activeAudition, follow]);
  // Cues sit on the picture clock where their anchor shots are now, so retiming a shot carries its cues.
  const place = useCallback((tracks) => resolveSoundtrackCues(plan, tracks).map((track) => ({ ...track, offsetSec: track.startSec })), [plan]);
  const placedTracks = useMemo(() => place(listeningTracks), [place, listeningTracks]);
  // The timeline keeps showing the saved soundtrack while something else is auditioned.
  const savedTracks = useMemo(() => place(soundtrack.tracks.map(track => follow.play(track) ?? followShotsTrack(track, track.filename))), [place, soundtrack.tracks, follow]);
  const beatTrack = savedTracks.find(track => ['score', 'master'].includes(track.role) && !track.muted && !track.anchorMissing);
  const effectOptions = useMemo(() => ({ ...FILM_EFFECT_OPTIONS, beatTrack }), [beatTrack]);
  const audio = useFilmTimelineAudio(soundtrack, savedTracks, audioUrl, recording, filmProject.scenes);
  const monitor = useEditorMonitor(activeDraftId, audio.keys);
  // A take for an existing cue adds no track, so the track limit gates only new ones.
  const retakeBlocked = !soundtrack.available || disabled || reading || !ready ? 'Open a saved draft in the editor to record.'
    : soundtrack.error ? 'Retry the failed save in Soundtrack.'
      : soundtrack.busy ? 'Waiting for the soundtrack to save…' : '';
  const recordBlocked = retakeBlocked || soundtrack.limitReason || '';
  const auditionEnd = activeAudition ? placedTracks.find(track => soundtrackTrackKey(track) === soundtrackTrackKey(activeAudition.track))?.stopSec : null;
  const looping = !activeAudition && loopShot && !monitor.silent;
  const playback = useFilmPlayback(ready ? plan : { scenes: [], duration: 0 }, shotId, placedTracks, looping, clipStarts, auditionEnd, finishing.shots, monitor.silent);
  const stopAudition = () => {
    if (!audition) return;
    setAudition(null);
    playback.preview(playback.read().t);
  };
  // Leaving the script moves the route to another shot, which makes the player seek there and pause. This effect
  // follows the player's own in the same commit and starts the audition again from its cue.
  const resumeAuditionAt = useRef(null);
  useEffect(() => {
    if (reading || resumeAuditionAt.current === null) return;
    playback.preview(resumeAuditionAt.current, true);
    resumeAuditionAt.current = null;
  }, [reading, playback.preview]);
  // Auditioning chooses the Stage, as a click on its tab does.
  const auditionFrom = (startSec) => {
    const left = changeDockLayout((prev) => focusDockPanel(prev, 'stage'), undefined, timelineShotAt(plan.scenes, startSec)?.sceneId);
    if (left) resumeAuditionAt.current = startSec;
    // A phone shows one panel at a time, and the dock layout alone does not move it.
    onFocusPanel?.('stage');
    playback.preview(startSec, true);
  };
  const startAudition = (cue, gain) => {
    const anchor = plan.scenes.find(item => item.sceneId === cue.picture[0].shotId);
    if (!anchor) return;
    setAudition({ candidateId: cue.id, track: { id: `audition-${cue.id}`, filename: cue.filename, role: cue.role, gain, muted: false,
      anchorShotId: anchor.sceneId, anchorAtSec: anchor.startSec, offsetSec: 0, endSec: cue.durationSec } });
    auditionFrom(anchor.startSec);
  };
  // Hear a take where its cue plays, in place of the current one. Nothing is saved.
  const trackFor = key => soundtrack.tracks.find(track => soundtrackTrackKey(track) === key);
  const auditionTake = (target, take, local = false) => {
    const current = trackFor(target.key);
    const track = current ? selectTrackTake({ ...current, takes: [] }, take)
      : { ...take, ...target.cue, id: 'audition-take', role: target.role, offsetSec: target.cue?.offsetSec ?? 0, gain: 1 };
    setAudition({ file: take.filename, local, draftId: activeDraftId, replaces: current ? target.key : null,
      track: { ...track, followShots: undefined, muted: false, endSec: track.endSec ?? take.durationSec } });
    auditionFrom(target.startSec);
  };
  const recordingMix = {
    url: activeAudition?.local ? activeAudition.file : null, stop: stopAudition, trackFor,
    play: ({ target, startSec, durationSec }, url) => auditionTake(
      target ? { ...target, startSec } : { role: 'voiceover', startSec, cue: { offsetSec: startSec } },
      { filename: url, durationSec }, true),
  };
  useEffect(() => {
    if (audition && (!activeAudition || (!playback.position.playing && playback.position.t >= auditionEnd))) {
      setAudition(null);
      playback.preview(playback.read().t);
    }
  }, [audition, activeAudition, auditionEnd, playback.position, playback.preview, playback.read]);
  const missingTracks = Object.fromEntries(soundtrack.tracks.map((track) => [soundtrackTrackKey(track), !!playback.trackErrors[(follow.play(track) ?? track).filename]]));
  // Keep the score/effects overview. Voiceovers have their own full-length rows.
  const cueRow = useMemo(() => {
    const cues = savedTracks.filter((track) => track.id && track.role !== 'voiceover').map((track) => ({
      id: track.id, startSec: track.startSec, endSec: track.stopSec ?? Math.min(plan.duration, track.startSec + 1), text: track.label || track.filename,
    }));
    return cues.length ? [{ label: 'Cues', cues }] : [];
  }, [savedTracks, plan.duration]);
  // #25113: one Camera row marking where the declared setup changes and which shots have none; each marker selects its shot.
  const cameraRows = useMemo(() => filmCameraRows(plan.scenes, finishing.cameras, finishing.shots), [plan.scenes, finishing.cameras, finishing.shots]);
  const cameraMarkers = useMemo(() => filmCameraMarkers(cameraRows), [cameraRows]);
  const textCues = useMemo(() => plan.scenes.flatMap((scene) => {
    const effect = finishing.shots?.[scene.sceneId]?.textEffect;
    const window = effect && shotTextWindow(effect, scene.startSec, scene.endSec);
    return window ? [{ id: `text-${scene.sceneId}`, ...window, text: effect.text, scene }] : [];
  }), [plan.scenes, finishing.shots]);
  const rawShot = ready && !staleShot ? playback.shot : null;
  const shot = rawShot ? (filmProject.scenes.find((item) => item.sceneId === rawShot.sceneId) || rawShot) : null;
  const currentShotId = shot?.sceneId;
  if (shot) playingShot.current = shot.sceneId;
  useEffect(() => {
    if (workId && activeDraftId && currentShotId && !reading && !dirty && !disabled) {
      safeWriteJsonStorage('film.lastShot', { work: workId, draft: activeDraftId, shot: currentShotId });
    }
  }, [workId, activeDraftId, currentShotId, reading, dirty, disabled]);

  const previewTakes = activeAudition ? {} : takes;
  const choices = shot ? shotChoices(shot, previewTakes) : [];
  const shotIndex = shot ? filmProject.scenes.indexOf(shot) : -1;
  const nextShot = shotIndex >= 0 && !looping
    ? filmProject.scenes[shotIndex + 1] ?? null : null;
  const nextTake = nextShot ? shotChoices(nextShot, previewTakes)[0] : null;
  const take = choices[0] ?? null;
  const { shortfalls, models: takeModels } = useFilmTakeFacts(choices);
  const screenTravel = shot ? finishing.shots?.[shot.sceneId]?.screenTravel ?? null : null;
  const mirrored = shot ? finishing.shots?.[shot.sceneId]?.mirror === true : false;
  const travel = useClipTravelAdvice(filmTakeTravelEntries(choices), { screenTravel, mirrored });
  // The checklist's short-clip item needs every clip's delivery record, not only the open shot's.
  const clipTakes = useMemo(() => filmProject.scenes.flatMap((item) => item.takes.filter((t) => t.video)), [filmProject.scenes]);
  const { shortfalls: clipShortfalls, durations: takeSeconds } = useFilmTakeFacts(clipTakes);
  const localUrl = useFileObjectUrl(take?.file);
  const src = take?.file ? localUrl : take?.src;

  // Map each shot to its still image for Timeline strips, EffectThumb previews and FilmLookPreview.
  const posters = useMemo(() => shotPosters(plan.scenes, shot, take, src, clipStarts), [plan.scenes, shot, take, src, clipStarts]);

  const activeStageLook = useMemo(
    () => (shot ? shotFilmLook(filmProject, shot) : null),
    [filmProject, shot],
  );

  const select = useCallback((next, options) => {
    playback.preview(next.startSec);
    open(next.sceneId, options);
  }, [playback.preview, open]);
  const shotCamera = useMemo(
    () => (currentShotId ? filmShotCamera({ cameras: finishing.cameras, shots: finishing.shots }, currentShotId) : null),
    [finishing.cameras, finishing.shots, currentShotId],
  );
  const reviewShot = useCallback((item, section = 'takes') => {
    setEditingStill(null);
    select(item);
    if (section !== 'effects' && item.creditsCard && onSaveCredits) {
      setEditorSection(null);
      setCreditEditor({ shotId: item.sceneId });
    } else {
      setEditorSection(section);
    }
  }, [select, onSaveCredits]);
  useEffect(() => {
    if (!changeRequest || reading || !ready) return;
    onChangeRequestTaken();
    openPanel('stage');
    if (changeRequest.type === 'play') {
      setAudition(null);
      setStage3d(false);
      setEditorSection(null);
      playback.playRanges(filmChangeRanges(plan.scenes, plan.duration, changeRequest.shotIds));
      return;
    }
    const target = plan.scenes.find((item) => item.sceneId === changeRequest.shotId);
    if (!target) {
      toast.error(`Shot ${changeRequest.shotId} is not in the script.`);
      return;
    }
    setVersionCompare(changeRequest);
    reviewShot(target);
  });
  const shotCompare = versionCompare && versionCompare.shotId === shot?.sceneId ? versionCompare : null;
  const changeTakes = (list) => {
    if (!shot) return;
    playback.preview(shot.startSec);
    setTakes((prev) => ({ ...prev, [shot.sceneId]: list }));
  };
  // A local file is tried on the Stage; a saved take goes into the cut, which is what approving it does.
  const choose = (item) => {
    if (item.file) changeTakes([item, ...choices.filter(other => other !== item)]);
    else reviewTake(item, 'approved');
    setStage3d(false);
  };
  const onTryFiles = (event) => {
    const files = Array.from(event.target.files, (file) => ({ file, name: file.name, video: file.type.startsWith('video/') }));
    if (files.length) changeTakes([...files, ...choices]);
  };
  // The start still of the shot's clips; the take in the cut stays.
  const setStartFrame = (saved) => {
    const next = setFilmStartStill(body, shot.sceneId, saved.filename);
    if (next !== body) onChange(next, 'Use as start frame');
  };
  // Upload a local audition into the gallery, then list it in the shot's TAKE notes under its original name.
  const keepTake = async (item) => {
    if (!item.file || !shot || keeping || disabled) return;
    const { sceneId } = shot;
    const startFence = { expectedBody: bodyRef.current, expectedWorkId: workId, expectedDraftId: activeDraftId };
    setKeeping(true);
    const saved = await (item.video
      ? uploadGalleryVideo(item.file, item.file.name, { silent: true })
      : uploadGalleryImage(item.file, { silent: true })
    ).catch((err) => { if (mounted.current) toast.error(`Could not keep ${item.name}: ${err.message}`); return null; });
    if (!mounted.current) return;
    setKeeping(false);
    if (!saved) return;
    // The gallery owns the bytes now; the script may have moved on while they uploaded.
    const next = saved.filename ? insertFilmTake(bodyRef.current, sceneId, saved.filename, item.name) : bodyRef.current;
    const listed = filmScript(next).scenes.find((scene) => scene.sceneId === sceneId)?.takes.some((t) => t.filename === saved.filename);
    if (!listed) {
      showRecoveryError(
        `${item.name} is saved in the gallery, but shot ${sceneId} changed before it could be attached.`,
        recoveryActionFor(sceneId, startFence),
      );
      return;
    }
    if (next !== bodyRef.current) onChange(next, 'Keep take');
    setTakes((prev) => ({ ...prev, [sceneId]: (prev[sceneId] || []).map((entry) => (
      entry === item ? { name: item.name, video: item.video, src: `/data/${item.video ? 'videos' : 'images'}/${saved.filename}` } : entry
    )) }));
    toast.success('Take added to the script.');
    return saved.filename;
  };
  // Once `lead` is moved into the cut, the Stage follows the script again; only files tried from this computer stay listed.
  const clearTriedTakes = (sceneId, lead) => setTakes((prev) => {
    if (!prev[sceneId]?.length) return prev;
    const files = prev[sceneId].filter((item) => item.file);
    return { ...prev, [sceneId]: files.length ? [lead, ...files] : [] };
  });
  // A trimmed copy of a saved clip (the server writes a new gallery video) is listed as a take of the open shot and made its default.
  const trimTake = async (item, range) => {
    if (!shot || keeping || disabled || !item.filename) return;
    // The trim moves the clip start at once, which Discard could not take back from a script that waits for Save.
    if (dirty && !autosaving) {
      toast.error('Save the script before trimming a clip.');
      return;
    }
    const { sceneId } = shot;
    const startFence = { expectedBody: bodyRef.current, expectedWorkId: workId, expectedDraftId: activeDraftId };
    setKeeping(true);
    const id = item.filename.replace(/\.[^.]+$/, '');
    const saved = await trimVideo(id, range, { silent: true })
      .catch((err) => { if (mounted.current) toast.error(`Could not trim ${item.name}: ${err.message}`); return null; });
    if (!mounted.current) return;
    setKeeping(false);
    const filename = saved?.video?.filename;
    if (!filename) return;
    const live = recoveryLiveRef.current;
    const settings = finishing.shots[sceneId];
    const latest = live.finishing.shots[sceneId];
    const unchanged = live.workId === workId && live.activeDraftId === activeDraftId && bodyRef.current === startFence.expectedBody
      && settings?.clipStartSec === latest?.clipStartSec && settings?.speedFps === latest?.speedFps;
    const added = unchanged ? insertFilmTake(bodyRef.current, sceneId, filename, 'Trimmed') : bodyRef.current;
    const next = added !== bodyRef.current ? moveFilmTakeFirst(added, sceneId, filename) : null;
    const trimmed = next && filmScript(next).scenes.find(scene => scene.sceneId === sceneId)?.takes[0];
    if (trimmed?.filename !== filename) {
      showRecoveryError(
        `The trimmed clip is saved in the gallery, but shot ${sceneId} changed before it could be attached.`,
        recoveryActionFor(sceneId, startFence),
      );
      return;
    }
    // The source in-point is already frame zero of the copy. A suggested end-only travel trim keeps its in-point.
    const started = range.startSec > 0 && settings?.clipStartSec > 0 ? { finishing: live.finishing.patchShotWithScript(sceneId, { clipStartSec: 0 }) } : undefined;
    onChange(next, 'Trim take', { settings: started });
    clearTriedTakes(sceneId, trimmed);
    toast.success('Trimmed clip is now in the cut.');
    return trimmed;
  };
  // A storyboard picture, or a gallery picture or clip, becomes a take of the open shot.
  const addGalleryTake = (filename, label = 'Storyboard') => {
    if (!shot) return;
    const next = insertFilmTake(bodyRef.current, shot.sceneId, filename, label);
    if (next === bodyRef.current) {
      const current = filmScript(bodyRef.current).scenes.find((item) => item.sceneId === shot.sceneId);
      showRecoveryError(
        current?.estimated
          ? `Name shot ${shot.sceneId} before attaching takes to it.`
          : `Shot ${shot.sceneId} already uses ${filename}, or could not be found in the script.`,
        recoveryActionFor(shot.sceneId),
      );
      return;
    }
    onChange(next, 'Add take');
    toast.success('Take added to the script.');
  };
  // The last picture the cut shows of the previous shot (a still, or a clip frame the server extracts) becomes a still take of the open shot.
  const startFromPrevious = async () => {
    if (!shot || handingOff || disabled) return;
    const { sceneId } = shot;
    const startFence = { expectedBody: bodyRef.current, expectedWorkId: workId, expectedDraftId: activeDraftId };
    setHandingOff(true);
    const frame = await createFilmHandoffFrame(workId, sceneId, { silent: true })
      .catch((err) => { if (mounted.current) toast.error(`Could not start ${sceneId} from the previous shot: ${err.message}`); return null; });
    if (!mounted.current) return;
    setHandingOff(false);
    if (!frame) return;
    const added = insertFilmTake(bodyRef.current, sceneId, frame.filename, 'From previous shot');
    const current = filmScript(added).scenes.find((scene) => scene.sceneId === sceneId);
    if (!current?.takes.some((t) => t.filename === frame.filename)) {
      showRecoveryError(
        `The frame is saved in the gallery, but shot ${sceneId} changed before it could be attached.`,
        recoveryActionFor(sceneId, startFence),
      );
      return;
    }
    // A shot with no clip yet shows this still, so make it the one its clip starts from; a shot with a clip keeps showing that clip.
    const next = hasUsableFilmClip(current) ? added : moveFilmTakeFirst(added, sceneId, frame.filename);
    if (next !== bodyRef.current) onChange(next, 'Start from previous shot');
    if (!hasUsableFilmClip(current)) clearTriedTakes(sceneId, filmScript(next).scenes.find((scene) => scene.sceneId === sceneId).takes[0]);
    toast.success('Frame added to the script.');
  };
  // Approving a take also puts it in the cut. The Stage then follows the script again, so undoing it shows the earlier take.
  const putInCut = (scriptBody, target, saved) => {
    const next = approveFilmTake(scriptBody, target, saved);
    if (next === null || next === body) return;
    clearTriedTakes(target.sceneId, saved);
    onChange(next, 'Approved and in the cut');
  };
  const reviewTake = (saved, review, reasons) => {
    if (review === 'approved') return putInCut(body, shot, saved);
    const next = setFilmTakeReview(body, saved, review, reasons);
    if (next === null || next === body) return;
    onChange(next, review === 'rejected' ? (reasons ? 'Change why a take is rejected' : 'Reject take') : 'Clear take review');
  };
  // Inserting and selecting a new TAKE is one undoable draft edit. Approval needs the new note's span.
  const placeIngredient = ({ filename, name }) => {
    const text = insertFilmTake(body, shot.sceneId, filename, name);
    const target = text === body ? shot : filmScript(text).scenes.find(scene => scene.sceneId === shot.sceneId);
    const saved = target?.takes.find(item => item.filename === filename);
    if (!saved || saved.review === 'rejected') {
      toast.error('Could not use this ingredient. Check the shot’s takes in the inspector.');
      return;
    }
    playback.preview(target.startSec);
    setStage3d(false);
    putInCut(text, target, saved);
  };
  const noteTake = (saved, note) => {
    const next = setFilmTakeNote(body, saved, note ?? '');
    if (next === null) {
      toast.error('The take note changed. Select the take again to add your note.');
      return;
    }
    if (next !== body) onChange(next, 'Take note');
  };
  const rejectTakes = (saved) => {
    const next = rejectFilmTakes(body, saved);
    if (next !== body) onChange(next, 'Reject unused takes');
  };
  // Notes are script lines, so adding or finishing one is a normal script edit.
  const addNote = (text) => {
    if (!shot) return;
    const next = insertFilmNote(bodyRef.current, shot.sceneId, text);
    if (next === bodyRef.current) {
      toast.error(`Could not add a note to shot ${shot.sceneId}. Add it in Script.`);
      return;
    }
    onChange(next, 'Add note');
  };
  const doneNote = (note) => {
    const next = removeFilmNote(bodyRef.current, note);
    if (next === null) {
      toast.error('The note changed. Select the shot again to finish it.');
      return;
    }
    onChange(next, 'Finish note');
  };
  const removeTake = (saved) => {
    const next = removeFilmTake(body, saved);
    if (next === null) {
      toast.error('The take note changed. Select the take again to remove it.');
      return;
    }
    onChange(next, 'Remove take');
    setTakes(prev => ({
      ...prev, [shot.sceneId]: (prev[shot.sceneId] ?? []).filter(item => item.src !== saved.src),
    }));
  };
  const deleteTake = useFilmTakeDelete({ body, onDropDeleted, setTakes, posterFile, onSetPoster });
  const lines = useMemo(() => (ready ? cueSheet(plan) : ''), [ready, plan]);
  // Takes Plan coverage can sample or transcribe on request: each shot's clip takes, with where their source 0 sits on the timeline.
  const coverageMedia = useMemo(() => (ready ? plan.scenes.filter((shot) => !filmShotRetimed(finishing.shots?.[shot.sceneId])).flatMap((shot) => shot.takes.filter((t) => t.video && t.review !== 'rejected').map((t) => ({
    id: `${shot.sceneId}:${t.filename}`, label: `${shot.sceneId} · ${t.label || t.name}`, filename: t.filename,
    syncSec: shot.startSec - (clipStarts[shot.sceneId] ?? 0), startSec: shot.startSec, endSec: shot.endSec,
  }))) : []), [ready, plan, clipStarts, finishing.shots]);
  const speakers = useMemo(() => (ready ? filmSpeakers(plan.scenes) : []), [ready, plan]);
  const voiceSource = useMemo(() => (ready ? filmVoiceSource(plan.scenes, soundtrack.voices) : null), [ready, plan, soundtrack.voices]);
  const dialogue = soundtrack.tracks.find((track) => track.role === 'dialogue');
  const voiceStatus = filmVoiceLinesStatus(dialogue, voiceSource);
  const subtitles = useMemo(() => ({
    text: dialogue?.lines?.length ? filmSrt(dialogue.lines.map((line) => ({ ...line, startSec: line.startSec + dialogue.offsetSec }))) : '',
    blocked: !dialogue?.lines?.length ? 'Render voice lines to make subtitles.'
      : voiceStatus === 'stale' ? 'Voice lines are out of date. Render them again.' : '',
  }), [dialogue, voiceStatus]);
  // Rewrites the shot's length in the script buffer through the same path as other script rewrites, so an open shot editor follows it.
  const lengthenShot = (sceneId, addSec) => {
    const next = lengthenFilmShot(bodyRef.current, sceneId, addSec);
    if (next === null) {
      const current = filmScript(bodyRef.current).scenes.find((item) => item.sceneId === sceneId);
      showRecoveryError(
        current?.estimated
          ? `Shot ${sceneId} needs a name before you can change its length.`
          : `Could not change shot ${sceneId}'s length. Check it in Script.`,
        recoveryActionFor(sceneId),
      );
      return;
    }
    onReplaceBody(next, 'Lengthen shot', { save: true });
    soundtrack.clearOverrun(sceneId);
  };

  // `from` and `to` are the script around an edit that only moves cuts. The pictures, text, glitches and cues of the shots
  // beside them stay where they are in film time. Returns the `settings` of the script edit (undo/useFilmBodyEdits.js).
  // `clipStarts` are the clip starts the edit sets next, by shot, so nothing is lost where those clips cannot keep their place.
  function rollCuts(from, to, clipStarts = {}) {
    if (!finishing.available) return undefined;
    const { scenes } = filmScript(to);
    const side = (shotId) => {
      const scene = scenes.find((item) => item.sceneId === shotId);
      const take = filmDefaultTake(scene);
      return { shotId, lengthSec: scene.endSec - scene.startSec, video: Boolean(take?.video), takeSec: takeSeconds?.get(take?.filename) };
    };
    const cuts = movedCuts(filmScript(from).scenes, scenes).map(({ shotId, delta, previousId }) => ({ ...side(shotId), delta, previous: side(previousId) }));
    // The end of the film has no shot after it.
    if (!cuts.length) return undefined;
    const shots = finishing.rollCuts(cuts);
    const sound = soundtrack.rollCuts?.(cuts, scenes);
    // Moving the cut back does not restore these, so say what happened.
    const lost = new Set([...shots.lost, ...(sound?.lost ?? [])].filter(({ shotId, kind }) => kind !== 'clip' || !Object.hasOwn(clipStarts, shotId))
      .map(({ shotId, kind }) => ROLL_LOSSES[kind](shotId)));
    if (lost.size) toast.warning(`${[...lost].join(' ')} Undo brings it back.`);
    return { finishing: shots.changes, soundtrack: sound?.changes, cuts };
  }
  // A moved cut is a script edit that saves itself; a provisional shot or an out-of-range length cannot be edited this way.
  const moveCut = (sceneId, edge, t) => {
    const next = moveFilmShotCut(bodyRef.current, sceneId, edge, t);
    if (next === null) {
      const scenes = filmScript(bodyRef.current).scenes;
      const index = scenes.findIndex((item) => item.sceneId === sceneId);
      const before = edge === 'start' ? scenes[index - 1] : scenes[index];
      const after = edge === 'start' ? scenes[index] : scenes[index + 1];
      const provisional = [before, after].find((item) => item?.estimated);
      showRecoveryError(
        provisional
          ? (before && after ? 'Name both shots on this cut before moving it.' : `Name shot ${provisional.sceneId} before resizing it.`)
          : 'That cut could not be moved. Both shots must stay between 0.1 and 3600 seconds.',
        recoveryActionFor(provisional?.sceneId ?? sceneId),
      );
      return;
    }
    onReplaceBody(next, 'Move cut', { save: true, settings: rollCuts(bodyRef.current, next) });
  };
  const splitShot = (sceneId, atSec) => {
    const before = filmScript(bodyRef.current).scenes.find((item) => item.sceneId === sceneId);
    const split = splitFilmShot(bodyRef.current, sceneId, atSec, { reserved: reservedShotIds() });
    if (split === null) {
      showRecoveryError(
        before?.estimated
          ? `Name shot ${sceneId} before splitting it.`
          : `Could not split shot ${sceneId}. Each half must be at least 0.1 seconds.`,
        recoveryActionFor(sceneId),
      );
      return;
    }
    const settings = carrySplits([{ fromId: sceneId, toId: split.newId, firstSec: split.firstSec, lengthSec: before.endSec - before.startSec, video: Boolean(split.take?.video) }]);
    onReplaceBody(split.body, 'Split shot', { save: true, settings });
  };
  // The picture is carried by the script; what belonged to the whole shot or its end moves with the split. Finishing and sound
  // save now and blocking once the script is saved. Returns the `settings` of the script edit (undo/useFilmBodyEdits.js), which
  // start from those of the cuts the same edit `rolled` before.
  function carrySplits(splits, rolled = {}) {
    const settings = { finishing: {}, soundtrack: {}, ...rolled };
    for (const { fromId, toId, firstSec, lengthSec, video } of splits) {
      const moved = settings.finishing[fromId]?.after;
      const entry = moved ? { ...finishing.shots?.[fromId], ...moved } : finishing.shots?.[fromId];
      if (finishing.available) settings.finishing = joinChanges(settings.finishing, finishing.splitShot(fromId, toId, firstSec, { video, lengthSec }));
      const source = plan.scenes.find((item) => item.sceneId === fromId);
      if (source) settings.soundtrack = joinChanges(settings.soundtrack, soundtrack.splitShot?.({ ...source, startSec: 0, endSec: lengthSec }, entry, { toId, firstSec }));
    }
    // A shot that an earlier split just made has no blocking yet, so its own split is held as well.
    if (previz.available && Object.keys(previz.previz.shots).length) settings.blocking = { splits: splits.map(({ fromId, toId, firstSec, lengthSec }) => ({ fromId, toId, ratio: firstSec / lengthSec })) };
    return settings;
  }
  // Plan coverage (#25122) is bound to this exact script text: any edit since makes a plan stale.
  const coverageRevision = (text) => `film:${activeDraftId || 'draft'}:${text.length}:${hashString(text)}`;
  const coverageInput = (text, { window, marks, preferences, locks, transcript }) => filmCoverageInput(text === body ? plan : filmScript(text), window, {
    revision: coverageRevision(text),
    dialogue: { current: voiceStatus === 'current', lines: dialogue?.lines, offsetSec: dialogue?.offsetSec },
    clipStarts, finishing, transcript, marks, preferences, locks,
  });
  // A checked plan becomes one undoable script edit (Split, the cut handles, Use in cut) plus the clip starts and
  // finishing a split carries; nothing renders. `run` refuses if the script changed after the edits were listed.
  const prepareCoverageApply = (coveragePlan) => {
    const text = bodyRef.current;
    const applied = filmCoverageApply(text, coveragePlan, coverageInput(text, { window: coveragePlan.window }), { clipStarts, reserved: reservedShotIds() });
    return {
      edits: applied.edits,
      skipped: applied.skipped,
      run: () => {
        if (bodyRef.current !== text || coverageRevision(text) !== coveragePlan.revision) throw new Error('The script changed. Plan coverage again before applying.');
        // Settings can have changed while the director read the list, so they are edited as they are now.
        const live = recoveryLiveRef.current;
        const settings = live.carrySplits(applied.splits, live.rollCuts(text, applied.rolledBody, applied.clipStarts));
        // The plan maps its takes at 1x forward, so a shot it gives a start or a new take drops its old retime.
        if (live.finishing.available) {
          for (const [sceneId, clipStartSec] of Object.entries(applied.clipStarts)) {
            settings.finishing = joinChanges(settings.finishing, live.finishing.patchShotWithScript(sceneId, { clipStartSec, speedFps: null, reverse: false }));
          }
        }
        live.onReplaceBody(applied.body, 'Apply coverage plan', { save: true, settings });
      },
    };
  };
  // Reordering moves a whole explicit shot block, across scenes with its own heading; the open shot keeps its ID, so it stays selected.
  const reorderShot = (fromIndex, toIndex) => {
    const moved = planFilmShotMove(bodyRef.current, fromIndex, toIndex);
    const { scenes } = filmScript(bodyRef.current);
    const sceneId = scenes[fromIndex]?.sceneId;
    if (moved === null) {
      const provisional = scenes.slice(Math.max(0, Math.min(fromIndex, toIndex)), Math.max(fromIndex, toIndex) + 1).find((item) => item.estimated);
      showRecoveryError(
        filmShotMoveBlock(scenes, fromIndex, toIndex) ?? `Could not move shot ${sceneId}. Check it in Script.`,
        recoveryActionFor(provisional?.sceneId ?? sceneId),
      );
      return;
    }
    onReplaceBody(moved.body, 'Reorder shot');
    if (moved.repeated) {
      toast.success(`Shot ${sceneId} moved. ${moved.repeated === 'above' ? 'Its scene heading was repeated above it.' : 'The scene heading was repeated below it.'}`);
    }
  };
  // A new explicit 5s shot follows the open one, then opens in Script for editing.
  const addShot = useCallback((afterSceneId) => {
    const added = insertFilmShotAfter(bodyRef.current, afterSceneId, { id: `shot-${plan.scenes.length + 1}`, reserved: recoveryLiveRef.current.reservedShotIds() });
    if (added === null) {
      toast.error(`Could not add a shot after ${afterSceneId}. Check that the Script has one shot with that ID.`);
      return;
    }
    onReplaceBody(added.body, 'Add shot');
    editShot(added.sceneId);
  }, [plan.scenes.length, onReplaceBody, editShot]);
  // Merging removes the other shot's SHOT note: its script text joins this shot and its takes become this shot's
  // alternate takes, so the default take and every later shot's time hold. Its effects join too, and it saves as a split does.
  const mergeShot = useCallback((sceneId, side) => {
    const merged = mergeFilmShot(bodyRef.current, sceneId, side);
    if (merged === null) {
      const scenes = filmScript(bodyRef.current).scenes;
      const index = scenes.findIndex((item) => item.sceneId === sceneId);
      const kept = scenes[index];
      const other = scenes[side === 'next' ? index + 1 : index - 1];
      const provisional = [kept, other].find((item) => item?.estimated);
      recoveryLiveRef.current.showRecoveryError(
        provisional
          ? 'Both shots need names before you can merge them.'
          : `Could not merge shot ${sceneId}. Check it in Script.`,
        recoveryLiveRef.current.recoveryActionFor(provisional?.sceneId ?? sceneId),
      );
      return;
    }
    const scenes = filmScript(bodyRef.current).scenes;
    const index = scenes.findIndex((item) => item.sceneId === sceneId);
    const [firstShot, secondShot] = scenes.slice(side === 'next' ? index : index - 1);
    const [firstSec, secondSec] = [firstShot, secondShot].map((item) => item.endSec - item.startSec);
    const { finishing: liveFinishing, soundtrack: liveSoundtrack, previz: livePreviz } = recoveryLiveRef.current;
    const { removedId } = merged;
    const mergedShot = filmScript(merged.body).scenes.find((item) => item.sceneId === sceneId);
    // With no usable take of its own the kept shot plays the other one's.
    const removedClip = !filmDefaultTake(scenes[index]) && Boolean(filmDefaultTake(firstShot.sceneId === removedId ? firstShot : secondShot));
    const result = liveFinishing.available ? liveFinishing.mergeShot({
      keptId: sceneId, removedId, side, firstSec, secondSec, removedClip, video: Boolean(filmDefaultTake(mergedShot)?.video),
    }) : null;
    const before = (shot) => ({ shot, entry: liveFinishing.shots?.[shot.sceneId] });
    const entries = result?.changes[sceneId];
    const mergedEntry = { ...liveFinishing.shots?.[sceneId], ...entries?.after };
    const sound = liveSoundtrack.mergeShot?.({
      first: before(firstShot), second: before(secondShot), merged: { shot: mergedShot, entry: mergedEntry },
      keptId: sceneId, removedId, ownerId: removedClip ? removedId : sceneId,
    });
    const blocking = livePreviz.available && Object.keys(livePreviz.previz.shots).length
      ? { merge: { keptId: sceneId, removedId, side, fraction: firstSec / (firstSec + secondSec) } } : undefined;
    const settings = result || sound || blocking ? { finishing: result?.changes, soundtrack: sound?.changes, blocking } : undefined;
    onReplaceBody(merged.body, side === 'next' ? 'Merge with next shot' : 'Merge with previous shot', { save: true, settings });
    // A forward clip lacks footage before its start, so it plays early; a reversed one then plays late.
    const held = result?.heldSec ? ` Its clip has no more footage, so it now plays ${result.heldSec} s ${result.reversed ? 'later' : 'earlier'}.` : '';
    const dropped = result?.droppedGlitches ? ` Glitches left out: ${result.droppedGlitches}, because a shot holds ${MUSIC_VIDEO_SHOT_GLITCH_LIMIT}.` : '';
    const silenced = sound?.silenced ? ' One shot\'s followed sound could not be joined and is silent in the merged shot. Undo brings it back.' : '';
    toast.success(`Shot ${merged.removedId} merged into ${sceneId}.${held}${dropped}${silenced}`);
  }, [onReplaceBody]);
  // Removing deletes the shot's note, takes and text (the files stay in the gallery); later shots move up. Undoable.
  const removeShot = useCallback((sceneId) => {
    const at = plan.scenes.findIndex((item) => item.sceneId === sceneId);
    const next = removeFilmShot(bodyRef.current, sceneId);
    if (next === null) {
      const target = filmScript(bodyRef.current).scenes.find((item) => item.sceneId === sceneId);
      recoveryLiveRef.current.showRecoveryError(
        target?.estimated
          ? `Name shot ${sceneId} first before removing it here, or edit it in Script.`
          : `Could not remove shot ${sceneId}. The film must keep at least one shot.`,
        recoveryLiveRef.current.recoveryActionFor(sceneId),
      );
      return;
    }
    onReplaceBody(next, 'Remove shot');
    const remaining = filmScript(next).scenes;
    const neighbour = remaining[Math.min(at, remaining.length - 1)];
    if (neighbour) select(neighbour);
  }, [plan.scenes, onReplaceBody, select]);
  const openPanel = useCallback((id) => {
    if (isFilmInspectorSection(id)) {
      setInspectorSection(id);
      onDockLayoutChange((prev) => focusDockPanel(prev, 'inspector'));
      return;
    }
    onDockLayoutChange((prev) => focusDockPanel(prev, id));
  }, [onDockLayoutChange]);
  // The page's way also moves a phone, which shows one panel at a time.
  const showPanel = useCallback((id, takeFocus) => {
    if (isFilmInspectorSection(id)) setInspectorSection(id);
    if (onFocusPanel) onFocusPanel(id, takeFocus);
    else openPanel(id);
  }, [onFocusPanel, openPanel]);
  const openEffects = useCallback(() => showPanel('effects'), [showPanel]);
  const openTextAction = useCallback(() => showPanel('text'), [showPanel]);
  const openText = finishing.available ? openTextAction : null;
  const applySettingsFrom = finishing.available && filmProject.scenes.length > 1 ? setSettingsSourceId : null;
  const settingsSource = applySettingsFrom && filmProject.scenes.find((item) => item.sceneId === settingsSourceId);
  const openCreditsEditor = useCallback(() => setCreditEditor({}), []);
  const openShotEffects = useCallback((item) => reviewShot(item, 'effects'), [reviewShot]);
  const onKeepStart = useCallback((targetShotId, keptStart) => finishing.patchShot(targetShotId, { keptStart }), [finishing.patchShot]);
  const cameraCueRow = useMemo(() => (cameraMarkers.length ? [{
    label: 'Camera',
    cues: cameraMarkers.map((marker) => ({ ...marker, onSelect: () => select(plan.scenes.find((item) => item.sceneId === marker.sceneId)) })),
  }] : NO_SCENES), [cameraMarkers, plan.scenes, select]);
  const textCueRow = useMemo(() => (textCues.length ? [{
    label: 'Text',
    cues: textCues.map(({ scene, ...cue }) => ({ ...cue, onSelect: () => { select(scene); openText?.(); } })),
  }] : NO_SCENES), [textCues, select, openText]);

  const scriptPane = findPaneForPanel(dockLayout, 'script');
  const stagePane = findPaneForPanel(dockLayout, 'stage');
  const scriptVisible = reading || scriptPane?.activeTab === 'script';
  const stageVisible = !reading && stagePane?.activeTab === 'stage';
  const inspectorVisible = isPanelVisibleInTree(dockLayout, 'inspector');
  const effectsVisible = inspectorVisible && inspectorSection === 'effects';
  const lookVisible = inspectorVisible && inspectorSection === 'look';
  const textVisible = inspectorVisible && inspectorSection === 'text';
  const blockingVisible = inspectorVisible && inspectorSection === 'blocking';
  const activeTakeFallback = take && !take.video && src ? src : (shot ? posters.get(shot.sceneId) || null : null);
  const playheadFrameSrc = useFilmPlayheadFrame({
    container: stageMediaRef,
    videoRef: !stage3d && take?.video ? playback.video : null,
    fallbackSrc: activeTakeFallback,
    time: playback.position.t,
    playing: playback.position.playing,
    songClock: playback.read,
    active: ready && !staleShot && (lookVisible || effectsVisible || textVisible),
    captureWhilePlaying: lookVisible,
    revision: `${shot?.sceneId || ''}:${src || ''}:${stage3d ? '3d' : '2d'}:${orbit ? 'orbit' : 'cam'}`,
  });

  // 3D blocking: the linked Catalog cast is read only once the 3D view or the Blocking panel opens.
  // The work's cast is read the first time a shot's prompt panel is opened, not on every visit.
  const [promptOpened, setPromptOpened] = useState(false);
  const [castRevision, setCastRevision] = useState(0);
  const bumpCastRevision = useCallback(() => setCastRevision((n) => n + 1), []);
  // The shot editor reads it too, so its repair pin can compare the request the shot's next render would send.
  const promptCast = useFilmPromptCast(workId, ready && (promptOpened || reviewing), castRevision);
  const repairOwner = useMemo(() => {
    if (!shot || !reviewing) return null;
    // The same composer as the shot's prompt panel and both batches. Until the cast is read the
    // character chips and their sheets are unknown, so those fields stay unknown rather than empty.
    const castReady = promptCast.status === 'ready';
    const composed = composeShotPrompt({
      title, shot, text: finishing.shots?.[shot.sceneId]?.prompt ?? scriptShotPrompt(shot), worldStyle,
      characters: promptCast.characters, places: promptCast.places, screenTravel, mirrored, camera: shotCamera,
      picked: finishing.shots?.[shot.sceneId]?.frameReferences ?? null,
    });
    const camera = composed.additions.filter((addition) => addition.label?.startsWith('Camera')).map((addition) => addition.text).join(' ');
    return {
      workId, version: activeDraftId,
      proposed: {
        prompt: castReady ? composed.prompt : null,
        promptAdditions: castReady ? composed.additions.map((addition) => addition.label) : null,
        references: castReady ? composed.referenceFiles.map((id) => ({ id, role: 'character' })) : null,
        camera: camera || null,
      },
    };
  }, [shot, reviewing, promptCast, title, finishing.shots, worldStyle, screenTravel, mirrored, shotCamera, workId, activeDraftId]);
  const catalog = useFilmPrevizCatalog(workId, ready && (stage3d || blockingVisible), castRevision);
  const previzScenes = ready ? plan.scenes : NO_SCENES;
  const previzModel = useMemo(() => filmPrevizProject(previz.previz, previzScenes, catalog), [previz.previz, previzScenes, catalog]);
  const previzProblems = useMemo(() => filmPrevizProblems(previz.previz, previzScenes, catalog), [previz.previz, previzScenes, catalog]);
  const stableIds = useMemo(() => stableFilmShotIds(previzScenes), [previzScenes]);
  const shotLength = useFilmShotLength({ bodyRef, plan, shot, stableIds, disabled,
    saving: Boolean(saving || autosaving || activeDraftTextPending), draftKey: `${workId ?? ''}:${activeDraftId ?? ''}`,
    preview: playback.preview,
    onReplaceBody: (next, label, options) => onReplaceBody(next, label, { ...options, announce: !reviewing }),
    onRollCut: rollCuts,
    onPromoteShot: canPromote ? promoteShot : null, onOpenScript: openShotInScript });
  const startFromPreviousBlock = useMemo(() => {
    const at = filmProject.scenes.findIndex((scene) => scene.sceneId === shot?.sceneId);
    if (at < 1) return 'This is the first shot: there is no previous shot to start from.';
    // Same refusals as the server's createFilmHandoffFrame.
    const previous = filmProject.scenes[at - 1];
    if (previous.creditsCard) return `Shot ${previous.sceneId} is a credits card, so it has no frame to start from.`;
    if (!filmDefaultTake(previous)) return `Shot ${previous.sceneId} has no usable take yet. Render or attach one first.`;
    return dirty ? 'Save the script first: the frame comes from the saved previous shot.' : null;
  }, [filmProject.scenes, shot?.sceneId, dirty]);
  const blockedShots = useMemo(() => new Set([...stableIds].filter((id) => Object.hasOwn(previz.previz.shots, id))), [previz.previz, stableIds]);
  const setNotes = useMemo(() => Object.fromEntries([...blockedShots].map((id) => [id, filmPrevizSet(previz.previz.shots[id], catalog)])), [previz.previz, blockedShots, catalog]);
  const shotFraction = shot ? Math.min(1, Math.max(0, (playback.position.t - shot.startSec) / (shot.endSec - shot.startSec))) : 0;
  const frameCamera = blockingVisible ? filmPrevizFrameAt(previzModel, playback.position.t, plan.duration)?.camera ?? null : null;
  const buildShot = shot && stableIds.has(shot.sceneId) && previz.available && !dirty && !blockedShots.has(shot.sceneId)
    ? () => previz.commit((current) => ({ ...current, shots: { ...current.shots, [shot.sceneId]: defaultFilmPrevizShot(shot, current.cast) } }))
    : null;
  const previz3d = { on: stage3d, setOn: setStage3d, orbit, setOrbit, model: previzModel, setNotes, onBuildShot: buildShot, frameAspect: finishing.frame?.aspect };

  // Choosing the Stage leaves the script route: recording, the arrow keys and the header all follow the route.
  // Script and Stage can sit side by side, so splitting them apart is not a choice of the Stage.
  function changeDockLayout(updater, mobilePanel, stageShotId = currentShotId) {
    let leftScript = false;
    if (reading && ready) {
      const before = findPaneForPanel(dockLayout, 'stage');
      const after = findPaneForPanel(typeof updater === 'function' ? updater(dockLayout) : updater, 'stage');
      const shared = before?.tabs.includes('script');
      const sharing = after?.tabs.includes('script');
      const chosen = after?.activeTab === 'stage' && !(shared && !sharing)
        && (before?.activeTab !== 'stage' || (sharing && !shared));
      leftScript = mobilePanel === 'stage' || chosen;
      if (leftScript) onView(stageShotId, false);
    }
    onDockLayoutChange(updater);
    return leftScript;
  }

  // Ensure a blank or broken draft opens directly on the Script panel.
  useEffect(() => {
    if (!ready && scriptPane && !['script', 'ingredients'].includes(scriptPane.activeTab)) {
      onDockLayoutChange((prev) => activateInTree(prev, scriptPane.id, 'script'));
    }
  }, [ready, scriptPane, onDockLayoutChange]);

  // Apply an Ingredients link after route selection, even on the first lazy mount of the workspace.
  const onFocusPanelRef = useRef(onFocusPanel);
  onFocusPanelRef.current = onFocusPanel;
  useEffect(() => {
    if (showIngredients) onFocusPanelRef.current?.('ingredients');
  }, [showIngredients]);

  const promptContext = shot && {
    title, worldStyle, negativePrompt: imageStyle?.negativePrompt, cast: promptCast,
    savedPrompt: finishing.shots[shot.sceneId]?.prompt,
    screenTravel,
    mirrored,
    camera: shotCamera,
    onOpen: () => setPromptOpened(true),
    onSavePrompt: (value) => finishing.patchShot(shot.sceneId, { prompt: value }),
    savedMotion: finishing.shots[shot.sceneId] ?? null,
    savedReferences: finishing.shots[shot.sceneId]?.frameReferences ?? null,
    onSaveMotion: finishing.available ? (patch) => finishing.patchShot(shot.sceneId, patch) : null,
  };
  const editTake = (item) => {
    if (item.video) return setRefining({ shotId: shot.sceneId, source: item.filename, note: item.note });
    // Stop on this shot first: during playback the editor would follow the next one.
    select(shot);
    setVersionCompare(null);
    setEditingStill(item.filename);
    setEditorSection('takes');
  };
  const inlineRender = shot && {
    revision: stillsRevision,
    stable: stableIds.has(shot.sceneId),
    blocked: renderBlock('rendering takes') ?? (finishing.busy
      ? (finishing.error ? 'Retry the shot settings save before rendering.' : 'Saving shot settings…')
      : null),
    stillJobs,
    clipJobs,
    entry: finishing.shots[shot.sceneId] ?? null,
    onPatch: finishing.available && !disabled ? (patch) => finishing.patchShot(shot.sceneId, patch) : null,
    cast: promptCast, moodBoardId,
    onOpen: () => setPromptOpened(true),
    onSaved: onDraftSaved,
    onPromoteShot: canPromote && shot.estimated ? promoteShot : null,
    onOpenScript: openShotInScript,
  };

  const coverageRanges = useMemo(() => [
    ...(shot ? [{ label: 'Selected shot', startSec: shot.startSec, endSec: shot.endSec }] : []),
    { label: 'Whole film', startSec: 0, endSec: plan.duration },
  ], [shot, plan.duration]);
  const shotsChecklist = useMemo(
    () => ({ voiceStatus, cuts, shortfalls: clipShortfalls, revision: stillsRevision, onOpenPanel: showPanel }),
    [voiceStatus, cuts, clipShortfalls, stillsRevision, showPanel],
  );
  const startCheckFinishing = useMemo(
    () => ({ shots: finishing.shots, frame: finishing.frame }),
    [finishing.shots, finishing.frame],
  );
  const startCheckBlocked = renderBlock('checking start stills') ?? (finishing.busy ? 'Saving the shot settings…' : null);
  const shotsStartCheck = useMemo(() => (workId && onDraftSaved ? {
    workId, revision: stillsRevision, stableIds, onSaved: onDraftSaved,
    finishing: startCheckFinishing,
    blocked: startCheckBlocked,
    onKeep: finishing.available ? onKeepStart : null,
  } : null), [workId, onDraftSaved, stillsRevision, stableIds, startCheckFinishing, startCheckBlocked, finishing.available, onKeepStart]);
  const stillsBlocked = renderBlock('rendering stills');
  const shotsStills = useMemo(() => ({
    workId, revision: stillsRevision, stableIds, onQueued: stillJobs.add, waiting: stillJobs.waiting, failed: stillJobs.failed, loadError: stillJobs.loadError,
    blocked: stillsBlocked,
  }), [workId, stillsRevision, stableIds, stillJobs.add, stillJobs.waiting, stillJobs.failed, stillJobs.loadError, stillsBlocked]);
  const clipsBlocked = renderBlock('queueing clips');
  const shotsClips = useMemo(() => ({
    workId, revision: stillsRevision, stableIds, onQueued: clipJobs.add, rendering: clipJobs.rendering, waiting: clipJobs.waiting, failed: clipJobs.failed, loadError: clipJobs.loadError,
    blocked: clipsBlocked,
  }), [workId, stillsRevision, stableIds, clipJobs.add, clipJobs.rendering, clipJobs.waiting, clipJobs.failed, clipJobs.loadError, clipsBlocked]);
  const shotsAtStart = playback.position.t <= ON_START_SEC;
  const shotsCanRestart = shot ? playback.position.t - shot.startSec > RESTART_SEC : false;

  const inspectorSections = [
    {
      id: 'takes',
      title: 'Takes & Prompt',
      icon: Sparkles,
      badge: choices.length > 0 ? choices.length : null,
      content: ready && !staleShot && shot ? (
        <FilmTakesPromptPanel
          key={`${workId ?? ''}:${shot.sceneId}`}
          workId={workId}
          shot={shot}
          take={take}
          choices={choices}
          shortfalls={shortfalls} takeModels={takeModels}
          travel={travel}
          savedFinishing={finishing.shots[shot.sceneId]}
          frameAspect={finishing.frame?.aspect}
          inlineRender={inlineRender}
          videoRef={stageVisible && !stage3d ? playback.video : null}
          onSave={dirty && !disabled && !saving && !autosaving ? onSave : null}
          clipSec={loadedClip && loadedClip.src === src ? loadedClip.sec : null}
          onOpenEditor={reviewShot}
          onEditTake={disabled || saving || !workId || !stableIds.has(shot.sceneId) ? null : editTake}
          editBlocked={dirty ? 'Save the script before editing a take.' : null}
          onPatchFinishing={finishing.available ? finishing.patchShot : null}
          onPreviewFinishing={finishing.available ? finishing.previewShot : null}
          onSettleFinishing={finishing.settleShot}
          changeTakes={changeTakes}
          onTryFiles={onTryFiles}
          posterFile={posterFile}
          onSetPoster={onSetPoster}
          onUseDefault={disabled ? null : choose}
          onStartFrame={disabled || !stableIds.has(shot.sceneId) ? null : setStartFrame}
          onEndFrame={inlineRender.stable && inlineRender.onPatch ? (endFrame) => inlineRender.onPatch({ endFrame }) : null}
          onKeep={disabled || keeping ? null : keepTake}
          onTrimTake={disabled || keeping || !stableIds.has(shot.sceneId) ? null : trimTake}
          shotLength={shotLength}
          onStoryboardTake={disabled || !stableIds.has(shot.sceneId) ? null : addGalleryTake}
          moodBoardId={moodBoardId}
          startFromPrevious={disabled || !stableIds.has(shot.sceneId) ? null : { blocked: startFromPreviousBlock, busy: handingOff, onStart: startFromPrevious }}
          onGenerate={onGenerate}
          generateBlocked={frameBlock ?? generateBlocked}
          onAddNote={disabled ? null : addNote}
          onDoneNote={disabled ? null : doneNote}
          promptContext={promptContext}
          onReview={disabled ? null : reviewTake}
          onNote={disabled ? null : noteTake}
          onRemove={disabled || saving ? null : removeTake}
          onDelete={disabled || saving ? null : deleteTake}
        />
      ) : (
        <p className="text-xs text-port-text-muted">Select a shot to audition takes or craft a visual prompt.</p>
      ),
    },
    {
      id: 'camera',
      title: 'Camera',
      icon: Camera,
      badge: finishing.cameras?.setups?.length || null,
      content: ready && !staleShot ? (
        <FilmCameraPanel scenes={plan.scenes} shot={shot} finishing={finishing} />
      ) : (
        <p className="text-xs text-port-text-muted">Add timed shots in Script to plan their camera setups.</p>
      ),
    },
    {
      id: 'blocking',
      title: 'Blocking',
      icon: Box,
      badge: blockedShots.size || null,
      content: blockingVisible ? (
        ready && !staleShot ? (
          <FilmPrevizPanel
            scenes={plan.scenes}
            stableIds={stableIds}
            scene={shot}
            previz={previz.previz}
            catalog={catalog}
            problems={previzProblems}
            at={shotFraction}
            frameCamera={frameCamera}
            commit={previz.commit}
            available={previz.available && !dirty}
            busy={previz.busy}
            error={previz.error}
            onRetry={previz.retry}
            loop={loopShot}
            onToggleLoop={() => setLoopShot((on) => !on)}
            // Stop just inside the shot: its end instant belongs to the next shot.
            onSeek={(fraction) => playback.preview(Math.min(shot.startSec + fraction * (shot.endSec - shot.startSec), shot.endSec - 0.001))}
          />
        ) : (
          <p className="text-xs text-port-text-muted">Add timed shots in Script to block them in 3D.</p>
        )
      ) : null,
    },
    {
      id: 'effects',
      title: 'Effects',
      icon: Zap,
      badge: totalEffects || null,
      padless: true,
      content: effectsVisible ? (
        <div className="flex h-full flex-col">
          {ready && staleFinishingIds.length > 0 && finishing.available && (
            <p className="flex flex-wrap items-center gap-1.5 border-b border-port-border p-2 text-xs text-port-text-muted">
              <span>Settings kept for {staleFinishingIds.length} removed {staleFinishingIds.length === 1 ? 'shot' : 'shots'}.</span>
              <button type="button" className="port-studio-btn" onClick={() => finishing.pruneShots(liveShotIds)}>Remove them</button>
            </p>
          )}
          {ready && !staleShot && shot ? (
            <div ref={setEffectsEl} className="min-h-0 flex-1 overflow-y-auto" />
          ) : (
            <p className="p-3 text-xs text-port-text-muted">
              Select a timed shot to add start/end transitions, wipes, fades, or mid-shot effects.
            </p>
          )}
        </div>
      ) : null,
    },
    {
      id: 'text',
      title: 'Text',
      icon: Type,
      badge: Object.keys(finishing.shots ?? {}).filter((id) => liveShotIds.includes(id) && finishing.shots[id].textEffect).length || null,
      content: textVisible ? (ready && !staleShot && shot ? (
        <FilmTextPanel key={`${activeDraftId}:${shot.sceneId}`} workId={workId} draftId={activeDraftId} shot={shot} finishing={finishing}
          picture={playheadFrameSrc ?? posters.get(shot.sceneId)} stable={stableIds.has(shot.sceneId)} dirty={dirty || saving || disabled} />
      ) : <p className="text-xs text-port-text-muted">Select a timed shot to put a title or caption over it.</p>) : null,
    },
    {
      id: 'look',
      title: 'Film Look',
      icon: Aperture,
      badge: lookActive ? 'On' : null,
      content: lookVisible ? (
        <FilmLookStudioPanel
          project={filmProject}
          shot={shot}
          posters={posters}
          playheadFrameSrc={playheadFrameSrc}
          finishing={finishing}
          imageStyle={imageStyle}
          onStyleChange={onStyleChange}
          undoButtons={<FilmUndoButtons lastEdit={lastEdit} nextEdit={nextEdit} disabled={saving || disabled} />}
        />
      ) : null,
    },
    {
      id: 'coverage',
      title: 'Plan coverage',
      icon: Frame,
      content: ready ? (
        <PlanCoveragePanel
          ranges={coverageRanges}
          position={playback.position.t}
          onJump={playback.preview}
          disabled={disabled}
          buildInput={(options) => coverageInput(body, options)}
          prepareApply={disabled ? null : prepareCoverageApply}
          media={coverageMedia}
          transcribe={voiceStatus !== 'current'}
        />
      ) : (
        <p className="text-xs text-port-text-muted">Write timed shots in Script to plan coverage.</p>
      ),
    },
  ];

  const panels = [
    {
      id: 'shots',
      title: 'Shots',
      icon: List,
      badge: ready ? filmProject.scenes.length : null,
      padless: true,
      content: ready && !staleShot && shot ? (
        <FilmShotsPanel
          plan={plan}
          scenes={filmProject.scenes}
          shot={shot}
          atStart={shotsAtStart}
          canRestart={shotsCanRestart}
          keys={!reviewing && !studying && !reading && !monitor.silent}
          select={select}
          lines={lines}
          subtitles={subtitles}
          recording={recording}
          setRecording={setRecording}
          preview={playback.preview}
          read={playback.read}
          blockedShots={blockedShots}
          posters={posters}
          onEdit={editShot}
          onAdd={disabled ? null : addShot}
          onAddCredits={onSaveCredits ? openCreditsEditor : null}
          onMerge={disabled ? null : mergeShot}
          onRemove={disabled ? null : removeShot}
          textEffect={finishing.shots[shot.sceneId]?.textEffect}
          onText={openText}
          onApplySettings={applySettingsFrom}
          onOpenEditor={reviewShot}
          onOpenEffects={finishing.available ? openShotEffects : null}
          onStudy={development.library && studyShots.length ? startStudy : null}
          rendering={stillJobs.rendering}
          checklist={shotsChecklist}
          startCheck={shotsStartCheck}
          stills={shotsStills}
          clips={shotsClips}
        />
      ) : (
        <div className="p-3 text-xs text-port-text-muted">
          <p>{staleShot ? 'Choose a shot from the start of the draft.' : 'No timed shots yet.'}</p>
          {onSaveCredits && !staleShot && <button type="button" className="port-studio-btn mt-2" onClick={() => setCreditEditor({})}>
            Add credits card
          </button>}
        </div>
      ),
    },
    {
      id: 'stage',
      title: 'Stage',
      icon: Clapperboard,
      padless: true,
      content: !ready ? (
        stageVisible ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center">
            <p role="alert" className="text-sm text-port-warning">{plan.issues[0] || 'Open the script to write your first scene.'}</p>
            <button type="button" className="port-studio-btn" onClick={() => script(undefined)}>Open script</button>
          </div>
        ) : null
      ) : staleShot ? (
        <div className="flex h-full items-center justify-center p-4 text-sm">{missing}</div>
      ) : (
        <FilmStagePanel
          shot={shot}
          onOpenEditor={() => reviewShot(shot)}
          take={take}
          src={src}
          scenes={filmProject.scenes}
          duration={plan.duration}
          takeSeconds={takeSeconds}
          position={playback.position}
          read={playback.read}
          preview={playback.preview}
          onSelectShot={select}
          textEffect={finishing.shots[shot.sceneId]?.textEffect}
          frameAspect={finishing.frame?.aspect}
          activeLook={activeStageLook}
          lookEnabled={stageLookOn}
          onToggleLook={() => setStageLookOn((on) => !on)}
          nextShot={nextShot}
          nextTake={nextTake}
          nextStartSec={clipStarts[nextShot?.sceneId] ?? 0}
          videoRef={playback.video}
          stillRef={playback.still}
          clipVolume={monitor.quiet('clips') ? 0 : finishing.shots[shot.sceneId]?.clipVolume ?? 0}
          clipStartSec={finishing.shots[shot.sceneId]?.clipStartSec ?? 0}
          speedFps={finishing.shots[shot.sceneId]?.speedFps ?? 0}
          reversed={finishing.shots[shot.sceneId]?.reverse === true}
          mirrored={mirrored}
          onClipLength={reportClipLength}
          stageMediaRef={stageMediaRef}
          sync={playback.sync}
          error={playback.error}
          setError={playback.setError}
          onTryFiles={onTryFiles}
          previz3d={previz3d}
        />
      ),
    },
    {
      id: 'script',
      title: 'Script',
      icon: FileText,
      content: scriptVisible ? (
        <FilmScriptEditor
          key={`${scriptEditReset}:${editRequest?.sequence ?? 0}`}
          editShotId={reading ? editRequest?.id : null}
          body={body}
          onChange={onEditScript}
          onSave={onSave}
          saving={saving}
          plan={plan}
          shotId={shotId}
          onSelect={script}
          onRehearse={open}
          disabled={disabled}
          dirty={dirty}
        />
      ) : null,
    },
    {
      id: 'timeline',
      title: 'Timeline',
      icon: FilmIcon,
      padless: true,
      content: ready && !staleShot && shot ? (
        <ShotTimeline
          flush
          soundtrack
          project={{ ...filmProject, audioLayers: audio.layers }}
          monitorRows={audio.monitorRows}
          onAddAudioLayer={recordBlocked ? null : soundtrack.addLayer}
          onEditAudioLayers={soundtrack.available && !disabled && !soundtrack.rendering ? audio.edit : null}
          posters={posters}
          playheadPicture={playheadFrameSrc}
          sections={plan.sections}
          sectionLabel="Scenes"
          cueTracks={[...plan.tracks, ...textCueRow, ...cueRow, ...cameraCueRow]}
          fitLabel="Fit the whole film"
          activeSceneId={shot.sceneId}
          songClock={playback.read}
          onSeek={playback.preview}
          onPreview={playback.preview}
          onOpenShot={next => next.sceneId === currentShotId ? reviewShot(next) : select(next)}
          onNavigateShot={select}
          shotName={shotName}
          effectOptions={effectOptions}
          onEditShot={finishing.available ? finishing.patchShot : null}
          onMoveCut={disabled ? null : moveCut}
          onSplitShot={disabled || shot.creditsCard ? null : splitShot}
          shotActions={filmShotActions({ scenes: plan.scenes, shot, onMerge: disabled ? null : mergeShot, onRemove: disabled ? null : removeShot, textEffect: finishing.shots[shot.sceneId]?.textEffect, onText: openText })}
          onReorder={disabled ? null : reorderShot}
          onOpenEffects={openEffects}
          libraryEl={effectsVisible ? effectsEl : null}
        />
      ) : (
        <div className="flex h-full items-center justify-center p-3 text-xs text-port-text-muted">
          Add timed shots in Script to populate the timeline.
        </div>
      ),
    },
    {
      id: 'inspector',
      title: 'Shot Inspector',
      icon: SlidersHorizontal,
      padless: true,
      content: (
        <FilmShotInspector
          sections={inspectorSections}
          activeSection={inspectorSection}
          onChangeSection={setInspectorSection}
        />
      ),
    },
    {
      id: 'ingredients',
      title: 'Ingredients',
      maximizable: true,
      tabIndex: 0, // Keep a keyboard destination while the lazy preview grid and its controls load.
      icon: Library,
      padless: true,
      content: (
        <Suspense fallback={<p role="status" className="p-3 text-xs text-port-text-muted">Opening ingredients…</p>}>
          <FilmIngredientsPanel key={workId} workId={workId} frameAspect={finishing.frame?.aspect} scenes={activeDraftTextPending ? null : plan.scenes}
            currentShot={!activeDraftTextPending && stableIds.has(currentShotId) && !shot.creditsCard ? shot : null}
            onUse={disabled || saving ? null : placeIngredient}
            onShot={ready ? (next, options) => { select(next, options); showPanel('stage'); } : null} />
        </Suspense>
      ),
    },
    {
      id: 'cast',
      title: 'Cast',
      icon: Users,
      content: <FilmCastPane workId={workId} title={title} universeId={universeId} loaded={castLoaded} onLoad={onLoadCast} onChange={bumpCastRevision} />,
    },
    {
      id: 'soundtrack',
      title: 'Soundtrack',
      icon: Music,
      badge: soundtrack.tracks.length || null,
      content: <FilmSoundtrackPanel soundtrack={soundtrack} follow={follow} missing={missingTracks} shots={plan.scenes} shotId={shotId} generationShotId={currentShotId ?? shotId} speakers={speakers} scriptDirty={dirty} cueScriptDirty={dirty || saving || disabled} workId={workId} title={title} draft={drafts.find(item => item.id === activeDraftId)} finishing={finishing} auditioning={!!activeAudition?.candidateId} auditioningFile={activeAudition?.file ?? null} brokenFiles={playback.trackErrors} onAuditionTake={auditionTake} auditionError={!!playback.trackErrors[candidate?.filename]} onAudition={startAudition} onStopAudition={stopAudition} voiceStale={voiceStatus === 'stale'} onLengthenShot={lengthenShot} />,
    },
    {
      id: 'guide',
      title: 'Guide',
      icon: BookOpen,
      content: <FilmGuidePanel />,
    },
    {
      id: 'development',
      title: 'Development',
      icon: FolderOpen,
      badge: development.count || null,
      padless: true,
      content: (
        <FilmDevelopmentPanel
          workId={workId}
          onStudy={studyShots.length ? startStudy : null}
          title={title}
          development={development}
          plan={plan}
          shotId={shot?.sceneId ?? shotId ?? null}
          drafts={drafts}
          activeDraftId={activeDraftId}
        />
      ),
    },
  ];

  // The audio elements live outside the dock so hiding a panel never stops them.
  return (
    <>
      <VideoEditorWorkspace
        key={activeDraftId}
        monitor={monitor}
        recording={{ read: playback.read, seek: playback.preview, duration: plan.duration, blocked: recordBlocked, targetBlocked: retakeBlocked, keepOriginal: true, mix: recordingMix,
          prepare: () => openPanel('stage'), add: soundtrack.addLayer }}
        layout={dockLayout}
        panelRequest={panelRequest}
        // A phone opens on the picture; a script link, or a draft with no timed shots, opens on the script.
        initialMobilePanel={reading || !ready ? 'script' : 'stage'}
        onLayoutChange={changeDockLayout}
        panels={panels}
        ariaLabel="Film editor workspace"
        className="flex-1 min-h-0"
      />
      {creditEditor && <Suspense fallback={<p role="status">Opening credits editor…</p>}>
        <FilmCreditsEditor
          shot={plan.scenes.find(item => item.sceneId === creditEditor.shotId)}
          title={title}
          frame={finishing.frame}
          project={filmProject}
          blocked={renderBlock('saving credits')}
          onClose={() => setCreditEditor(null)}
          onSave={async (input) => {
            const savedId = await onSaveCredits({ ...input, shotId: creditEditor.shotId });
            if (mounted.current) onView(savedId, false);
          }}
        />
      </Suspense>}
      {studying && studyShots.length > 0 && <Suspense fallback={<p role="status">Opening Scene Study…</p>}>
        <FilmSceneStudy key={activeDraftId} shots={studyShots} shotId={shot?.sceneId ?? shotId} draftId={activeDraftId}
          worldStyle={worldStyle} moodBoardId={moodBoardId} development={development}
          onClose={() => setStudying(false)} blocked={dirty || saving || disabled} />
      </Suspense>}
      {reviewing && shot && !reading && (
        <FilmShotEditor beatTrack={beatTrack} key={`${shot.sceneId}:${shotCompare?.before.filename ?? ''}`} versionCompare={shotCompare} editStill={editingStill} workId={workId} frameAspect={finishing.frame?.aspect} shot={shot} scenes={filmProject.scenes} choices={choices} shortfalls={shortfalls} takeModels={takeModels} travel={travel}
          projectFit={finishing.frame?.fit} frameHeight={finishing.frame?.height}
          cutAudio={audioUrl || placedTracks.length ? playback.cutAudio : null} clipMuted={monitor.quiet('clips')}
          effectsOpen={editorSection === 'effects'} onToggleEffects={() => setEditorSection(editorSection === 'effects' ? 'takes' : 'effects')}
          finishingSaving={finishing.inFlight} finishingError={finishing.error} onRetryFinishing={finishing.retry}
          onClose={() => { setEditorSection(null); setVersionCompare(null); setEditingStill(null); }} onSelect={(item) => { setEditingStill(null); select(item); }} onChoose={choose} onTryFiles={onTryFiles}
          onKeep={disabled || keeping ? null : keepTake}
          onReview={disabled ? null : reviewTake}
          onNote={disabled ? null : noteTake}
          onRejectUnused={disabled ? null : rejectTakes}
          onStartFrame={disabled || !stableIds.has(shot.sceneId) ? null : setStartFrame}
          onEndFrame={inlineRender.stable && inlineRender.onPatch ? (endFrame) => inlineRender.onPatch({ endFrame }) : null}
          onRemove={disabled || saving ? null : removeTake}
          onDelete={disabled || saving ? null : deleteTake}
          onRefine={disabled ? null : editTake}
          onEditScript={() => { setEditorSection(null); editShot(shot.sceneId); }}
          onOpenText={openText && (() => { setEditorSection(null); openText(); })}
          onSave={onSave} dirty={dirty} autosaving={autosaving} lastEdit={lastEdit} nextEdit={nextEdit} busy={saving || disabled || keeping}
          continuity={workId && activeDraftId ? { workId, draftId: activeDraftId, stable: stableIds.has(shot.sceneId) } : null}
          repairOwner={repairOwner} finishingShots={finishing.shots}
          onPatchFinishing={finishing.available ? finishing.patchShot : null}
          onPreviewFinishing={finishing.available ? finishing.previewShot : null}
          onSettleFinishing={finishing.settleShot}
          onApplySettings={applySettingsFrom}
          onTrimTake={disabled || !stableIds.has(shot.sceneId) ? null : trimTake}
          shotLength={shotLength}
          onStoryboardTake={disabled || !stableIds.has(shot.sceneId) ? null : addGalleryTake}
          moodBoardId={moodBoardId}
          startFromPrevious={disabled || !stableIds.has(shot.sceneId) ? null : { blocked: startFromPreviousBlock, busy: handingOff, onStart: startFromPrevious }}
          posterFile={posterFile}
          onSetPoster={onSetPoster}
          onGenerate={onGenerate}
          generateBlocked={frameBlock ?? generateBlocked}
          promptContext={promptContext}
          onAddNote={disabled ? null : addNote}
          onDoneNote={disabled ? null : doneNote}
          inlineRender={inlineRender}
          onPromoteShot={canPromote && shot.estimated ? promoteShot : null}
          onOpenScript={openShotInScript} />
      )}
      {settingsSource && (
        <FilmApplySettings key={`${activeDraftId}:${settingsSourceId}`} source={settingsSource} scenes={filmProject.scenes} shots={finishing.shots}
          filmLook={finishing.filmLook} onApply={finishing.applyToShots} onClose={() => setSettingsSourceId(null)} />
      )}
      {refining && workId && (
        <Suspense fallback={null}>
          <FilmClipRefinement key={JSON.stringify([workId, refining.shotId, refining.source])} workId={workId}
            shotId={refining.shotId} source={refining.source} note={refining.note} moodBoardId={moodBoardId} onClose={() => setRefining(null)}
            cut={{ shotId: refining.shotId, ...takeRepairNeighbors(filmProject.scenes, refining.shotId), settings: finishing.shots ?? {} }} />
        </Suspense>
      )}
      {audioUrl && (
        <CaptionedAudio
          ref={playback.voice}
          muted={monitor.quiet('scratch')}
          src={audioUrl}
          preload="auto"
          onLoadedMetadata={(e) => playback.sync(e.currentTarget, 0)}
          onError={() => playback.setError('This recording could not be opened.')}
        />
      )}
      {listeningTracks.map((track) => (
        <SoundtrackAudio
          key={`${soundtrackTrackKey(track)}:${track.filename}`}
          trackKey={soundtrackTrackKey(track)}
          registry={playback.trackMedia.current}
          gain={activeAudition?.local && activeAudition.track === track ? trackFor(activeAudition.replaces)?.gain ?? track.gain : track.gain}
          muted={monitor.quiet('layer:' + soundtrackTrackKey(track), track.muted)}
          src={activeAudition?.local && activeAudition.track === track ? activeAudition.file : trackAudioUrl(track.filename)}
          preload="auto"
          onLoadedMetadata={(e) => {
            if (!activeAudition?.local || activeAudition.track !== track) audio.setDuration(track.filename, e.currentTarget.duration);
            playback.clearTrackError(track.filename);
            playback.syncTrack(e.currentTarget, placedTracks.find((placed) => soundtrackTrackKey(placed) === soundtrackTrackKey(track)) ?? track);
          }}
          onError={() => playback.failTrack(track.filename)}
        />
      ))}
    </>
  );
}

function isPanelVisibleInTree(node, panelId) {
  if (!node || node.collapsed) return false;
  if (node.type === 'pane') return !node.folded && node.activeTab === panelId;
  return (node.children || []).some((child) => isPanelVisibleInTree(child, panelId));
}

function activateInTree(node, paneId, tabId) {
  if (!node) return node;
  if (node.type === 'pane') {
    if (node.id !== paneId) return node;
    const { folded: _f, collapsed: _c, ...rest } = node;
    return { ...rest, activeTab: tabId };
  }
  const children = node.children.map((c) => activateInTree(c, paneId, tabId));
  return { ...node, children };
}
