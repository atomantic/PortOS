import { useEffect, useRef, useState } from 'react';
import { formatTimecode } from '../../../lib/formatters.js';

const clamp = (time, start, end) => Math.max(start, Math.min(end, time));

export function useFilmCompareClock(shot, previous, next) {
  const [handles, setHandles] = useState(0);
  const [position, setPosition] = useState({ time: shot.startSec, playing: false });
  const start = Math.max(previous?.startSec ?? shot.startSec, shot.startSec - handles);
  const end = Math.min(next?.endSec ?? shot.endSec, shot.endSec + handles);
  const time = clamp(position.time, start, end);
  const playing = position.playing && time < end;
  const anchor = useRef(null);
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) setPosition(current => ({ ...current, playing: false }));
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  useEffect(() => {
    if (!playing) return undefined;
    const { origin, from } = anchor.current;
    let frame;
    const tick = () => {
      const at = Math.min(end, from + (performance.now() - origin) / 1000);
      setPosition({ time: at, playing: at < end });
      if (at < end) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
    // The origin belongs to this play gesture; advancing frames must not restart it.
  }, [playing, start, end]);
  return {
    start, end, time, playing, handles,
    seek: (at) => setPosition({ time: clamp(at, start, end), playing: false }),
    toggle: () => {
      const from = time >= end ? start : time;
      anchor.current = { origin: performance.now(), from };
      setPosition({ time: from, playing: !playing });
    },
    changeHandles: (value) => {
      setHandles(value);
      setPosition({ time: Math.max(previous?.startSec ?? shot.startSec, shot.startSec - value), playing: false });
    },
  };
}

export function FilmCompareTransport({ clock, sound, onSound }) {
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Compare playback">
      <button type="button" className="port-btn port-btn-secondary" onClick={clock.toggle}>{clock.playing ? 'Pause' : 'Play'}</button>
      <label className="flex min-w-0 flex-1 items-center gap-2 text-xs">
        Film time
        <input type="range" min={clock.start} max={clock.end} step="any" aria-label="Film time" value={clock.time}
          onChange={event => clock.seek(event.currentTarget.valueAsNumber)} className="min-w-0 flex-1" />
        <span className="tabular-nums">{formatTimecode(clock.time)}</span>
      </label>
      <label className="flex items-center gap-2 text-xs">
        Handles
        <select className="rounded border border-port-border bg-port-bg p-1" value={clock.handles}
          onChange={event => clock.changeHandles(Number(event.currentTarget.value))}>
          <option value={0}>Off</option><option value={0.75}>0.75 s</option><option value={1.5}>1.5 s</option>
        </select>
      </label>
      <label className="flex items-center gap-2 text-xs">
        Sound
        <select className="rounded border border-port-border bg-port-bg p-1" value={sound} onChange={event => onSound(event.currentTarget.value)}>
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
  return message && <div className="absolute inset-0 flex items-center justify-center bg-black p-2 text-center text-xs text-white">{message}</div>;
}

export function FilmCompareVideo({ shot, settings, clock, muted, onDuration, ...props }) {
  const ref = useRef(null);
  const [duration, setDuration] = useState(null);
  const [playFailed, setPlayFailed] = useState(false);
  const offset = settings?.clipStartSec ?? 0;
  const outsideCut = cutMessage(shot, clock);
  const local = offset + clamp(clock.time, shot.startSec, shot.endSec - 0.001) - shot.startSec;
  const exhausted = duration !== null && local >= duration;
  const gap = duration !== null && (offset >= duration || exhausted && !settings?.holdLastFrame);
  const running = clock.playing && !outsideCut && !exhausted && !playFailed && !document.hidden;
  const sync = () => {
    const video = ref.current;
    if (!video || !video.readyState) return;
    // Seek inside the last frame, and never let an inactive pane run past its cut.
    const target = duration === null ? local : Math.min(local, Math.max(0, duration - 0.001));
    if (Math.abs(video.currentTime - target) > (running && !video.paused ? 0.12 : 0.001)) video.currentTime = target;
    if (!running) {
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
    };
  }, []);
  const message = outsideCut || (gap ? 'Coverage gap · no source frame' : playFailed ? 'Playback failed · pause and retry' : null);
  const measure = event => {
    const sec = event.currentTarget.duration;
    const finite = Number.isFinite(sec) && sec > 0 ? sec : null;
    setDuration(finite);
    onDuration?.(props.src, finite);
  };
  return (
    <>
      <video {...props} ref={ref} muted={muted} playsInline preload="auto"
        onLoadedMetadata={measure} onDurationChange={measure} onLoadedData={sync}>
        <track kind="captions" />
      </video>
      <FilmCompareCutStatus shot={shot} clock={clock} message={message} />
    </>
  );
}

