import { compactButtonClass as buttonCls } from './controlClasses.js';
import { useEffect, useId, useState } from 'react';
import useMusicVideoShotRenders from '../../hooks/useMusicVideoShotRenders.js';
import { formatCount, formatTimecode, paidClipsText } from '../../lib/formatters.js';
import ToggleChip from '../ui/ToggleChip.jsx';
import JobProgress from '../ui/JobProgress.jsx';
import LlmRouteNote from './LlmRouteNote.jsx';
import RendersStrip from './shot/RendersStrip.jsx';
import { Link } from '../../lib/router/index.js';
import CancelRenderButton from './CancelRenderButton.jsx';
import { Film, Music, Activity, Image as ImageIcon, Video, Wand2 } from '../icons';
import { MUSCRIPTOR_MODELS } from '../../lib/muscriptorModels.js';
import { cutsFromPreviousSong, isLayeredComposition, isSelfDrawnLayer, sceneRenderReady, sceneVisualLayer } from '../../lib/musicVideoLayers.js';
import { compositionDraft, RENDER_STYLES } from './compositionDraft.js';
import { isFinalRenderCurrent, projectServicesSummary } from '../../lib/musicVideoStages.js';
import { frameBatchText, scenesWaitingForFrame, videoBatchPreview, videosButtonLabel } from '../../lib/musicVideoBatchPlan.js';
import { priceMusicVideoFrames } from '../../services/apiMusicVideo.js';
import ListLoadError from '../ui/ListLoadError.jsx';
import useSwapFocus from '../../hooks/useSwapFocus.js';

/**
 * The board-level actions the old single toolbar carried, split by the step
 * that owns them: analyze (Song; MIDI in Project settings › Audio), AI plan +
 * auto-arrange (Storyboard), the frame/clip generators (Make) and the final
 * render (Final render). The render style select and the render pins are
 * project options, edited in Project settings. Each
 * group takes the page's hook slots (`midi`, `videoSettings`, `sceneMedia`,
 * `renderJob`) and the page-owned in-flight flags in `busy`.
 */

const groupCls = 'flex min-w-0 flex-wrap items-center gap-2';

const uniqueCount = (scenes, key) => new Set(scenes.map((scene) => scene[key]).filter(Boolean)).size;
const noAudioOf = (project) => !project.trackId && !project.uploadedAudioFilename;

/** Analyze the beat grid (Setup step 2). */
export function AnalyzeAction({ project, busy, onAnalyze }) {
  const noAudio = noAudioOf(project);
  return (
    <div className={groupCls}>
      <button onClick={onAnalyze} disabled={busy.analyzing || noAudio}
        title={noAudio ? 'Link a track first' : 'Analyze beat grid'}
        className={buttonCls}>
        <Activity size={15} /> {busy.analyzing ? 'Analyzing…' : 'Analyze'}
      </button>
    </div>
  );
}

