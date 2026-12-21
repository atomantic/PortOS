import { useCallback, useEffect, useRef, useState } from 'react';
import { timelineShotAt } from '../../lib/musicVideoTimeline.js';
import { soundtrackTrackKey } from '../../lib/filmScript.js';

// Elapsed editorial time keeps advancing over missing footage and short takes.
// Narration, the saved soundtrack and the current picture all follow that clock.
const NO_TRACKS = [];
const NO_STARTS = {};

// With `loopShot`, playback reaching the current shot's cut starts that shot again.
export default function useFilmPlayback(plan, shotId, soundtrack = NO_TRACKS, loopShot = false, clipStarts = NO_STARTS, stopAt = null) {
  const { scenes, duration } = plan;
  const start = scenes.find(scene => scene.sceneId === shotId)?.startSec ?? 0;
  const [position, setPosition] = useState({ t: start, playing: false });
  const [error, setError] = useState('');
  const clock = useRef({ t: start, since: null });
  const voice = useRef(null);
  const video = useRef(null);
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
    const { t, since } = clock.current;
    const time = since == null ? t : t + (performance.now() - since) / 1000;
    return { t: Math.min(time, duration), playing: since != null && time < duration };
  }, [duration]);

  const preview = useCallback((time, playing = false) => {
    const t = playing && time >= duration ? 0 : Math.min(duration, time);
    clock.current = { t, since: playing ? performance.now() : null };
    setPosition({ t, playing });
    setError('');
  }, [duration]);
  useEffect(() => { preview(start); }, [preview, start]);

  const shot = timelineShotAt(scenes, position.t);
  useEffect(() => {
    if (!position.playing) return undefined;
    let frame;
    const tick = () => {
      const next = read();
      if (stopAt !== null && next.t >= stopAt) preview(stopAt);
      else if (loopShot && shot && next.t >= shot.endSec - 1e-3) preview(shot.startSec, true);
      else if (!next.playing || !shot) preview(duration);
      else if (next.t >= shot.endSec || Math.floor(next.t) !== Math.floor(position.t)
        // A track starting or stopping between whole seconds must do so on time.
        || soundtrack.some(({ offsetSec, stopSec = null }) => (position.t < offsetSec && next.t >= offsetSec)
          || (stopSec !== null && position.t < stopSec && next.t >= stopSec))) setPosition(next);
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [position, read, preview, duration, shot, soundtrack, loopShot, stopAt]);

  const sync = useCallback((media, offset, onFail, stopAt = null) => {
    if (!media?.readyState) return;
    const { t, playing } = read();
    const at = t - offset;
    const time = Math.max(0, at);
    // MediaRecorder WebM and streaming takes can report a NaN/Infinity duration.
    const finiteDuration = Number.isFinite(media.duration) && media.duration > 0;
    const target = finiteDuration ? Math.min(media.duration, time) : time;
    if (Number.isFinite(target) && Math.abs(media.currentTime - target) > (playing ? 0.15 : 0.001)) media.currentTime = target;
    // Silent before its start offset and after a short recording ends.
    if (!playing || at < 0 || (finiteDuration && at >= media.duration) || (stopAt !== null && t >= stopAt)) media.pause();
    else if (media.paused) media.play().catch(err => {
      if (!media.isConnected || err.name === 'AbortError') return;
      if (onFail) return onFail();
      preview(read().t);
      setError('Playback failed. Check the local media file and try again.');
    });
  }, [preview, read]);
  const syncTrack = useCallback((media, { filename, offsetSec, stopSec = null }) => {
    sync(media, offsetSec, () => failTrack(filename), stopSec);
  }, [sync, failTrack]);
  useEffect(() => {
    sync(voice.current, 0);
    // A clip starting at `clipStartSec` reads that far into the file when the shot begins.
    if (shot) sync(video.current, shot.startSec - (clipStarts[shot.sceneId] ?? 0));
    for (const track of soundtrack) syncTrack(trackMedia.current.get(soundtrackTrackKey(track)), track);
  }, [position, shot, sync, soundtrack, syncTrack, clipStarts]);
  return { read, preview, clipStarts, shot, position, voice, video, sync, error, setError, trackMedia, trackErrors, failTrack, clearTrackError, syncTrack };
}
