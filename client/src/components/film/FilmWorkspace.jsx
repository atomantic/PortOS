// Dockable Film Editor workspace composing Stage, Ingredients, Timeline, Shots, Shot Inspector, Script, Cast, Soundtrack, Guide, and Development panes.

import { filmShotLabel } from './filmShotLabel.js';
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { releaseMediaLevel, setMediaLevel } from '../../lib/mediaLevel.js';
import { safeWriteJsonStorage } from '../../lib/safeStorage.js';
import { formatDurationSec, formatTimecode } from '../../lib/formatters.js';
import { lazyWithReload } from '../../lib/lazyWithReload.js';
import { findPaneForPanel, focusDockPanel } from '../../lib/dockLayout.js';
import { isFilmLookNeutral } from '../../lib/filmLook.js';
import { shotEffectCount } from '../../lib/musicVideoShotEffects.js';
import useFileObjectUrl from '../../hooks/useFileObjectUrl.js';
import useMounted from '../../hooks/useMounted.js';
import useFilmPlayheadFrame from '../../hooks/useFilmPlayheadFrame.js';
import { Aperture, BookOpen, Box, Camera, Clapperboard, FileText, Film as FilmIcon, FolderOpen, Frame, Library, List, Music, SlidersHorizontal, Sparkles, Type, Users, Zap } from '../icons';
import { trackAudioUrl } from '../../services/apiTracks.js';
import toast from '../ui/Toast';
import { shotFilmLook } from '../../../../server/lib/musicVideo/musicVideoFilmLook.js';
import { defaultFilmPrevizShot, filmPrevizFrameAt, filmPrevizProblems, filmPrevizProject, filmPrevizSet } from '../../../../server/lib/film/filmPreviz.js';
import ShotTimeline from '../musicVideo/shot/ShotTimeline';
import { ON_START_SEC, RESTART_SEC } from '../musicVideo/shot/ShotStepper';
import PlanCoveragePanel from '../musicVideo/planCoverage/PlanCoveragePanel.jsx';
import { filmCoverageInput, filmShotRetimed } from '../../../../server/lib/video/coveragePlanInputs.js';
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
import { takeFileState } from '../../lib/filmMissingFiles.js';
import { composeShotPrompt, scriptShotPrompt } from '../../lib/filmShotPrompt.js';
import FilmShotEditor from './FilmShotEditor.jsx';
import { useFilmTakeFacts } from './useFilmTakeShortfalls.js';
import useClipTravelAdvice from '../../hooks/useClipTravelAdvice.js';
import { FilmTakesPromptPanel, filmTakeTravelEntries } from './FilmShotPrompt.jsx';
import { FilmShotsPanel } from './FilmShotsPanel.jsx';
import FilmApplySettings from './apply/FilmApplySettings.jsx';
import FilmShotInspector from './FilmShotInspector.jsx';
import { isFilmInspectorSection } from './filmDockLayout.js';
import { filmShotActions } from './filmShotActions.js';
import { FilmGuidePanel, FilmStagePanel } from './FilmStagePanel.jsx';
import useStageBlocking from './stage/useStageBlocking.js';
import { shotChoices, shotPosters } from './filmTakes.js';
import { filmCastVoices, filmDefaultTake, followShotsTrack, stableFilmShotIds, filmScript, filmSpeakers, filmSubtitles, filmVoiceLinesStatus, filmVoiceMap, resolveSoundtrackCues, selectTrackTake, soundtrackTrackKey } from '../../lib/filmScript.js';
import useFilmRecovery from './edits/useFilmRecovery.js';
import useFilmShotEdits from './edits/useFilmShotEdits.js';
import useFilmTakeActions from './edits/useFilmTakeActions.js';
import { filmSettingShotIds } from '../../../../server/lib/film/shotEdits.js';
import { staleShotFinishingIds } from '../../../../server/lib/film/shotFinishing.js';
import { takeRepairNeighbors } from '../../../../server/lib/film/takeRepair/takeRepairPin.js';
import { FILM_EFFECT_OPTIONS } from './filmEffectOptions.js';

const CatalogCastPanel = lazyWithReload(() => import('../CatalogCastPanel'));
const FilmIngredientsPanel = lazyWithReload(() => import('./ingredients/FilmIngredientsPanel.jsx'));
const FilmSceneStudy = lazyWithReload(() => import('./study/FilmSceneStudy.jsx'));
const FilmClipRefinement = lazyWithReload(() => import('./refine/FilmClipRefinement.jsx'));
const shotName = (shot) => `shot ${filmShotLabel(shot)}`;
const time = formatDurationSec;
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

