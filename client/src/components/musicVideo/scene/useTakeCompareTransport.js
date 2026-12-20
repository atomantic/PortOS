import { useCallback, useEffect, useRef, useState } from 'react';
import useSoloPlayback from '../../../hooks/useSoloPlayback.js';
import { ANIMATIC_FPS, releaseVideo, useSongFrames } from '../animaticTiming.js';

export default function useTakeCompareTransport(cutStart, cutEnd) {
  const audioRef = useRef(null);
  const playRequested = useRef(false);
  const [duration, setDuration] = useState(null);
  const [time, setTime] = useState(cutStart);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState(null);
  const [handles, setHandles] = useState(0.75);
  const start = duration != null ? Math.min(duration, Math.max(0, cutStart - handles)) : 0;
  const end = duration != null ? Math.min(duration, cutEnd + handles) : 0;
  const ready = duration != null && cutStart < duration && cutEnd > cutStart && end > start;

  const solo = useSoloPlayback(() => {
    playRequested.current = false;
    audioRef.current?.pause();
  });
  const seek = useCallback((seconds) => {
    const audio = audioRef.current;
    if (!ready || !audio) return;
    const next = Math.max(start, Math.min(end, seconds));
    if (audio.currentTime !== next) audio.currentTime = next;
    setTime(next);
  }, [ready, start, end]);

  const play = () => {
    const audio = audioRef.current;
    setError(null);
    playRequested.current = true;
    audio.play().catch(() => {
      if (!audio.isConnected || !playRequested.current) return;
      playRequested.current = false;
      setError('Could not play the song. Try Play again.');
    });
  };

  const tick = useCallback((t) => {
    if (ready && audioRef.current?.paused === false && t >= end) seek(start);
    else setTime(t);
  }, [ready, seek, start, end]);
  useSongFrames(audioRef, tick);

  useEffect(() => {
    const audio = audioRef.current;
    return () => releaseVideo(audio);
  }, []);

  // A changed cut or handle size can leave a paused playhead outside the new window.
  useEffect(() => {
    const audio = audioRef.current;
    if (ready && (audio.currentTime < start || audio.currentTime > end)) seek(start);
    else if (!ready && !audio.paused) audio.pause();
  }, [ready, seek, start, end]);

  const toggle = () => {
    if (!ready) return;
    const audio = audioRef.current;
    if (playRequested.current) {
      playRequested.current = false;
      audio.pause();
      return;
    }
    if (audio.currentTime < start || audio.currentTime >= end) seek(start);
    play();
  };
  const step = (direction) => {
    if (!ready || !audioRef.current.paused) return;
    const frame = (audioRef.current.currentTime - cutStart) * ANIMATIC_FPS;
    // Media clocks quantize seeks to microseconds. Treat a rounded frame boundary
    // as that frame, so repeatedly stepping forward and back lands on the cut.
    const next = direction > 0 ? Math.floor(frame + 0.0001) + 1 : Math.ceil(frame - 0.0001) - 1;
    seek(cutStart + next / ANIMATIC_FPS);
  };

  const audioProps = {
    onLoadedMetadata: ({ currentTarget: audio }) => {
      if (!(Number.isFinite(audio.duration) && audio.duration > 0)) {
        setError('The song duration is unavailable.');
        return;
      }
      setDuration(audio.duration);
      audio.currentTime = Math.min(cutStart, audio.duration);
      setTime(audio.currentTime);
    },
    onPlay: () => { setPlaying(true); solo.started(); },
    onPause: ({ currentTarget: audio }) => {
      if (!audio.ended) playRequested.current = false;
      setPlaying(false);
      solo.stopped();
    },
    onEnded: () => {
      if (ready && playRequested.current) { seek(start); play(); }
    },
    onTimeUpdate: ({ currentTarget: audio }) => tick(audio.currentTime),
    onError: () => {
      playRequested.current = false;
      setPlaying(false);
      setDuration(null);
      setError('The song file could not be loaded.');
      solo.stopped();
    },
  };

  return { audioRef, audioProps, duration, time: ready ? time : cutStart, playing, ready, error, handles, setHandles, start, end, toggle, seek, step };
}
