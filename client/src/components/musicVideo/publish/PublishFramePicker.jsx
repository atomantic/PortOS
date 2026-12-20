import { useEffect, useId, useRef, useState } from 'react';
import FrameStepper, { PREVIEW_FPS } from '../FrameStepper.jsx';
import { sceneMirrorStyle } from '../scene/SceneFrameFit.jsx';
import { getMusicVideoPublishFrameSource } from '../../../services/apiMusicVideo.js';

const FINAL = '';

/** Shots that hold a selected clip or a still to take a frame from, numbered as the server names them. */
const frameShots = (project) => (project?.scenes || []).flatMap((scene, i) => (scene?.sceneId && (scene.videoHistoryId || scene.referenceImageId)
  ? [{ sceneId: scene.sceneId, name: [`Shot ${i + 1}`, scene.label || scene.sectionLabel].filter(Boolean).join(' · '), still: !scene.videoHistoryId }] : []));

/**
 * Pick the cover or thumbnail frame one frame at a time. The source is the
 * final render once one exists, or any shot's selected clip (or its still)
 * while the cut is still being built.
 */
export default function PublishFramePicker({ project, publishKit, cardId }) {
  const scope = useRef(null);
  const video = useRef(null);
  const id = `publish-frame-${project?.id}-${cardId}`;
  const hint = useId();
  const shots = frameShots(project);
  const hasFinal = Boolean(project?.renderHistoryId);
  const [choice, setChoice] = useState(null);
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState(null);
  const [problem, setProblem] = useState(null);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [failed, setFailed] = useState(false);
  const choiceValid = choice === FINAL ? hasFinal : shots.some((shot) => shot.sceneId === choice);
  const sceneId = (choiceValid ? choice : (hasFinal ? FINAL : shots[0]?.sceneId)) || null;
  const available = hasFinal || shots.length > 0;
  const mediaKey = `${project?.id}|${sceneId}|${project?.renderHistoryId}`;
  const shotKey = shots.map((shot) => `${shot.sceneId}${shot.still ? 's' : 'c'}`).join(',');
  useEffect(() => {
    if (!open || !available) return undefined;
    let current = true;
    setSource(null); setProblem(null); setFailed(false); setTime(0); setDuration(0);
    getMusicVideoPublishFrameSource(project.id, sceneId, { silent: true })
      .then((info) => { if (current) setSource(info); })
      .catch((error) => { if (current) setProblem(error?.message || 'This frame source could not be loaded.'); });
    return () => { current = false; };
  }, [open, available, mediaKey, shotKey]);
  if (!available) return null;
  const fps = source?.fps > 0 ? source.fps : PREVIEW_FPS;
  const mirror = sceneMirrorStyle({ mirror: source?.mirrored });
  const isStill = source?.kind === 'still';
  const seek = (sec) => {
    if (!video.current) return;
    video.current.pause();
    video.current.currentTime = sec;
    setTime(sec);
  };
  const ready = isStill || (source && !failed && duration > 0 && time >= 0 && time < duration);
  return <details className="space-y-2 rounded border border-port-border p-2" onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer min-h-[44px]">Use a frame from the video</summary>
    <div ref={scope} className="space-y-2">
      <label htmlFor={`${id}-source`}>Frame source</label>
      <select id={`${id}-source`} value={sceneId ?? FINAL} onChange={(e) => setChoice(e.target.value)}
        className="w-full bg-port-bg border border-port-border rounded p-2 min-h-[44px]">
        {hasFinal && <option value={FINAL}>Final video</option>}
        {shots.map((shot) => <option key={shot.sceneId} value={shot.sceneId}>{shot.name}{shot.still ? ' (still)' : ''}</option>)}
      </select>
      {problem && <p role="alert">{problem}</p>}
      {!source && !problem && open && <p className="text-port-text-muted">Loading the frame source…</p>}
      {isStill && <img key={source.src} src={source.src} alt="Shot still" style={mirror} className="w-full max-h-72 rounded object-contain" />}
      {source && !isStill && <>
        <video key={source.src} ref={video} controls playsInline preload="metadata" src={source.src} style={mirror}
          aria-label="Frame preview" aria-describedby={hint} className="w-full max-h-72 rounded"
          onLoadedMetadata={(e) => { setDuration(e.currentTarget.duration); setFailed(false); }}
          onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)} onSeeked={(e) => setTime(e.currentTarget.currentTime)}
          onError={() => setFailed(true)} />
        {failed && <p role="alert">{source.kind === 'final' ? 'The final video could not be loaded. Render the final video again if its file is missing.' : 'This shot clip could not be loaded.'}</p>}
        <FrameStepper time={time} fps={fps} maxSec={duration || null} disabled={failed || !duration} onSeek={seek} arrowScope={scope} />
        <p id={hint} className="text-xs text-port-text-muted">Left and right arrows step one frame; Shift with an arrow steps one second.</p>
      </>}
    </div>
    <button type="button" disabled={publishKit.capturingFrame || !ready}
      onClick={() => publishKit.captureFrame(isStill ? 0 : time, sceneId)}
      className="bg-port-accent/20 text-port-accent disabled:opacity-50 rounded px-3 py-2 min-h-[44px]">
      {publishKit.capturingFrame ? 'Taking frame…' : isStill ? 'Use this still' : 'Use this frame'}
    </button>
  </details>;
}