/** Transcribe the track to MIDI (an advanced audio tool). */
export function MidiAction({ project, midi, midiBound }) {
  const swapRef = useSwapFocus(midiBound);
  const noAudio = noAudioOf(project);
  if (midiBound && midi.context !== project.id) {
    return <p role="status" className="text-xs text-port-text-muted">MIDI transcription running…</p>;
  }
  return (
    <div className={groupCls}>
      {!midiBound && project.midiTranscriptionError && (
        <p role="alert" className="basis-full text-xs text-port-error break-words">
          MIDI transcription failed. {project.midiTranscriptionError}
        </p>
      )}
      {midiBound ? (
        <button ref={swapRef} onClick={midi.cancel} title="Cancel MIDI transcription"
          className="flex items-center gap-1 bg-port-warning/20 text-port-warning border border-port-border rounded px-2 py-1.5 text-sm min-h-[44px] pointer-fine:sm:min-h-0">
          <Activity size={15} className="animate-spin" /> {midi.stageLabel} · Cancel
        </button>
      ) : (
        <>
          <select value={midi.model} onChange={(e) => midi.setModel(e.target.value)}
            disabled={midi.active}
            aria-label="MuScriptor model size"
            title="MuScriptor model size — larger is higher quality but slower and a bigger first-use download"
            className="bg-port-bg border border-port-border rounded px-1.5 py-1.5 text-sm capitalize min-h-[44px] pointer-fine:sm:min-h-0 disabled:opacity-50">
            {MUSCRIPTOR_MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          <button ref={swapRef} onClick={() => midi.start(project.id)}
            disabled={midi.active || noAudio}
            title={noAudio
              ? 'Link a track first'
              : `Transcribe the track to MIDI with MuScriptor (${midi.model} model, local — installs automatically on first use). Shot planning and Cast & Sets then read its parts, low hits, melody and chords.`}
            className={buttonCls}>
            <Music size={15} /> {project.midiTranscriptionError ? 'Retry MIDI transcription' : 'MIDI'}
          </button>
        </>
      )}
    </div>
  );
}

// The analyzed sections the planner tiles, numbered as it numbers them (planner.js validSections).
const plannableSections = (sections) => (Array.isArray(sections) ? sections : [])
  .filter((s) => s && typeof s.startSec === 'number' && s.startSec >= 0 && typeof s.endSec === 'number' && s.endSec > s.startSec);

// Board shots a section re-plan replaces: timed song shots whose midpoint lies in a chosen
// section, minus locked ones, which it keeps (sceneListLogic.replaceSectionScenes).
function replacedShotCount(scenes, sections, picked, locks) {
  const ranges = picked.map((index) => sections[index]).filter(Boolean);
  return scenes.filter((scene) => {
    if (scene.preMusic || !Number.isFinite(scene.startSec) || !(scene.endSec > scene.startSec) || locks?.[scene.sceneId] === 'locked') return false;
    const mid = (scene.startSec + scene.endSec) / 2;
    return ranges.some((range) => mid >= range.startSec && mid < range.endSec);
  }).length;
}

const shotsLabel = (count) => `${count} shot${count === 1 ? '' : 's'}`;

/** Plan the shots against the analyzed song and spread them by energy. */
export function PlanActions({ project, readiness = null, busy, onPlan, onAutoArrange }) {
  const scenes = project.scenes || [];
  const sceneCount = scenes.length;
  const sections = plannableSections(project.audioAnalysis?.sections);
  const chipId = useId();
  // A board that already has shots needs an explicit choice before planning:
  // planning blindly would stack a second full-song plan on top of it. Replace
  // then asks which sections to re-plan (every one by default).
  const [choosing, setChoosing] = useState(null);
  const [picked, setPicked] = useState([]);
  const close = () => setChoosing(null);
  const choose = (mode, sectionIndexes) => { close(); onPlan(mode, sectionIndexes); };
  const openSections = () => { setPicked(sections.map((_, index) => index)); setChoosing('sections'); };
  const toggleSection = (index) => setPicked((prev) => (prev.includes(index) ? prev.filter((i) => i !== index) : [...prev, index].sort((a, b) => a - b)));
  const replacing = choosing === 'sections' ? replacedShotCount(scenes, sections, picked, readiness?.storyboard?.shotLocks) : 0;
  // Synced shots are timed by the storyboard panels; a plan or re-arrange here is rewritten by the next sync.
  const followsBoard = project.storyboardSync === true;
  return (
    <div className={groupCls}>
      {project.audioAnalysis && cutsFromPreviousSong(project) && (
        <p role="note" className="basis-full text-sm">
          These cuts were made for the previous song.{' '}
          {!followsBoard && <button type="button" onClick={openSections} disabled={busy.planning} className="underline">Plan the shots again</button>}
        </p>
      )}
      <button onClick={() => (sceneCount > 0 ? setChoosing('mode') : onPlan())} disabled={busy.planning || !project.audioAnalysis || followsBoard}
        title={followsBoard ? 'Shots follow the storyboard' : !project.audioAnalysis ? 'Analyze the track first' : 'AI-plan bounded shots per song section, cut on timed lyrics, phrases and beats'}
        className={buttonCls}>
        <Wand2 size={15} /> {busy.planning ? 'Planning…' : 'AI Plan'}
      </button>
      {followsBoard && (
        <p role="note" className="basis-full text-xs text-port-text-muted">
          This video's shots follow its storyboard. Change the panels in the{' '}
          <Link to={`/music-video/${encodeURIComponent(project.id)}/board`} className="underline">storyboard</Link>, or stop keeping shots in sync first.
        </p>
      )}
      <LlmRouteNote route={project.automation?.routes?.plan} />
      {choosing === 'mode' && !busy.planning && (
        <div role="group" aria-label="Plan mode" className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-gray-400">The board has {shotsLabel(sceneCount)}.</span>
          <button onClick={openSections} className={buttonCls}
            title="Choose the song sections to re-plan; takes and clips are kept on shots whose time span is reused">
            Replace…
          </button>
          <button onClick={() => choose('append')} className={buttonCls}
            title="Add the planned shots after the existing ones (can overlap them)">
            Add to board
          </button>
          <button onClick={close} className={buttonCls}>Cancel</button>
        </div>
      )}
      {choosing === 'sections' && !busy.planning && (
        <div role="group" aria-label="Sections to re-plan" className="basis-full min-w-0 space-y-2 text-sm">
          <div className="flex min-w-0 flex-wrap gap-2">
            {sections.map((section, index) => (
              <ToggleChip key={`${index}-${section.startSec}`} id={`${chipId}-section-${index}`}
                label={`${index + 1}. ${section.label || `Section ${index + 1}`}`}
                hint={`${formatTimecode(section.startSec, 1)}–${formatTimecode(section.endSec, 1)}`}
                checked={picked.includes(index)} onToggle={() => toggleSection(index)} />
            ))}
          </div>
          <p className="text-xs text-port-text-muted">Prompts, camera and references on replaced shots are rewritten. Locked shots are kept.</p>
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={() => choose('replace', picked)} disabled={!picked.length} className={buttonCls}
              title="Re-plan the chosen sections; shots outside them stay as they are">
              Replace {shotsLabel(replacing)}
            </button>
            <button onClick={close} className={buttonCls}>Cancel</button>
          </div>
        </div>
      )}
      <button onClick={onAutoArrange}
        disabled={busy.arranging || !project.audioAnalysis || sceneCount === 0 || followsBoard}
        title={followsBoard
          ? 'Shots follow the storyboard'
          : !project.audioAnalysis
            ? 'Analyze the track first'
            : sceneCount === 0
              ? 'Add scenes first'
              : 'Distribute scenes across song sections by energy'}
        className={buttonCls}>
        <Wand2 size={15} /> {busy.arranging ? 'Arranging…' : 'Auto-arrange'}
      </button>
    </div>
  );
}

/** The count and price of a frame batch. A paid batch starts only once its price was asked for. */
function FrameBatchConfirm({ project, frames, onGenerate, onCancel }) {
  const count = frames.length;
  const [price, setPrice] = useState(null);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const sceneIds = frames.map((scene) => scene.sceneId).join(',');
  useEffect(() => {
    setPrice(null);
    setError(null);
    if (!sceneIds) return undefined;
    let active = true;
    priceMusicVideoFrames(project.id, sceneIds.split(','), { silent: true })
      .then((next) => { if (active) setPrice(next); }, (err) => { if (active) setError(err); });
    return () => { active = false; };
  }, [project.id, project.imageMode, project.imageModelId, sceneIds, attempt]);
  return (
    <div role="group" aria-label="Confirm frame batch" className="flex w-full min-w-0 flex-wrap items-center gap-2 text-sm">
      <span role="status" className="min-w-0 break-words">{count === 0
        ? 'Nothing to generate — every scene has a frame or is already rendering'
        : `${frameBatchText(count, price)}${price || error ? '' : ' · checking the price…'}`}</span>
      {error && <ListLoadError what="the price" error={error} onRetry={() => setAttempt((n) => n + 1)} />}
      {count > 0 && <button type="button" onClick={onGenerate} disabled={!price && !error} className="port-btn port-btn-primary">Generate</button>}
      <button type="button" onClick={onCancel} className={buttonCls}>Cancel</button>
    </div>
  );
}

/**
 * The batch generators, with the image and video services they render on (a
 * project option, edited in Project settings › Project; `onEditServices` goes there).
 */
export function GenerationActions({ project, videoSettings, sceneMedia, onEditServices }) {
  // The first click only opens the confirm line (count + estimate); nothing is
  // submitted until the second (#10153).
  const [confirming, setConfirming] = useState(null);
  const scenes = project.scenes || [];
  const sceneCount = scenes.length;
  // #8985: in a composed render a still needs only its frame and a title card
  // needs neither frame nor clip, so the counts cover the scenes that use them.
  const mode = project.composition?.mode || 'concat';
  const layered = isLayeredComposition(project);
  const codeMode = mode === 'code' || mode === 'eidoverse' || mode === 'blender';
  const frameScenes = scenes.filter((scene) => !isSelfDrawnLayer(sceneVisualLayer(scene, { layered })));
  const footageScenes = scenes.filter((scene) => sceneVisualLayer(scene, { layered }) === 'footage');
  const referenceFrameCount = frameScenes.filter((scene) => scene.referenceImageId).length;
  const renderableSceneCount = footageScenes.filter((scene) => scene.videoHistoryId).length;
  const uniqueReferenceFrameCount = uniqueCount(frameScenes, 'referenceImageId');
  const uniqueVideoCount = uniqueCount(footageScenes, 'videoHistoryId');
  const missingFrameCount = frameScenes.length - referenceFrameCount;
  const missingVideoCount = footageScenes.length - renderableSceneCount;
  const waitingForFrame = scenesWaitingForFrame(footageScenes);
  // Shots already rendering are left out, so the rest of the board can be started beside them.
  const frameCandidateCount = frameScenes.filter((scene) => !scene.referenceImageId && !sceneMedia.genScenes[scene.sceneId]).length;
  const framedCount = footageScenes.filter((scene) => scene.referenceImageId && !scene.videoHistoryId).length;
  const videoCandidateCount = footageScenes.filter((scene) => scene.referenceImageId && !scene.videoHistoryId && !sceneMedia.genVideoScenes[scene.sceneId]).length;
  const confirmFrames = confirming === 'frames' ? sceneMedia.planMissingFrames() : null;
  const confirmVideos = confirming === 'videos' ? sceneMedia.planMissingVideos() : null;
  const videoPreview = confirmVideos?.pending.length
    ? videoBatchPreview({
      scenes: confirmVideos.pending,
      backend: videoSettings.audioReactiveSelected ? 'local' : videoSettings.settings.backend,
      videoSettings: videoSettings.settings,
      songDurationSec: project.audioAnalysis?.durationSec ?? null,
    })
    : null;
  const paidClipCount = confirmVideos?.collectable.length ?? 0;
  const submit = (run) => { setConfirming(null); run(); };
  const footageBlocked = codeMode ? 'This render style draws its own scene and does not generate footage' : '';
  return (
    <div className={groupCls}>
      <span className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-port-text-muted">
        {projectServicesSummary(project)}
        {onEditServices && (
          <button type="button" onClick={onEditServices} className="min-h-[44px] px-1 text-port-accent pointer-fine:sm:min-h-0">Change in Project settings</button>
        )}
      </span>
      <button
        onClick={() => setConfirming('frames')}
        disabled={codeMode || videoSettings.framePinSaving || sceneCount === 0 || frameCandidateCount === 0}
        title={footageBlocked || (videoSettings.framePinSaving
          ? 'Saving the frame renderer…'
          : (frameCandidateCount > 0 ? `Generate ${frameCandidateCount} missing reference frame${frameCandidateCount === 1 ? '' : 's'}`
              : missingFrameCount > 0 ? 'The missing frames are already rendering' : 'Every scene has a reference frame'))}
        className={buttonCls}
      >
        <ImageIcon size={15} /> Frames {referenceFrameCount}/{frameScenes.length}
      </button>
      <button
        onClick={() => setConfirming('videos')}
        disabled={codeMode || videoSettings.saving || footageScenes.length === 0 || missingVideoCount === 0 || videoCandidateCount === 0 || !!videoSettings.videoBlockedReason}
        title={footageBlocked || videoSettings.videoBlockedReason
          || (videoCandidateCount === 0 && missingVideoCount > 0
            ? (framedCount > 0 ? 'The missing videos are already rendering' : 'Generate a reference frame first')
            : (videoCandidateCount > 0 ? `Generate ${videoCandidateCount} missing scene video${videoCandidateCount === 1 ? '' : 's'}` : 'Every scene has a video'))}
        className={buttonCls}
      >
        <Video size={15} /> {videosButtonLabel({ renderableCount: renderableSceneCount, footageCount: footageScenes.length, waiting: waitingForFrame })}
      </button>
      {confirmFrames && (
        <FrameBatchConfirm project={project} frames={confirmFrames} onGenerate={() => submit(sceneMedia.generateMissingFrames)} onCancel={() => setConfirming(null)} />
      )}
      {confirmVideos && (
        <div role="group" aria-label="Confirm clip batch" className="flex w-full min-w-0 flex-wrap items-center gap-2 text-sm">
          <span className="min-w-0 break-words">{[videoPreview?.text, paidClipCount > 0 && paidClipsText(paidClipCount)].filter(Boolean).join('. ')
            || 'Nothing to generate — no waiting scene has a frame, or the lane cannot render them'}</span>
          {(videoPreview || paidClipCount > 0) && <button type="button" onClick={() => submit(sceneMedia.generateMissingVideos)} className="port-btn port-btn-primary">{videoPreview ? 'Generate' : 'Fetch'}</button>}
          <button type="button" onClick={() => setConfirming(null)} className={buttonCls}>Cancel</button>
        </div>
      )}
      <RendersStrip project={project} renders={sceneMedia.renders} submitting={sceneMedia.submittingRenders} onRenders={sceneMedia.setRenders} />
      {(uniqueReferenceFrameCount < referenceFrameCount || uniqueVideoCount < renderableSceneCount) && (
        <span
          className="text-[10px] px-2 py-1.5 rounded border border-port-warning/40 bg-port-warning/10 text-port-warning"
          title={`${referenceFrameCount - uniqueReferenceFrameCount} scene${referenceFrameCount - uniqueReferenceFrameCount === 1 ? '' : 's'} reuse a reference frame; ${renderableSceneCount - uniqueVideoCount} reuse a video clip`}
        >
          Repetition: {uniqueReferenceFrameCount} unique frames · {uniqueVideoCount} unique clips
        </span>
      )}
    </div>
  );
}

/** Footage / composed / code-rendered / composition document / Eidoverse / Blender film. */
export function RenderStyleSelect({ project, onRenderStyle }) {
  return (
    <div>
      <label htmlFor="mv-toolbar-render-style" className="sr-only">Render style</label>
      <select id="mv-toolbar-render-style" value={compositionDraft(project).mode}
        onChange={(e) => onRenderStyle?.(e.target.value)}
        className="bg-port-bg border border-port-border rounded px-1.5 py-1.5 text-sm min-h-[44px] pointer-fine:sm:min-h-0">
        {RENDER_STYLES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </div>
  );
}

/** Render the complete video, or cancel the render in flight for this project. */
export function RenderFinalButton({ project, renderJob, readiness }) {
  // A composed render reuses every shot already rendered and stitches.
  const { status: shotRenders, retry: retryShotRenders } = useMusicVideoShotRenders(project);
  const finalCurrent = isFinalRenderCurrent(project);
  const scenes = project.scenes || [];
  const sceneCount = scenes.length;
  const mode = project.composition?.mode || 'concat';
  const layered = isLayeredComposition(project);
  const codeMode = mode === 'code';
  const documentMode = mode === 'document';
  const eidoverseMode = mode === 'eidoverse';
  const eidoverseBlocked = !eidoverseMode ? '' : noAudioOf(project) ? 'Link a track first'
    : !(project.audioAnalysis?.durationSec > 0) ? 'Analyze the master song first'
      : !project.composition?.eidoverseScene?.inlineScript ? 'Save an Eidoverse scene in Shots first' : '';
  // A Blender film is stitched from its shots' final renders. How many are current is the server's
  // reading (`project.blenderShots`); on a record that carries none the server's own check decides.
  const blenderMode = mode === 'blender';
  const film = blenderMode ? project.blenderShots : null;
  const blenderBlocked = !blenderMode ? '' : noAudioOf(project) ? 'Link a track first'
    : !(project.audioAnalysis?.durationSec > 0) ? 'Analyze the master song first'
      : film && !film.total ? 'Sync the shots from the film scripts in Blender film first'
        : film && !film.ready ? `Render every shot at final quality in Blender film first (${formatCount(film.finalReady)} of ${formatCount(film.total)} ready)` : '';
  const readySceneCount = scenes.filter((scene) => sceneRenderReady(scene, { layered, scenes, assetMarks: project.assetMarks })).length;
  const noAudio = noAudioOf(project);
  const codeDuration = Math.max(
    project.audioAnalysis?.durationSec || 0,
    ...scenes.map((scene) => scene.endSec || 0),
    ...(project.lyricCues || []).map((cue) => cue.endSec || cue.startSec || 0),
  );
  const codeReady = codeMode && !noAudio && codeDuration > 0;
  // A composition document seeks the song: it needs the analysis's duration
  // and an attached document; scene media is optional (the document decides).
  const documentBlocked = !documentMode ? '' : noAudio ? 'Link a track first'
    : !(project.audioAnalysis?.durationSec > 0) ? 'Analyze the track first — the document is timed against the song'
      : !project.composition?.document ? 'Start from the template or import a composition document first' : '';

  // Determine the blocker reason for display
  // The director's own render needs only a technically sound storyboard; approvals are advice here.
  // A server that does not report `renderable` still gates on the approvals.
  const renderable = readiness?.renderable ?? readiness?.readyForProduction;
  let blockerReason = '';
  if (!renderable) {
    blockerReason = readiness?.storyboard?.technicalProblems?.[0] || 'Approve the current visual guide and timed storyboard first';
  } else if (eidoverseMode && eidoverseBlocked) {
    blockerReason = eidoverseBlocked;
  } else if (blenderMode && blenderBlocked) {
    blockerReason = blenderBlocked;
  } else if (documentMode && documentBlocked) {
    blockerReason = documentBlocked;
  } else if (codeMode && !codeReady) {
    blockerReason = 'Analyze the song or time a scene before rendering code';
  } else if (sceneCount === 0) {
    blockerReason = 'Add scenes first';
  } else if (readySceneCount !== sceneCount) {
    blockerReason = layered
      ? `${sceneCount - readySceneCount} scene${sceneCount - readySceneCount === 1 ? ' is' : 's are'} not ready — footage needs a video, a still needs a frame and a span, a card needs a span`
      : `Generate videos for all ${sceneCount} scenes first`;
  }

  if (renderJob.active && renderJob.context === project.id) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <JobProgress icon={Activity} label={renderJob.pending ? 'Preparing render…' : 'Rendering'} percent={renderJob.pending ? null : renderJob.progress} barLabel="Final render progress"
          className="min-h-[44px] rounded border border-port-border bg-port-warning/20 px-2 py-1.5 text-sm text-port-warning pointer-fine:sm:min-h-0" />
        {!renderJob.pending && <CancelRenderButton onCancel={renderJob.cancel} cancelling={renderJob.cancelling} />}
      </div>
    );
  }

  const isDisabled = !renderable || renderJob.active || (eidoverseMode ? !!eidoverseBlocked : blenderMode ? !!blenderBlocked : documentMode ? !!documentBlocked : codeMode ? !codeReady : (sceneCount === 0 || readySceneCount !== sceneCount));

  return (
    <div className="space-y-1">
      <button onClick={() => renderJob.start(project.id)} disabled={isDisabled}
        className="port-btn port-btn-primary flex gap-1 min-h-[44px] pointer-fine:sm:min-h-0">
        <Film size={15} /> {renderJob.active ? 'Rendering another project…' : 'Render final'}
      </button>
      {isDisabled && blockerReason && (
        <p className="text-xs text-port-text-muted">{blockerReason}</p>
      )}
      {renderable && readiness?.readyForProduction === false && (
        <p className="text-xs text-port-text-muted" data-testid="approval-advice">The art or storyboard approval is not current. You can still render; runs that start themselves wait for it.</p>
      )}
      {finalCurrent && (
        <p className="text-xs text-port-text-muted" data-testid="final-render-current">Final render is current.</p>
      )}
      {!finalCurrent && shotRenders?.total > 0 && (
        <p className="text-xs text-port-text-muted" data-testid="shot-renders-ready">
          {shotRenders.ready === shotRenders.total ? 'Every shot is ready: Render final only stitches them.'
            : `${formatCount(shotRenders.ready)} of ${formatCount(shotRenders.total)} ${shotRenders.outro ? 'shots and the outro card' : 'shots'} ready. Render final renders the rest, then stitches.`}
        </p>
      )}
      {!finalCurrent && shotRenders?.error && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-port-warning" data-testid="shot-renders-error">
          <span role="status">{shotRenders.error.message}</span>
          <button type="button" onClick={() => retryShotRenders?.()} className="min-h-[44px] underline hover:text-port-warning/80 pointer-fine:sm:min-h-0">
            Retry
          </button>
        </div>
      )}
    </div>
  );
}
