import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { timelineShotAt } from '../../lib/musicVideoTimeline.js';
import { soundtrackTrackKey } from '../../lib/filmScript.js';
import { CLIP_TIMING_FPS, clipSpeedRate } from '../../lib/musicVideoLayers.js';
import { prepareMediaMix, setMediaFade } from '../../lib/mediaLevel.js';
import { filmSourceFrameSec } from '../../../../server/lib/film/retime/shotSourceWindow.js';
import { cueFadeLevel } from '../../../../server/lib/film/soundtrack/cues.js';

// Elapsed editorial time keeps advancing over missing footage and short takes.
// Narration, the saved soundtrack and the current picture follow one clock,
// but a loading/seek stall must not spend editorial time.
const NO_TRACKS = [];
const NO_STARTS = {};
const NO_FINISH = {};

// HAVE_FUTURE_DATA (3) is the minimum to advance a forward-playing element.
// Missing, muted audio, failed and intentionally exhausted media are not stalls.
function needsBuffer(media, at, stop, t) {
  if (!media || media.error || at < 0 || (stop != null && t >= stop) || (media.ended && !media.seeking)) return false;
  if (Number.isFinite(media.duration) && media.duration > 0 && at >= media.duration) return false;
  return media.seeking || media.readyState < 3;
}

// Preload and playback must agree on the last frame inside the trimmed source.
export function reverseCueSec(start, length, rate, duration) {
  const out = start + length * rate;
  const end = Number.isFinite(duration) && duration > 0 ? Math.min(duration, out) : out;
  return Math.max(start, end - 0.001);
}

