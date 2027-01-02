// Unified shot preview player with Cut-window vs Full-source playback, live offset preview, mirror/speed/reverse, and audition banner.

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { shotEffectLabel } from '../../lib/musicVideoShotEffects.js';
import { isMovingCrop } from '../../../../server/lib/film/filmFrame.js';
import { filmSourceFrameSec } from '../../../../server/lib/film/retime/shotSourceWindow.js';
import { isWholeShotSignal } from '../../../../server/lib/musicVideo/signalTuning.js';
import { pictureCropStyle } from '../../lib/videoFrame.js';
import { formatTimecode } from '../../lib/formatters.js';
import { CLIP_TIMING_FPS, clipSpeedRate } from '../../lib/musicVideoLayers.js';
import useFileObjectUrl from '../../hooks/useFileObjectUrl.js';
import { releaseMediaLevel, setMediaLevel } from '../../lib/mediaLevel.js';
import { CaptionedVideo } from '../media/CaptionedMedia.jsx';
import TransitionGlitch from '../musicVideo/TransitionGlitch.jsx';
import { glitchPreviewTime } from '../videoEditor/GlitchPreview.jsx';
import { ChevronLeft, ChevronRight, Film, Pause, Play, Repeat, SkipBack, Video } from '../icons';

const timedEffect = effect => Number.isFinite(effect?.atSec) && !isWholeShotSignal(effect) && effect.strength !== 0;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const sourceSize = (src, width, height) => ({ src, width, height, aspect: width / height });

/**
 * Interactive preview stage for a single shot take inside the Shot Studio Drawer.
 * Defaults to Cut-window mode (playing the exact timed offset/speed/reverse/mirror range)
 * and lets the editor switch to Full-source mode to scrub the entire clip and click "Set In here".
 */
