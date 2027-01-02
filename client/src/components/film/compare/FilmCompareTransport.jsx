import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { filmSourceFrameSec } from '../../../../../server/lib/film/retime/shotSourceWindow.js';
import { formatTimecode } from '../../../lib/formatters.js';
import { CLIP_TIMING_FPS, clipSpeedRate } from '../../../lib/musicVideoLayers.js';
import { CaptionedVideo } from '../../media/CaptionedMedia.jsx';

const clamp = (time, start, end) => Math.max(start, Math.min(end, time));

export function useFilmCompareClock(shot, previous, next) {
  const [handles, setHandles] = useState(0);
  const [position, setPosition] = useState({ time: shot.startSec, playing: false });
  const start = Math.max(previous?.startSec ?? shot.startSec, shot.startSec - handles);
  const end = Math.min(next?.endSec ?? shot.endSec, shot.endSec + handles);
  const time = clamp(position.time, start, end);
  const playing = position.playing && time < end;
  const blockers = useRef(new Set());
  const [waiting, setWaiting] = useState(false);
  const setMediaWaiting = useCallback((video, blocked) => {
    if (blocked) blockers.current.add(video);
    else blockers.current.delete(video);
    setWaiting(blockers.current.size > 0);
  }, []);
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) setPosition(current => ({ ...current, playing: false }));
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  useEffect(() => {
    if (!playing) return undefined;
    let last = performance.now();
    let frame;
    const tick = () => {
      const now = performance.now();
      const elapsed = (now - last) / 1000;
      last = now;
      // A cut can contain two independently buffering decoders. Neither may advance
      // the film clock until all active footage has a frame ready to play.
      if (!blockers.current.size) setPosition(current => {
        if (!current.playing) return current;
        const at = clamp(current.time + elapsed, start, end);
        return { time: at, playing: at < end };
      });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, start, end]);
  return {
    start, end, time, playing, handles, waiting, setMediaWaiting, sourceTime: position.sourceTime ?? null,
    seek: (at) => setPosition({ time: clamp(at, start, end), playing: false }),
    inspectSource: (at, sourceTime) => setPosition({ time: clamp(at, start, end), playing: false, sourceTime }),
    toggle: () => setPosition({ time: time >= end ? start : time, playing: !playing }),
    changeHandles: (value) => {
      setHandles(value);
      setPosition({ time: Math.max(previous?.startSec ?? shot.startSec, shot.startSec - value), playing: false });
    },
  };
}

export function FilmCompareTransport({ clock, sound, onSound }) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Compare playback">
      <button type="button" className="port-btn port-btn-secondary" onClick={clock.toggle}>{clock.playing ? 'Pause' : 'Play'}</button>
      {clock.playing && clock.waiting && <span role="status" className="text-xs text-port-text-muted">Buffering clips…</span>}
      <label htmlFor={id} className="flex min-w-0 flex-1 basis-52 items-center gap-2 text-xs">
        Film time
        <input id={id} type="range" min={clock.start} max={clock.end} step="any" aria-label="Film time" value={clock.time}
          onChange={event => clock.seek(event.currentTarget.valueAsNumber)} className="min-w-0 flex-1 pointer-coarse:h-11" />
        <span className="tabular-nums">{formatTimecode(clock.time)}</span>
      </label>
      <label htmlFor={id + '-handles'} className="flex items-center gap-2 text-xs">
        Handles
        <select id={id + '-handles'} className="rounded border border-port-border bg-port-bg p-1 pointer-coarse:min-h-11" value={clock.handles}
          onChange={event => clock.changeHandles(Number(event.currentTarget.value))}>
          <option value={0}>Off</option><option value={0.75}>0.75 s</option><option value={1.5}>1.5 s</option>
        </select>
      </label>
      <label htmlFor={id + '-sound'} className="flex items-center gap-2 text-xs">
        Sound
        <select id={id + '-sound'} className="rounded border border-port-border bg-port-bg p-1 pointer-coarse:min-h-11" value={sound} onChange={event => onSound(event.currentTarget.value)}>
          <option value="off">Off</option><option value="Left">Left take</option><option value="Right">Right take</option>
        </select>
      </label>
    </div>
  );
}