// With `loopShot`, playback reaching the current shot's cut starts that shot again.
// Microphone capture must retain real elapsed time: pausing its picture clock
// would misalign the continuously recorded audio with the timeline.
export default function useFilmPlayback(plan, shotId, soundtrack = NO_TRACKS, loopShot = false, clipStarts = NO_STARTS, stopAt = null, clipFinishes = NO_FINISH, realtimeCapture = false) {
  const { scenes, duration } = plan;
  const start = scenes.find(scene => scene.sceneId === shotId)?.startSec ?? 0;
  const [position, setPosition] = useState({ t: start, playing: false });
  const [error, setError] = useState('');
  const clock = useRef({ t: start, since: null });
  const voice = useRef(null);
  const video = useRef(null);
  const still = useRef(null);
  // The shot editor borrows the mounted mix while the Stage stays parked.
  const cutClock = useRef(null);
  const [filmAudio, setFilmAudio] = useState(true);
  // Soundtrack <audio> elements by track key (a cue's id, else its role). A broken one is reported on its own
  // track and never stops the others.
  const trackMedia = useRef(new Map());
  const [trackErrors, setTrackErrors] = useState({});
  const failTrack = useCallback((filename) => setTrackErrors((prev) => ({ ...prev, [filename]: true })), []);
  // A file that loads after a failure (transient error, restored file) is no longer missing.
  const clearTrackError = useCallback((filename) => setTrackErrors((prev) => {
    if (!prev[filename]) return prev;
    const { [filename]: _cleared, ...rest } = prev;
    return rest;
  }), []);
  const read = useCallback(() => {
    const { t, since, buffering } = clock.current;
    const time = since == null ? t : t + (performance.now() - since) / 1000;
    return { t: Math.min(time, duration), playing: (since != null || buffering === true) && time < duration };
  }, [duration]);

  // The stretches `playRanges` still has to play; any other seek, play or pause drops them.
  const queue = useRef([]);
  const move = useCallback((time, playing) => {
    if (playing && trackMedia.current.size) prepareMediaMix();
    const t = playing && time >= duration ? 0 : Math.min(duration, time);
    clock.current = { t, since: playing ? performance.now() : null };
    setPosition({ t, playing });
    setError('');
  }, [duration]);
  const preview = useCallback((time, playing = false) => {
    queue.current = [];
    move(time, playing);
  }, [move]);
  // Plays each `{ startSec, endSec }` in turn, then stops at the last one's end.
  const playRanges = useCallback((ranges) => {
    if (!ranges.length) return;
    queue.current = [...ranges];
    move(ranges[0].startSec, true);
  }, [move]);
  useEffect(() => { preview(start); }, [preview, start]);

  const shot = timelineShotAt(scenes, position.t);
  const upcoming = shot ? scenes[scenes.indexOf(shot) + 1] : null;
  // The Stage mounts at most the active take and one upcoming take. Only the
  // active, visible picture and audible cues at this playhead can hold the clock.
  const waitingAt = useCallback((t) => {
    const fin = clipFinishes[shot?.sceneId];
    const picture = video.current;
    const clipTarget = shot ? (clipStarts[shot.sceneId] ?? fin?.clipStartSec ?? 0)
      + Math.max(0, t - shot.startSec) * clipSpeedRate(fin ?? {}) : 0;
    const streams = [[picture, !!shot && !fin?.reverse && needsBuffer(picture, clipTarget, null, t)]];
    const narration = voice.current;
    streams.push([narration, !narration?.muted && needsBuffer(narration, t, null, t)]);
    for (const track of soundtrack) {
      const media = trackMedia.current.get(soundtrackTrackKey(track));
      streams.push([media, !media?.muted && !trackErrors[track.filename]
        && needsBuffer(media, t - track.offsetSec, track.stopSec, t)]);
    }
    const waiting = (still.current && !still.current.complete) || streams.some(([, blocked]) => blocked);
    if (waiting) {
      // A second stream can become ready before the remaining blocker. Keep
      // pausing ready streams until the whole cut can resume together.
      for (const [media, blocked] of streams) if (media && !blocked && !media.paused) media.pause();
    }
    return waiting;
  }, [shot, clipStarts, clipFinishes, soundtrack, trackErrors]);
  // A stopped cue fades out as it does in the export. Position state changes too rarely to draw the ramp.
  const fadeCue = useCallback((media, cue, t) => {
    if (media) setMediaFade(media, cueFadeLevel(cue, t, duration));
  }, [duration]);
  useEffect(() => {
    if (!position.playing) return undefined;
    let frame;
    const tick = () => {
      const next = read();
      for (const track of soundtrack) {
        if (track.stopSec != null) fadeCue(trackMedia.current.get(soundtrackTrackKey(track)), track, next.t);
      }
      const range = queue.current[0];
      if (range && next.t >= range.endSec - 1e-3) {
        queue.current.shift();
        if (queue.current.length) move(queue.current[0].startSec, true);
        else move(range.endSec, false);
      }
      else if (stopAt !== null && next.t >= stopAt) preview(stopAt);
      else if (loopShot && !range && shot && next.t >= shot.endSec - 1e-3) preview(shot.startSec, true);
      else if (!next.playing || !shot) preview(duration);
      else {
        if (!realtimeCapture && upcoming && next.t >= upcoming.startSec) {
          // Commit each new shot at its exact cut even after a slow display tick.
          clock.current = { t: upcoming.startSec, since: performance.now() };
          setPosition({ t: upcoming.startSec, playing: true });
        // Freeze all tracks while the selected cut is buffering. Leave the
        // transport in Play so Pause or seeking can still cancel the wait.
        } else if (!realtimeCapture && waitingAt(next.t)) {
          if (!clock.current.buffering) {
            clock.current = { t: next.t, since: null, buffering: true };
            setPosition({ ...next, buffering: true });
          } else frame = requestAnimationFrame(tick);
        } else if (clock.current.buffering) {
          clock.current = { t: next.t, since: performance.now() };
          setPosition(next);
        } else if (next.t >= shot.endSec || Math.floor(next.t) !== Math.floor(position.t)
          // A track starting or stopping between whole seconds must do so on time.
          || soundtrack.some(({ offsetSec, stopSec = null }) => (position.t < offsetSec && next.t >= offsetSec)
            || (stopSec !== null && position.t < stopSec && next.t >= stopSec))) setPosition(next);
        else frame = requestAnimationFrame(tick);
      }
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [position, read, preview, move, duration, shot, upcoming, soundtrack, loopShot, stopAt, waitingAt, realtimeCapture, fadeCue]);

  const sync = useCallback((media, offset, onFail, stopAt = null, timing = null) => {
    if (!media) return;
    if (media.error) {
      if (!media.paused) media.pause();
      return;
    }
    const cut = media === video.current ? null : cutClock.current;
    const { t, playing } = cut ?? read();
    const rate = timing ? clipSpeedRate(timing) : 1;
    const reversed = timing?.reverse === true;
    const finiteDuration = Number.isFinite(media.duration) && media.duration > 0;
    let at;
    let picture = null;
    if (timing && timing.shotStartSec != null) {
      const start = timing.clipStartSec ?? 0;
      const within = Math.max(0, t - timing.shotStartSec);
      if (reversed) {
        const cue = reverseCueSec(start, timing.shotEndSec - timing.shotStartSec, rate, media.duration);
        // Step once per film frame so the preloaded frame survives the first display tick.
        const elapsed = playing ? Math.floor(within * CLIP_TIMING_FPS) / CLIP_TIMING_FPS : within;
        at = Math.max(start, cue - elapsed * rate);
      } else {
        at = start + within * rate;
        const frameSec = (sec) => filmSourceFrameSec({ startSec: timing.shotStartSec, endSec: timing.shotEndSec }, timing, sec,
          { durationSec: media.duration, fps: CLIP_TIMING_FPS, playing });
        // A seek goes to the picture that the finished film shows now. A playing clip runs on from the one the shot
        // opened on, so its drift is counted from there.
        const target = frameSec(within);
        picture = { target, expected: playing ? frameSec(0) + within * rate : target };
      }
    } else {
      at = t - offset;
    }
    const time = Math.max(0, at);
    const outside = at < 0 || (finiteDuration && at >= media.duration) || (stopAt !== null && t >= stopAt);
    const inClip = picture !== null && !outside;
    const target = inClip ? picture.target : finiteDuration ? Math.min(media.duration, time) : time;
    const expected = inClip ? picture.expected : target;
    // Avoid seeking or starting the other cues on every frame of a shot preview.
    if (cut && (outside || media.muted || media.error)) {
      if (!media.paused) media.pause();
      return;
    }
    const buffering = !cut && clock.current.buffering === true;
    const blocked = needsBuffer(media, at, stopAt, t);
    const held = buffering && (!blocked || (media !== video.current && media.muted));
    // Don't seek healthy streams while waiting. Re-align once the shared
    // clock resumes instead of inducing new stalls in already buffered media.
    if (held) {
      if (!media.paused) media.pause();
      return;
    }
    if (Number.isFinite(rate) && media.playbackRate !== rate) media.playbackRate = rate;
    const precise = !playing || reversed || (cut && (cut.seek || media.paused));
    const tolerance = precise ? 0.001 : cut ? 1 / CLIP_TIMING_FPS : 0.15;
    // Replacing a pending seek can starve the decoder and leave the outgoing shot on screen.
    const decoding = media.seeking && (cut ? !cut.seek : playing);
    // A clip that has not reached its start yet would flash the footage before it, however short that is.
    const early = inClip && media.currentTime < (timing.clipStartSec ?? 0) - 0.001;
    const seek = media.readyState >= 1 && !decoding && Number.isFinite(target) && (early || Math.abs(media.currentTime - expected) > tolerance);
    if (seek) media.currentTime = target;
    // Browsers cannot natively play backwards, so reversed clips stay paused and are stepped on animation frames.
    // The stalled element may need an outstanding play request to load on
    // mobile. Pause the other streams; do not repeatedly replace its seek.
    // A clip can end just before the clock gets there. Playing it again would start it over.
    const ended = inClip && media.ended && !seek;
    if (!playing || reversed || outside || ended) media.pause();
    else if (media.paused) media.play().catch(err => {
      if (!media.isConnected || err.name === 'AbortError') return;
      if (onFail) return onFail();
      preview(read().t);
      setError('Playback failed. Check the local media file and try again.');
    });
  }, [preview, read]);
  const shotIdKey = shot?.sceneId ?? null;
  const shotStartSec = shot?.startSec ?? null;
  const shotEndSec = shot?.endSec ?? null;
  const shotClipStartSec = shotIdKey ? (clipStarts[shotIdKey] ?? clipFinishes[shotIdKey]?.clipStartSec ?? 0) : 0;
  const shotSpeedFps = shotIdKey ? (clipFinishes[shotIdKey]?.speedFps ?? 0) : 0;
  const shotReverse = shotIdKey ? clipFinishes[shotIdKey]?.reverse === true : false;
  const shotTiming = useMemo(() => (shotIdKey ? {
    clipStartSec: shotClipStartSec,
    speedFps: shotSpeedFps,
    reverse: shotReverse,
    shotStartSec,
    shotEndSec,
  } : null), [shotIdKey, shotClipStartSec, shotSpeedFps, shotReverse, shotStartSec, shotEndSec]);
  const syncTrack = useCallback((media, track) => {
    const { filename, offsetSec, stopSec = null } = track;
    // The shot editor's borrowed mix runs on its own clock.
    fadeCue(media, { ...track, stopSec }, (cutClock.current ?? read()).t);
    sync(media, offsetSec, () => failTrack(filename), stopSec);
  }, [sync, failTrack, fadeCue, read]);
  const syncAudio = useCallback((skip) => {
    sync(voice.current, 0);
    for (const track of soundtrack) {
      // A blocked cue should not retry play() on every frame. Loaded metadata clears its error.
      if (skip?.[track.filename]) continue;
      syncTrack(trackMedia.current.get(soundtrackTrackKey(track)), track);
    }
  }, [sync, syncTrack, soundtrack]);
  const stopCutAudio = useCallback(() => {
    if (!cutClock.current) return;
    cutClock.current = null;
    voice.current?.pause();
    for (const media of trackMedia.current.values()) if (!media.paused) media.pause();
  }, []);
  const playCutAudio = useCallback((within) => {
    const t = shotStartSec + within;
    if (shotStartSec == null || t >= shotEndSec) return stopCutAudio();
    if (!cutClock.current) prepareMediaMix();
    // Even a cut shorter than the usual drift tolerance must return to the exact in point.
    cutClock.current = { t, playing: true, seek: !cutClock.current || t < cutClock.current.t };
    syncAudio(trackErrors);
  }, [shotStartSec, shotEndSec, stopCutAudio, syncAudio, trackErrors]);
  const cutAudio = { enabled: filmAudio, setEnabled: setFilmAudio, playAt: playCutAudio, stop: stopCutAudio };
  useEffect(() => {
    if (!position.playing || !shotTiming?.reverse) return undefined;
    let raf;
    const stepReverse = () => {
      sync(video.current, 0, undefined, null, shotTiming);
      raf = requestAnimationFrame(stepReverse);
    };
    raf = requestAnimationFrame(stepReverse);
    return () => cancelAnimationFrame(raf);
  }, [position.playing, shotTiming, sync]);
  useEffect(() => {
    syncAudio(trackErrors);
    // A clip starting at `clipStartSec` reads that far into the file when the shot begins.
    if (shot) sync(video.current, shot.startSec - (clipStarts[shot.sceneId] ?? 0), undefined, null, shotTiming);
  }, [position, shot, sync, syncAudio, clipStarts, shotTiming, trackErrors]);
  return { read, preview, playRanges, clipStarts, shot, position, voice, video, still, sync, error, setError, trackMedia, trackErrors, failTrack, clearTrackError, syncTrack, cutAudio };
}