// A line with a start of its own is listed at that second, any other one with its shot's span.
function cueSheet(plan) {
  return plan.scenes.flatMap((shot) => shot.blocks.filter((line) => line.name).map((line) => {
    const at = line.startNote ? formatTimecode(shot.startSec + line.startNote.sec, 1) : `${time(shot.startSec)} – ${time(shot.endSec)}`;
    return `${at}   ${line.name}\n${line.text}`;
  })).join('\n\n');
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
  onSaveCredits = null, development = EMPTY_DEVELOPMENT, cuts, missingFiles, drafts = [], directorReviews, activeDraftId = null, stillJobs = NO_STILL_JOBS, clipJobs = NO_CLIP_JOBS,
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
  // The saved clip take Edit clip is open for (#25120), with the `use` it starts on.
  const [refining, setRefining] = useState(null);
  // The still that the next clip form starts from, `{ shotId, filename }`, until that form opens.
  const [clipStart, setClipStart] = useState(null);
  // The still the shot editor was opened to edit, if any.
  const [editingStill, setEditingStill] = useState(null);
  // The id of the shot whose settings are being copied to others.
  const [settingsSourceId, setSettingsSourceId] = useState(null);
  // The default clip's own length, read from the stage player once its metadata loads; null until then (or when it reports none).
  const [loadedClip, setLoadedClip] = useState(null);
  const reportClipLength = useCallback((src, sec) => {
    setLoadedClip(Number.isFinite(sec) && sec > 0 ? { src, sec } : null);
  }, []);
  const mounted = useMounted();
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const [effectsEl, setEffectsEl] = useState(null);
  // A new object for each pick, so picking the shot already in the address still moves the Script editor.
  const [chosenShot, setChosenShot] = useState(null);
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
  const unsaved = dirty || saving || disabled || !stillsRevision?.contentHash;
  const renderBlock = action => unsaved ? `Save the script before ${action}.` : frameBlock;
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
  // Ids a removed shot left behind (saved settings, suggestions, render jobs): a new shot reusing one would inherit them.
  const reservedShotIds = () => [
    ...filmSettingShotIds({ shots: finishing.shots, tracks: soundtrack.tracks, previz: previz.previz, audioCue: soundtrack.audioCue, directorReviews }),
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
  const { showRecoveryError, recoveryActionFor, promoteShot } = useFilmRecovery({
    workId, activeDraftId, bodyRef, canPromote, reservedShotIds, onReplaceBody, open, openShotInScript,
  });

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
  const { shortfalls, models: takeModels, sources: takeSources } = useFilmTakeFacts(choices);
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
    setChosenShot({ id: next.sceneId });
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
  const {
    keeping, handingOff, changeTakes, choose, onTryFiles, setStartFrame, keepTake, trimTake, takeNewRender, addGalleryTake, startFromPrevious,
    reviewTake, placeIngredient, noteTake, rejectTakes, addNote, doneNote, removeTake, deleteTake,
  } = useFilmTakeActions({
    workId, activeDraftId, body, bodyRef, shot, choices, disabled, dirty, autosaving, finishing, playback, setTakes, setStage3d,
    onChange, onDropDeleted, posterFile, onSetPoster, showRecoveryError, recoveryActionFor,
  });
  const lines = useMemo(() => (ready ? cueSheet(plan) : ''), [ready, plan]);
  // Takes Plan coverage can sample or transcribe on request: each shot's clip takes, with where their source 0 sits on the timeline.
  const coverageMedia = useMemo(() => (ready ? plan.scenes.filter((shot) => !filmShotRetimed(finishing.shots?.[shot.sceneId])).flatMap((shot) => shot.takes.filter((t) => t.video && t.review !== 'rejected').map((t) => ({
    id: `${shot.sceneId}:${t.filename}`, label: `${shot.sceneId} · ${t.label || t.name}`, filename: t.filename,
    syncSec: shot.startSec - (clipStarts[shot.sceneId] ?? 0), startSec: shot.startSec, endSec: shot.endSec,
  }))) : []), [ready, plan, clipStarts, finishing.shots]);
  const speakers = useMemo(() => (ready ? filmSpeakers(plan.scenes) : []), [ready, plan]);
  // The work's cast is read when a shot's prompt panel opens, or when a script has speakers who may take its voices.
  const [promptOpened, setPromptOpened] = useState(false);
  const [castRevision, setCastRevision] = useState(0);
  const bumpCastRevision = useCallback(() => setCastRevision((n) => n + 1), []);
  // The shot editor reads it too, so its repair pin can compare the request the shot's next render would send.
  const promptCast = useFilmPromptCast(workId, ready && (promptOpened || reviewing || speakers.length > 0), castRevision);
  const castVoices = useMemo(() => filmCastVoices(speakers, soundtrack.voices, promptCast.characters), [speakers, soundtrack.voices, promptCast.characters]);
  // Until the cast is read, a speaker without the film's own voice has an unknown one, so nothing is called out of date.
  const voicesKnown = promptCast.status === 'ready' || speakers.every((speaker) => soundtrack.voices[speaker]);
  const dialogue = soundtrack.tracks.find((track) => track.role === 'dialogue');
  const voiceStatus = useMemo(() => filmVoiceLinesStatus(dialogue, plan?.scenes, ready && voicesKnown ? filmVoiceMap(castVoices) : null), [dialogue, ready, voicesKnown, plan, castVoices]);
  const subtitles = useMemo(() => {
    const { text, estimated } = ready
      ? filmSubtitles(plan.scenes, { tracks: soundtrack.tracks, voices: soundtrack.voices, current: voiceStatus === 'current' })
      : { text: '', estimated: 0 };
    return {
      text, name: `${title || 'Subtitles'}.srt`,
      blocked: text ? '' : 'Put a speaker in capitals above their lines to make subtitles.',
      note: estimated ? `${estimated === 1 ? '1 line is' : `${estimated} lines are`} timed from ${estimated === 1 ? 'its' : 'their'} shot` : '',
    };
  }, [ready, plan, soundtrack.tracks, soundtrack.voices, voiceStatus, title]);
  // Plan coverage (#25122) is bound to this exact script text: any edit since makes a plan stale.
  const coverageRevision = (text) => `film:${activeDraftId || 'draft'}:${text.length}:${hashString(text)}`;
  const coverageInput = (text, { window, marks, preferences, locks, transcript }) => filmCoverageInput(text === body ? plan : filmScript(text), window, {
    revision: coverageRevision(text),
    dialogue: { current: voiceStatus === 'current', lines: dialogue?.lines, offsetSec: dialogue?.offsetSec },
    clipStarts, finishing, transcript, marks, preferences, locks,
  });
  const { lengthenShot, setLineStart, lengthSettings, rollCuts, moveCut, splitShot, prepareCoverageApply, reorderShot, addShot, mergeShot, removeShot } = useFilmShotEdits({
    bodyRef, plan, finishing, soundtrack, previz, takeSeconds, clipStarts, reservedShotIds, onReplaceBody, select, editShot,
    showRecoveryError, recoveryActionFor, coverageInput, coverageRevision,
  });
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
  // 3D blocking: the linked Catalog cast is read only once the 3D view or the Blocking panel opens.
  const catalog = useFilmPrevizCatalog(workId, ready && (stage3d || blockingVisible), castRevision);
  const previzScenes = ready ? plan.scenes : NO_SCENES;
  const previzModel = useMemo(() => filmPrevizProject(previz.previz, previzScenes, catalog), [previz.previz, previzScenes, catalog]);
  const previzProblems = useMemo(() => filmPrevizProblems(previz.previz, previzScenes, catalog), [previz.previz, previzScenes, catalog]);
  const stableIds = useMemo(() => stableFilmShotIds(previzScenes), [previzScenes]);
  const shotLength = useFilmShotLength({ bodyRef, plan, shot, stableIds, disabled,
    saving: Boolean(saving || autosaving || activeDraftTextPending), draftKey: `${workId ?? ''}:${activeDraftId ?? ''}`,
    preview: playback.preview,
    onReplaceBody: (next, label, options) => onReplaceBody(next, label, { ...options, announce: !reviewing }),
    onRollCut: rollCuts, onChangeLength: lengthSettings,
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
  const frameCamera = blockingVisible ? filmPrevizFrameAt(previzModel, playback.position.t, plan.duration, finishing.frame?.aspect)?.camera ?? null : null;
  const buildShot = shot && stableIds.has(shot.sceneId) && previz.available && !dirty && !blockedShots.has(shot.sceneId)
    ? () => previz.commit((current) => ({ ...current, shots: { ...current.shots, [shot.sceneId]: defaultFilmPrevizShot(shot, current.cast) } }), { label: `Block ${shotName(shot)}` })
    : null;
  const directing = useStageBlocking({
    shot, previz, available: previz.available && !dirty, at: shotFraction, playing: playback.position.playing,
    lensAt: () => filmPrevizFrameAt(previzModel, playback.position.t, plan.duration)?.camera.focalLengthMm,
    onSelect: () => openPanel('blocking'), onKept: () => setOrbit(false),
  });
  const previz3d = { on: stage3d, setOn: setStage3d, orbit, setOrbit, directing, model: previzModel, setNotes, onBuildShot: buildShot, frameAspect: finishing.frame?.aspect };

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
    startWith: clipStart?.shotId === shot.sceneId ? clipStart : null,
    onStartedWith: () => setClipStart(null),
  };
  // Stop on this shot: during playback the panel and the form would follow the next one.
  const pauseHere = () => playback.preview(playback.read().t);
  const blockingSave = workId && stillsRevision && {
    workId,
    revision: stillsRevision,
    blocked: unsaved ? 'Save the screenplay to draw this blocking.' : frameBlock,
    onStart: pauseHere,
    onUseLayout: (id, filename) => {
      pauseHere();
      finishing.patchShot(id, { startFrameLayout: true });
      setClipStart({ shotId: id, filename });
      showPanel('takes');
    },
    onBorrowMotion: (id, source) => setRefining({ shotId: id, source, use: 'motion' }),
  };

  const coverageRanges = useMemo(() => [
    ...(shot ? [{ label: 'Selected shot', startSec: shot.startSec, endSec: shot.endSec }] : []),
    { label: 'Whole film', startSec: 0, endSec: plan.duration },
  ], [shot, plan.duration]);
  const shotsChecklist = useMemo(
    () => ({ voiceStatus, tracks: soundtrack.tracks, cuts, shortfalls: clipShortfalls, revision: stillsRevision, missingFiles, onOpenPanel: showPanel }),
    [voiceStatus, soundtrack.tracks, cuts, clipShortfalls, stillsRevision, missingFiles, showPanel],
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
      perShot: true,
      badge: choices.length || null,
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
          takeSources={takeSources} onUseNewRender={disabled || keeping || !stableIds.has(shot.sceneId) ? null : takeNewRender}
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
      perShot: true,
      badge: shot && (shotCamera?.setup || Object.keys(shotCamera?.fields ?? {}).length) ? 'On' : null,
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
      perShot: true,
      badge: blockedShots.has(currentShotId) ? 'On' : null,
      content: blockingVisible ? (
        ready && !staleShot ? (
          <FilmPrevizPanel
            scenes={plan.scenes}
            listScenes={filmProject.scenes}
            stableIds={stableIds}
            scene={shot}
            previz={previz.previz}
            catalog={catalog}
            problems={previzProblems}
            at={shotFraction}
            selected={stage3d && orbit ? directing.selected : null}
            frameCamera={frameCamera}
            commit={previz.commit}
            available={previz.available && !dirty}
            busy={previz.busy}
            error={previz.error}
            onRetry={previz.retry}
            save={blockingSave}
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
      perShot: true,
      badge: (shot && shotEffectCount(shot, FILM_EFFECT_OPTIONS)) || null,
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
      perShot: true,
      badge: finishing.shots?.[currentShotId]?.textEffect ? 'On' : null,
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
          fileState={takeFileState(missingFiles, take)}
          onChooseTake={() => showPanel('takes', true)}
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
          playheadShotId={currentShotId}
          choice={chosenShot}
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
          editHistory={{ lastEdit, nextEdit, disabled: saving || disabled }}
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
      content: <FilmSoundtrackPanel soundtrack={soundtrack} follow={follow} missing={missingTracks} shots={plan.scenes} shotId={currentShotId ?? shotId} speakers={speakers} castVoices={castVoices} castStatus={promptCast.status} scriptDirty={dirty} cueScriptDirty={dirty || saving || disabled} workId={workId} title={title} draft={drafts.find(item => item.id === activeDraftId)} finishing={finishing} auditioning={!!activeAudition?.candidateId} auditioningFile={activeAudition?.file ?? null} brokenFiles={playback.trackErrors} onAuditionTake={auditionTake} auditionError={!!playback.trackErrors[candidate?.filename]} onAudition={startAudition} onStopAudition={stopAudition} voiceStale={voiceStatus === 'stale'} onLengthenShot={lengthenShot} onLineStart={disabled ? null : setLineStart} />,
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
        // A phone has no Cmd+Z; the Timeline and Film Look panels have the pair in their own controls.
        mobileActions={(panelId) => panelId !== 'timeline' && panelId !== 'look'
          && <FilmUndoButtons lastEdit={lastEdit} nextEdit={nextEdit} disabled={saving || disabled} iconClassName="port-studio-btn min-h-11 min-w-11 shrink-0 justify-center" />}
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
          takeSources={takeSources} onUseNewRender={disabled || keeping || !stableIds.has(shot.sceneId) ? null : takeNewRender}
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
            shotId={refining.shotId} source={refining.source} note={refining.note} initialUse={refining.use} moodBoardId={moodBoardId} onClose={() => setRefining(null)}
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