export default function ShotPreviewPlayer({
  take,
  aspect = 16 / 9,
  crop = null,
  cutControls = null,
  shotSec = 0,
  glitches = null,
  glitchDraft = null,
  compactPreview = false,
  startSec = 0,
  speedFps = 0,
  reverse = false,
  mirror = false,
  clipVolume = 0,
  holdLastFrame = false,
  clipMuted = false,
  cutAudio = null,
  fps = CLIP_TIMING_FPS,
  videoRef: externalVideoRef = null,
  onDuration = null,
  onPlayheadChange = null,
  audition = null,
  emptyMessage = 'No takes linked to this shot.',
  playRef = null, // a parent's Space key calls the play/pause toggle through this ref
}) {
  const internalRef = useRef(null);
  const figureRef = useRef(null);
  const videoRef = externalVideoRef ?? internalRef;
  const localUrl = useFileObjectUrl(take?.file);
  const src = take?.src || localUrl;
  const [failedSrc, setFailedSrc] = useState(null);
  const [source, setSource] = useState(null);
  const sourceAspect = source?.src === src ? source?.aspect : null;
  const [mode, setMode] = useState('cut'); // 'cut' | 'source'
  const previewId = useId();
  const [previewEffects, setPreviewEffects] = useState(true);
  const [loop, setLoop] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [heldTime, setHeldTime] = useState(null);
  const playingRef = useRef(false);
  playingRef.current = playing;
  const [duration, setDuration] = useState(null);
  const [currentTime, setCurrentTime] = useState(take?.video ? startSec : 0);

  const showCut = mode === 'cut' || !take?.video;
  const ratio = !showCut && sourceAspect ? sourceAspect : aspect;
  const rate = clipSpeedRate({ speedFps });
  const sourceSpan = Math.max(0.05, shotSec * rate);
  const cutIn = Math.max(0, startSec);
  const cutOut = duration != null ? Math.min(duration, cutIn + sourceSpan) : cutIn + sourceSpan;
  // The take second of the picture that the finished film shows `sec` into the shot, for a clip that plays forward.
  const pictureSec = useCallback((sec, { speed = speedFps, moving = false } = {}) => filmSourceFrameSec(
    { startSec: 0, endSec: shotSec }, { clipStartSec: cutIn, speedFps: speed }, sec, { durationSec: duration, fps, playing: moving },
  ), [shotSec, cutIn, speedFps, duration, fps]);

  const reportPlayhead = useCallback((sec) => {
    setCurrentTime(sec);
    onPlayheadChange?.(sec);
  }, [onPlayheadChange]);

  // Reset playback state when switching takes or changing preview mode.
  useEffect(() => {
    setPlaying(false);
    setWaiting(false);
    setDuration(null);
    setHeldTime(null);
    setCurrentTime(take?.video ? cutIn : 0);
  }, [src, take?.video]);

  // Keep video synced to the In frame whenever the offset or reverse changes while paused in Cut mode.
  // Pausing itself moves nothing, so Set In and Set Out use the frame it stopped on.
  useEffect(() => {
    const video = videoRef.current;
    if (!take?.video || !video || playingRef.current) return;
    const forwardCut = mode === 'cut' && !reverse;
    const anchor = forwardCut ? Math.max(cutIn, pictureSec(0)) : mode !== 'cut' ? video.currentTime
      : duration != null ? Math.max(cutIn, Math.min(duration - 0.001, cutOut)) : cutIn;
    if (video.readyState >= 1 && Number.isFinite(anchor)) {
      const clamped = duration != null ? clamp(anchor, 0, Math.max(0, duration - 0.001)) : Math.max(0, anchor);
      setHeldTime(forwardCut ? 0 : null);
      if (Math.abs(video.currentTime - clamped) > 0.002) video.currentTime = clamped;
      reportPlayhead(clamped);
    }
  }, [take?.video, mode, cutIn, cutOut, reverse, duration, videoRef, reportPlayhead, pictureSec]);

  // Effects and film layers follow the shot clock. Only the picture is retimed or reversed. A playing clip runs on from
  // its opening picture. At rest, the clock is at the first film frame that shows the picture on screen.
  const frameOnScreen = Math.floor(currentTime * fps + 0.01);
  const sourceSec = reverse ? cutOut - currentTime
    : playing ? currentTime - pictureSec(0, { moving: true })
      : (frameOnScreen - Math.round(cutIn * fps)) / fps;
  const sourceTime = Math.max(0, sourceSec / rate);
  const cutTime = heldTime ?? (take?.video ? sourceTime : currentTime);
  const pictureStyle = showCut ? pictureCropStyle(crop, mirror, cutTime / shotSec) : undefined;
  const showAudio = take?.video && Boolean(cutAudio);
  const listen = playing && showCut && showAudio && cutAudio.enabled && duration != null && (reverse || !waiting);
  const stopAudio = listen ? cutAudio.stop : null;
  const playAudio = listen ? cutAudio.playAt : null;
  useLayoutEffect(() => {
    if (stopAudio) return () => stopAudio();
  }, [stopAudio, src]);
  useLayoutEffect(() => { playAudio?.(cutTime); }, [playAudio, cutTime]);

  const effects = glitchDraft?.glitches ?? glitches;
  const scenes = useMemo(() => effects?.length && shotSec > 0
    ? [{ sceneId: 'cut', startSec: 0, endSec: shotSec, glitches: effects, crop, mirror }] : null, [effects, shotSec, crop, mirror]);
  // Rest on the picture `sec` into the shot. Past the footage the last frame stays, and the shot's own clock goes on.
  const cueCut = useCallback((sec) => {
    if (!take?.video) { setCurrentTime(sec); return; }
    const video = videoRef.current;
    if (!video || video.readyState < 1) return;
    // Slowed down, one picture lasts several film frames, so the clock keeps the one that was asked for.
    setHeldTime(!reverse || sec > (cutOut - cutIn) / rate ? sec : null);
    const t = reverse ? clamp(cutOut - sec * rate, cutIn, cutOut) : pictureSec(sec);
    if (Math.abs(video.currentTime - t) < 0.002) return;
    video.currentTime = t;
    reportPlayhead(t);
  }, [take?.video, videoRef, reverse, cutIn, cutOut, rate, reportPlayhead, pictureSec]);
  const cueEffect = useCallback((effect, time) => {
    const cue = glitchPreviewTime(effect, time, 0, shotSec, fps);
    if (cue != null) cueCut(cue);
  }, [shotSec, fps, cueCut]);
  useEffect(() => {
    if (showCut && previewEffects && !playing && glitchDraft) cueEffect(glitchDraft.glitches[glitchDraft.index], cutTime);
  }, [showCut, previewEffects, playing, glitchDraft, cutTime, cueEffect]);

  const jumpToEffect = (event) => {
    setPlaying(false);
    setPreviewEffects(true);
    // Ask for the first affected frame, even when paused inside a repeat.
    cueEffect(effects[Number(event.target.value)], -1);
  };

  // Apply playbackRate and volume whenever they change.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !take?.video) return;
    if (Number.isFinite(rate) && video.playbackRate !== rate) video.playbackRate = rate;
    const level = Math.max(0, clipVolume ?? 0);
    setMediaLevel(video, level);
    video.muted = level <= 0 || (showCut && clipMuted);
    return () => releaseMediaLevel(video);
  }, [take?.video, rate, clipVolume, clipMuted, showCut, videoRef, src]);

  // Follow native playback until a held tail. Reverse and held frames need their own elapsed time.
  useEffect(() => {
    const video = videoRef.current;
    if (!take?.video || !video || mode !== 'cut' || !playing || duration == null) return undefined;
    let raf;
    let lastTs = performance.now();
    const stopPoint = Math.max(cutIn, Math.min(duration - 0.001, cutOut));
    const span = Math.max(0, cutOut - cutIn) / rate;
    const length = holdLastFrame ? shotSec : span;
    const opening = reverse ? stopPoint : pictureSec(0, { moving: true });
    let elapsed = (reverse ? cutOut - video.currentTime : video.currentTime - opening) / rate;
    // From rest on the opening picture, the shot and its sound play from the very start.
    const fromTop = elapsed * rate < (reverse ? 0 : 1 / fps);
    const start = () => {
      elapsed = 0;
      video.currentTime = opening;
      reportPlayhead(video.currentTime);
    };
    const play = () => video.play().catch((err) => {
      if (err.name !== 'AbortError') setPlaying(false);
    });
    setHeldTime(null);
    if (fromTop || elapsed >= span - 0.005) start();
    if (reverse) video.pause();
    else {
      video.playbackRate = rate;
      play();
    }
    const tick = (now) => {
      if (reverse || elapsed >= span) elapsed += Math.max(0, now - lastTs) / 1000;
      else elapsed = video.ended || video.currentTime >= duration ? span : (video.currentTime - opening) / rate;
      lastTs = now;
      if (elapsed >= length - 0.005) {
        if (!loop) {
          if (reverse) video.currentTime = cutIn;
          reportPlayhead(video.currentTime);
          setPlaying(false);
          return;
        }
        setHeldTime(null);
        start();
        if (!reverse && video.paused) play();
      } else {
        if (elapsed >= span) setHeldTime(elapsed);
        if (reverse) {
          const target = clamp(cutOut - elapsed * rate, cutIn, stopPoint);
          // Let each seek land while the audio and effects clock continues forward.
          if (!video.seeking && Math.abs(video.currentTime - target) > 0.001) video.currentTime = target;
          reportPlayhead(target);
        } else reportPlayhead(video.currentTime);
      }
      raf = requestAnimationFrame(tick);
    };
    // Background tabs suspend animation frames, but their audio can continue past the cut.
    const onVisibility = () => { if (document.hidden) setPlaying(false); };
    document.addEventListener('visibilitychange', onVisibility);
    raf = requestAnimationFrame(tick);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      cancelAnimationFrame(raf);
      video.pause();
    };
  }, [take?.video, mode, playing, reverse, loop, cutIn, cutOut, duration, rate, videoRef, reportPlayhead, holdLastFrame, shotSec, pictureSec, fps]);

  // A still has no clock of its own, and only a moving crop gives it something to play.
  const stillMoves = Boolean(take) && !take.video && isMovingCrop(crop);
  useEffect(() => {
    if (!playing || take?.video) return undefined;
    if (!stillMoves) { setPlaying(false); return undefined; }
    let raf;
    let last = performance.now();
    let at = currentTime < shotSec - 1 / fps ? currentTime : 0;
    const tick = (now) => {
      at += Math.max(0, now - last) / 1000;
      last = now;
      if (at >= shotSec && !loop) { setCurrentTime(shotSec - 1 / fps); setPlaying(false); return; }
      at %= shotSec;
      setCurrentTime(at);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, take?.video, stillMoves, loop, shotSec, fps]);

  const togglePlay = () => {
    if (stillMoves) { setPlaying((was) => !was); return; }
    const video = videoRef.current;
    if (!video) return;
    if (mode === 'source') {
      if (video.paused) video.play?.().catch(() => {});
      else video.pause?.();
      return;
    }
    setPlaying((was) => !was);
  };
  if (playRef) playRef.current = togglePlay;

  // What the controls under the picture can do with it. A change to one end of a move shows that end.
  const cutPlayer = {
    cueEdge: (edge) => { setPlaying(false); cueCut(edge === 'start' ? 0 : Math.max(0, shotSec - 1 / fps)); },
    playing,
    playStill: stillMoves ? togglePlay : null,
  };

  const stepFrame = (delta) => {
    const video = videoRef.current;
    if (!video) return;
    setPlaying(false);
    video.pause?.();
    const maxSec = duration != null ? Math.max(0, duration - 0.001) : Infinity;
    const base = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const next = clamp(base + delta / fps, 0, maxSec);
    setHeldTime(null);
    video.currentTime = next;
    reportPlayhead(next);
  };

  const jumpToIn = () => {
    const video = videoRef.current;
    if (!video) return;
    setPlaying(false);
    video.pause?.();
    const maxSec = duration != null ? Math.max(0, duration - 0.001) : Infinity;
    const forwardCut = mode === 'cut' && !reverse;
    // Full source shows the start frame itself. A sped-up cut opens a little after it.
    const rawTarget = mode === 'cut' && reverse ? (duration != null ? cutOut : cutIn)
      : Math.max(cutIn, pictureSec(0, { speed: forwardCut ? speedFps : 0 }));
    const target = clamp(Number.isFinite(rawTarget) ? rawTarget : 0, 0, maxSec);
    setHeldTime(forwardCut ? 0 : null);
    video.currentTime = target;
    reportPlayhead(target);
  };

  const switchMode = (nextMode) => {
    setPlaying(false);
    videoRef.current?.pause?.();
    setMode(nextMode);
  };

  return (
    <div className="min-w-0 space-y-2">
      {take?.video && (
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div role="group" aria-label="Preview mode" className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              aria-pressed={mode === 'cut'}
              className={`port-studio-btn ${mode === 'cut' ? 'port-studio-btn-primary' : ''}`}
              onClick={() => switchMode('cut')}
            >
              <Film size={12} aria-hidden="true" /> Cut window
            </button>
            <button
              type="button"
              aria-pressed={mode === 'source'}
              className={`port-studio-btn ${mode === 'source' ? 'port-studio-btn-primary' : ''}`}
              onClick={() => switchMode('source')}
            >
              <Video size={12} aria-hidden="true" /> Full source
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {mode === 'cut' && (
              <button type="button" className="port-studio-btn" onClick={togglePlay}>
                {playing ? <Pause size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
                {playing ? 'Pause' : 'Play cut'}
              </button>
            )}
            <button type="button" className="port-studio-btn px-1.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11" aria-label="Previous preview frame" onClick={() => stepFrame(-1)}>
              <ChevronLeft size={13} aria-hidden="true" />
            </button>
            <button type="button" className="port-studio-btn px-1.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11" aria-label="Next preview frame" onClick={() => stepFrame(1)}>
              <ChevronRight size={13} aria-hidden="true" />
            </button>
            <button type="button" className="port-studio-btn px-1.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11" aria-label="Go to clip start" title="Jump to clip start" onClick={jumpToIn}>
              <SkipBack size={12} aria-hidden="true" />
            </button>
            {mode === 'cut' && (
              <button
                type="button"
                aria-pressed={loop}
                className={`port-studio-btn px-1.5 ${loop ? 'port-studio-btn-primary' : ''}`}
                title="Loop cut window"
                onClick={() => setLoop((on) => !on)}
              >
                <Repeat size={12} aria-hidden="true" /> Loop
              </button>
            )}
            <span className="ml-1 font-mono text-[11px] tabular-nums text-port-text-muted">
              {formatTimecode(frameOnScreen / fps)}
            </span>
          </div>
        </div>
      )}

      <div
        ref={figureRef}
        style={{ aspectRatio: ratio, maxWidth: `calc(var(--preview-height) * ${ratio})`, maxHeight: 'var(--preview-height)' }}
        className={`relative mx-auto grid min-w-0 grid-cols-1 grid-rows-1 place-items-center overflow-hidden rounded-lg bg-black text-port-text-muted ${compactPreview
          ? '[--preview-height:28dvh] @3xl:[--preview-height:50dvh]' : '[--preview-height:50dvh]'}`}
      >
        {!take || !src ? (
          <p className="port-media-overlay-strong rounded p-2 text-sm">{emptyMessage}</p>
        ) : failedSrc === src ? (
          <span role="status" className="text-xs text-port-warning">Media unavailable</span>
        ) : !take.video ? (
          <img
            src={src}
            alt={take.name}
            loading="eager"
            onLoad={({ currentTarget: img }) => { if (img.naturalHeight) setSource(sourceSize(src, img.naturalWidth, img.naturalHeight)); }}
            style={pictureStyle}
            className="h-full w-full object-contain"
            onError={() => setFailedSrc(src)}
          />
        ) : (
          <CaptionedVideo
            key={src}
            ref={videoRef}
            data-ready="true"
            src={src}
            captionSrc={take.captionSrc || undefined}
            cues={Array.isArray(take.captionCues) ? take.captionCues : undefined}
            controls={mode === 'source'}
            playsInline
            preload="metadata"
            aria-label={take.name}
            style={pictureStyle}
            className="h-full w-full object-contain"
            onLoadedMetadata={(event) => {
              const { videoWidth, videoHeight } = event.currentTarget;
              if (videoHeight) setSource(sourceSize(src, videoWidth, videoHeight));
              const sec = event.currentTarget.duration;
              const finite = Number.isFinite(sec) && sec > 0 ? sec : null;
              setDuration(finite);
              if (finite != null) onDuration?.(src, finite);
              if (mode === 'cut' && cutIn > 0 && finite != null) {
                const start = Math.min(reverse ? cutIn : pictureSec(0), Math.max(0, finite - 0.001));
                event.currentTarget.currentTime = start;
                reportPlayhead(start);
              }
            }}
            onTimeUpdate={(event) => {
              if (mode === 'source') reportPlayhead(event.currentTarget.currentTime);
            }}
            onSeeked={(event) => {
              if (!reverse || !playing) reportPlayhead(event.currentTarget.currentTime);
            }}
            onWaiting={() => setWaiting(true)}
            onPlaying={() => setWaiting(false)}
            onError={() => { setPlaying(false); setFailedSrc(src); }}
          />
        )}
        {showCut && previewEffects && scenes && src && failedSrc !== src && (
          <TransitionGlitch key={`effects:${src}`} scenes={scenes} time={cutTime} endSec={shotSec} fps={fps} figureRef={figureRef} />
        )}
        {showCut && take?.video && reverse && (
          <span className="port-media-overlay-strong pointer-events-none absolute left-2 top-2 rounded px-1.5 py-0.5 text-[10px]">
            Reversed
          </span>
        )}
      </div>

      {showCut && src && failedSrc !== src && (cutControls || scenes || showAudio) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {cutControls?.(source?.src === src ? source : null, cutPlayer)}
          {(scenes || showAudio) && (
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
              {showAudio && (
                <label htmlFor={`${previewId}-audio`} className="inline-flex min-h-7 items-center gap-1.5 pointer-coarse:min-h-11"
                  title="Play the timeline audio layers for this shot">
                  <input id={`${previewId}-audio`} type="checkbox" checked={cutAudio.enabled} onChange={event => cutAudio.setEnabled(event.target.checked)} />
                  Film audio
                </label>
              )}
              {scenes && <label htmlFor={previewId} className="inline-flex min-h-7 items-center gap-1.5 pointer-coarse:min-h-11">
                <input id={previewId} type="checkbox" checked={previewEffects} onChange={event => setPreviewEffects(event.target.checked)} />
                Preview effects
              </label>}
              {scenes && effects.some(timedEffect) && (
                <select aria-label="Jump to effect" value="" onChange={jumpToEffect} disabled={take?.video && duration == null}
                  className="min-h-7 min-w-0 max-w-full rounded border border-port-border bg-port-bg px-1.5 pointer-coarse:min-h-11">
                  <option value="" disabled>Jump to effect</option>
                  {effects.map((effect, index) => timedEffect(effect) && (
                    <option key={index} value={index}>{index + 1} · {shotEffectLabel(effect.style)} · {effect.atSec.toFixed(2)} s</option>
                  ))}
                </select>
              )}
            </div>
          )}
        </div>
      )}

      {!showCut && scenes && <p className="text-xs text-port-text-muted">Switch to Cut window to preview in-shot effects.</p>}

      {audition && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-port-accent/40 bg-port-accent/10 px-2.5 py-1.5 text-xs"
        >
          <span className="min-w-0 truncate">
            Previewing <strong>{audition.previewName}</strong>
            {audition.activeName ? ` · In cut: ${audition.activeName}` : ''}
          </span>
          {audition.onBackToActive && (
            <button type="button" className="port-studio-btn shrink-0" onClick={audition.onBackToActive}>
              Back to cut take
            </button>
          )}
        </div>
      )}
    </div>
  );
}
