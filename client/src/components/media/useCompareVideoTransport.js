import { useCallback, useEffect, useRef, useState } from 'react';

const atEnd = (video) => video.currentTime >= video.duration - 0.05;

/**
 * One transport (play, scrub, mute) over two <video> elements. The longer video is the clock: the
 * scrubber follows it to its end, and a shorter one rests on its last frame meanwhile. Play, pause
 * and seek fan out to both so they stay in step. `enabled` turns true once both elements are
 * mounted; it stays false for an image compare.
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
    const mounted = videos.current.filter(Boolean);
    if (!enabled || !mounted.length) return undefined;
    const measure = () => {
      const lengths = mounted.map((video) => video.duration).filter(Number.isFinite);
      setDuration(lengths.length ? Math.max(...lengths) : 0);
    };
    const onTime = () => setTime(Math.max(...mounted.map((video) => video.currentTime)));
    const onEnded = () => { if (mounted.every((video) => video.ended)) setPlaying(false); };
    const listeners = Object.entries({ loadedmetadata: measure, timeupdate: onTime, ended: onEnded });
    for (const video of mounted) for (const [event, listener] of listeners) video.addEventListener(event, listener);
    measure();
    return () => {
      for (const video of mounted) for (const [event, listener] of listeners) video.removeEventListener(event, listener);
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
    if (duration && targets.every((video) => atEnd(video))) seek(0);
    // `play()` starts a finished video over, which would put the shorter one out of step with the other.
    const unfinished = targets.filter((video) => !atEnd(video));
    // A rejected play (missing or unreadable file) leaves the transport paused.
    Promise.all(unfinished.map((video) => video.play())).then(() => setPlaying(true), () => {
      for (const video of targets) video.pause();
      setPlaying(false);
    });
  }, [playing, duration, seek]);

  const toggleMute = useCallback(() => {
    // Only the first video is audible (the dialog keeps the other muted), so soundtracks never overlap.
    setMuted((current) => !current);
  }, []);

  return { videoRef, playing, muted, time, duration, seek, toggle, toggleMute };
}
