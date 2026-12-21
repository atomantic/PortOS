import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * One transport (play, scrub, mute) over two <video> elements. The first video is the clock: its
 * `timeupdate` drives the scrubber, and play, pause and seek fan out to both so they stay in step.
 * `enabled=false` leaves the hook inert (image compare).
 */
export default function useCompareVideoTransport(enabled) {
  const videos = useRef([null, null]);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(true);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const refCallbacks = useRef([]);

  const videoRef = useCallback((index) => {
    refCallbacks.current[index] ||= (node) => { videos.current[index] = node; };
    return refCallbacks.current[index];
  }, []);

  useEffect(() => {
    const [clock] = videos.current;
    if (!enabled || !clock) return undefined;
    const measure = () => {
      const lengths = videos.current.map((video) => video?.duration).filter(Number.isFinite);
      setDuration(lengths.length ? Math.max(...lengths) : 0);
    };
    const onTime = () => setTime(clock.currentTime);
    const onEnded = () => {
      setPlaying(false);
      for (const video of videos.current) video?.pause();
    };
    clock.addEventListener('timeupdate', onTime);
    clock.addEventListener('ended', onEnded);
    const others = videos.current.filter(Boolean);
    for (const video of others) video.addEventListener('loadedmetadata', measure);
    measure();
    return () => {
      clock.removeEventListener('timeupdate', onTime);
      clock.removeEventListener('ended', onEnded);
      for (const video of others) video.removeEventListener('loadedmetadata', measure);
    };
  }, [enabled]);

  const seek = useCallback((seconds) => {
    for (const video of videos.current) if (video) video.currentTime = seconds;
    setTime(seconds);
  }, []);

  const toggle = useCallback(() => {
    const targets = videos.current.filter(Boolean);
    if (playing) {
      for (const video of targets) video.pause();
      setPlaying(false);
      return;
    }
    const [clock] = targets;
    if (clock && duration && clock.currentTime >= duration - 0.05) seek(0);
    // A rejected play (missing or unreadable file) leaves the transport paused.
    Promise.all(targets.map((video) => video.play())).then(() => setPlaying(true), () => {
      for (const video of targets) video.pause();
      setPlaying(false);
    });
  }, [playing, duration, seek]);

  const toggleMute = useCallback(() => {
    // Only the clock video is audible (the dialog keeps the other muted), so soundtracks never overlap.
    setMuted((current) => !current);
  }, []);

  return { videoRef, playing, muted, time, duration, seek, toggle, toggleMute };
}
