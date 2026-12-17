import { useCallback, useEffect, useRef, useState } from 'react';
import { timelineShotAt } from '../../lib/musicVideoTimeline.js';

// Elapsed editorial time keeps advancing over missing footage and short takes.
// A narration recording and the current picture both follow that clock.
export default function useFilmPlayback(plan, shotId) {
  const { scenes, duration } = plan;
  const start = scenes.find(scene => scene.sceneId === shotId)?.startSec ?? 0;
  const [position, setPosition] = useState({ t: start, playing: false });
  const [error, setError] = useState('');
  const clock = useRef({ t: start, since: null });
  const voice = useRef(null);
  const video = useRef(null);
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
      if (!next.playing || !shot) preview(duration);
      else if (next.t >= shot.endSec || Math.floor(next.t) !== Math.floor(position.t)) setPosition(next);
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [position, read, preview, duration, shot]);

  const sync = useCallback((media, offset) => {
    if (!media?.readyState) return;
    const { t, playing } = read();
    const time = Math.max(0, t - offset);
    // MediaRecorder WebM and streaming takes can report a NaN/Infinity duration.
    const finiteDuration = Number.isFinite(media.duration) && media.duration > 0;
    const target = finiteDuration ? Math.min(media.duration, time) : time;
    if (Number.isFinite(target) && Math.abs(media.currentTime - target) > (playing ? 0.15 : 0.001)) media.currentTime = target;
    if (!playing || (finiteDuration && time >= media.duration)) media.pause();
    else if (media.paused) media.play().catch(err => {
      if (media.isConnected && err.name !== 'AbortError') {
        preview(read().t);
        setError('Playback failed. Check the local media file and try again.');
      }
    });
  }, [preview, read]);
  useEffect(() => {
    sync(voice.current, 0);
    if (shot) sync(video.current, shot.startSec);
  }, [position, shot, sync]);
  return { read, preview, shot, position, voice, video, sync, error, setError };
}