function cutMessage(shot, clock) {
  if (clock.time < shot.startSec) return 'Before cut';
  if (clock.time >= shot.endSec && !(clock.time === clock.end && clock.time === shot.endSec)) return 'After cut';
  return null;
}

export function FilmCompareCutStatus({ shot, clock, message = cutMessage(shot, clock) }) {
  return message && <div className="port-media-overlay-strong absolute inset-0 flex items-center justify-center p-2 text-center text-xs">{message}</div>;
}

export function FilmCompareVideo({ shot, settings, clock, muted, onDuration, sourceTime = null, ...props }) {
  const ref = useRef(null);
  const [duration, setDuration] = useState(null);
  const [playFailed, setPlayFailed] = useState(false);
  const offset = settings?.clipStartSec ?? 0;
  const rate = clipSpeedRate(settings);
  const reversed = settings?.reverse === true;
  const outsideCut = sourceTime === null ? cutMessage(shot, clock) : null;
  const elapsedSource = (clamp(clock.time, shot.startSec, shot.endSec - 0.001) - shot.startSec) * rate;
  const spanSourceEnd = offset + Math.max(0, (shot.endSec - shot.startSec) * rate);
  const local = sourceTime ?? (reversed
    ? Math.max(offset, (duration !== null ? Math.min(duration - 0.001, spanSourceEnd) : spanSourceEnd) - elapsedSource)
    : offset + elapsedSource);
  const exhausted = duration !== null && (reversed ? offset >= duration : local >= duration);
  // At rest, a forward take shows the picture that the finished film has at this time.
  const picture = clock.playing || reversed || exhausted || sourceTime !== null ? local
    : filmSourceFrameSec(shot, settings, elapsedSource / rate, { durationSec: duration, fps: CLIP_TIMING_FPS });
  const gap = sourceTime === null ? duration !== null && (offset >= duration || (!reversed && exhausted && !settings?.holdLastFrame)) : exhausted;
  const wantsPlayback = clock.playing && !outsideCut && !exhausted && !playFailed && !document.hidden;
  const { setMediaWaiting } = clock;
  const sync = () => {
    const video = ref.current;
    if (!video) return;
    if (video.playbackRate !== rate) video.playbackRate = rate;
    // Seek inside the last frame, and never let an inactive pane run past its cut.
    const target = duration === null ? picture : Math.min(picture, Math.max(0, duration - 0.001));
    if (video.readyState >= 1 && Math.abs(video.currentTime - target) > (wantsPlayback && !reversed && !video.paused ? 0.12 : 0.001)) video.currentTime = target;
    const blocked = wantsPlayback && !reversed && (video.readyState < 3 || video.seeking);
    setMediaWaiting(video, blocked);
    if (!wantsPlayback || reversed || blocked || clock.waiting) {
      if (!video.paused) video.pause();
    } else if (video.paused) {
      video.play().catch(error => {
        if (video.isConnected && error.name !== 'AbortError') setPlayFailed(true);
      });
    }
  };
  useEffect(sync);
  useEffect(() => {
    if (!clock.playing) setPlayFailed(false);
  }, [clock.playing]);
  useEffect(() => {
    const video = ref.current;
    const pause = () => { if (!video.paused) video.pause(); };
    // Background tabs can suspend animation frames while native video keeps playing.
    const onVisibility = () => { if (document.hidden) pause(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      pause();
      setMediaWaiting(video, false);
    };
  }, [setMediaWaiting]);
  const message = outsideCut || (gap ? 'Coverage gap · no source frame' : playFailed ? 'Playback failed · pause and retry' : null);
  const measure = event => {
    const sec = event.currentTarget.duration;
    const finite = Number.isFinite(sec) && sec > 0 ? sec : null;
    setDuration(finite);
    onDuration?.(props.src, finite);
  };
  return (
    <>
      <CaptionedVideo
        {...props}
        ref={ref}
        muted={muted}
        playsInline
        preload="auto"
        onLoadedMetadata={measure}
        onDurationChange={measure}
        onLoadedData={sync}
        onCanPlay={sync}
        onWaiting={sync}
        onSeeking={sync}
        onSeeked={sync}
      />
      <FilmCompareCutStatus shot={shot} clock={clock} message={message} />
    </>
  );
}

