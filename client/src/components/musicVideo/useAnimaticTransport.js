// One film playhead over the opening mix and the song, with song-relative events for the editor.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { filmScenes, filmTimeline } from '../../../../server/lib/musicVideo/filmTimeline.js';
import { mixMusicVideoColdOpenAudio, musicVideoColdOpenAudioUrl } from '../../services/apiMusicVideo.js';
import toast from '../ui/Toast';
import { useShotClock } from './animaticTiming.js';

// Round subtractions such as 5.1 - 5 to the browser's microsecond resolution
// so media truncation cannot push a seek back across a cut.
const mediaTime = seconds => Math.round(seconds * 1e6) / 1e6;

// Start the cached mix request ahead of the first gesture. An edit invalidates both the
// pending request and its media, without discarding the user's position in the opening.
function useOpeningMix({ projectId, scenes, seconds, audioRef, activeRef, pause, setTime }) {
  const mixing = useRef(null);
  const mixKey = useMemo(() => JSON.stringify(scenes), [scenes]);
  const prepare = useCallback(() => {
    if (mixing.current) return mixing.current;
    const request = mixMusicVideoColdOpenAudio(projectId, { silent: true })
      .then((mixed) => {
        const audio = audioRef.current;
        if (!audio || mixing.current !== request) return;
        if (!mixed?.name) throw new Error('The opening mix is unavailable');
        // Seeking is possible while ffmpeg is still working. Setting src resets the media clock.
        const at = audio.currentTime;
        audio.src = musicVideoColdOpenAudioUrl(projectId, mixed.name);
        if (at > 0) audio.currentTime = at;
      })
      .catch((err) => {
        if (mixing.current === request) mixing.current = null;
        throw err;
      });
    mixing.current = request;
    return request;
  }, [audioRef, projectId]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !seconds) return undefined;
    if (activeRef.current) pause();
    const at = Math.min(audio.currentTime, Math.max(0, seconds - 0.001));
    audio.removeAttribute('src');
    if (at > 0) audio.currentTime = at;
    setTime(at);
    prepare().catch(() => {}); // Play retries and reports an unavailable mix.
    return () => {
      mixing.current = null;
      audio.pause();
    };
  }, [mixKey, audioRef, activeRef, prepare, seconds, pause, setTime]);
  return prepare;
}

export default function useAnimaticTransport({ project, seekRequest, songRef, songTime, setSongTime, setTouched, stopOutro }) {
  const timeline = useMemo(() => filmTimeline(project), [project]);
  const { songStartSec: seconds } = timeline;
  const hasOpening = seconds > 0;
  const shots = useMemo(() => hasOpening ? filmScenes(project) : null, [project, hasOpening]);
  const [mediaDuration, setMediaDuration] = useState(0);
  const songDurationSec = timeline.songDurationSec || mediaDuration;
  const scenes = useMemo(() => timeline.shots.filter(({ scene }) => scene.preMusic)
    .map(({ scene, startSec, endSec }) => ({ ...scene, startSec, endSec })), [timeline]);
  const audioRef = useRef(null);
  const [time, setTime] = useState(0);
  useShotClock(audioRef, scenes, setTime);

  const [openingSelected, setActive] = useState(hasOpening);
  const active = hasOpening && openingSelected;
  const [playing, setPlaying] = useState(false);
  // Media events can arrive after the next seek or before React paints the handoff.
  const activeRef = useRef(hasOpening);
  const running = useRef(false);
  const generation = useRef(0);
  const applied = useRef(null);
  const markPlaying = useCallback((next) => {
    running.current = next;
    setPlaying(next);
    if (!next) generation.current++;
  }, []);
  const pause = useCallback(() => {
    markPlaying(false);
    (activeRef.current ? audioRef : songRef).current?.pause();
  }, [markPlaying, songRef]);

  useEffect(() => {
    activeRef.current = hasOpening;
    setActive(hasOpening);
    markPlaying(false);
    const song = songRef.current;
    return () => {
      generation.current++;
      song?.pause();
    };
  }, [project.id, hasOpening, markPlaying, songRef]);

  useEffect(() => {
    applied.current = null;
    setMediaDuration(0);
  }, [project.id]);

  const prepare = useOpeningMix({ projectId: project.id, scenes, seconds, audioRef, activeRef, pause, setTime });
  const play = useCallback(() => {
    const opening = activeRef.current;
    const audio = (opening ? audioRef : songRef).current;
    if (!audio) return;
    const token = ++generation.current;
    markPlaying(true);
    stopOutro();
    setTouched(true);
    const start = () => {
      if (token === generation.current) return audio.play();
    };
    const failed = (error) => {
      if (token !== generation.current) return;
      markPlaying(false);
      if (error?.name !== 'AbortError') toast.error(error?.message || 'The preview could not play');
    };
    // Keep play() inside the gesture whenever the mix is ready (mobile Safari).
    if (opening && !audio.getAttribute('src')) prepare().then(start).catch(failed);
    else start()?.catch?.(failed);
  }, [markPlaying, prepare, setTouched, songRef, stopOutro]);

  const seekTo = useCallback((filmTime, request = {}) => {
    if (!Number.isFinite(filmTime)) return;
    const opening = filmTime < seconds && seconds > 0;
    const next = (opening ? audioRef : songRef).current;
    if (!next) return;
    const switching = opening !== activeRef.current;
    const resume = request.play || (!request.pause && running.current);
    if (switching || request.pause) pause();
    if (switching) {
      // The dock reads the clock in capture-phase media events. Play can fire
      // before React commits the new marker, so move it before starting audio.
      (opening ? songRef : audioRef).current?.removeAttribute('data-song-clock');
      next.dataset.songClock = String(opening ? -seconds : 0);
    }
    activeRef.current = opening;
    setActive(opening);
    setTouched(true);
    stopOutro();
    const at = Math.max(0, seconds ? mediaTime(opening ? filmTime : filmTime - seconds) : filmTime);
    // A paused handoff still needs a seeked event for listeners following the active clock.
    if (next.currentTime !== at || (switching && !resume)) next.currentTime = at;
    if (opening) setTime(at);
    else setSongTime(at);
    if (resume && !running.current) play();
  }, [seconds, pause, play, setSongTime, setTouched, songRef, stopOutro]);

  // External requests use the song's origin. Zero is always the music cue, even on Play.
  useEffect(() => {
    if (!seekRequest || applied.current === seekRequest.n) return;
    applied.current = seekRequest.n;
    seekTo(seconds + seekRequest.t, seekRequest);
  }, [seekRequest, seconds, seekTo]);

  const events = (opening, update) => ({
    'data-song-clock': opening === active ? (opening ? -seconds : 0) : undefined,
    'data-song-start': hasOpening ? -seconds : undefined,
    'data-song-end': hasOpening && songDurationSec > 0 ? songDurationSec : undefined,
    onDurationChange: (event) => {
      if (opening || !hasOpening || timeline.songDurationSec) return;
      const duration = event.currentTarget.duration;
      setMediaDuration(Number.isFinite(duration) ? duration : 0);
    },
    onTimeUpdate: (event) => update(event.currentTarget.currentTime),
    onSeeked: (event) => {
      if (opening !== activeRef.current) return;
      stopOutro();
      setTouched(true);
      update(event.currentTarget.currentTime);
    },
    onPlay: (event) => {
      if (opening !== activeRef.current) { event.currentTarget.pause(); return; }
      stopOutro();
      setTouched(true);
      markPlaying(true);
    },
    onPause: (event) => {
      const audio = event.currentTarget;
      if (opening !== activeRef.current || !audio.paused || audio.ended) return;
      update(audio.currentTime);
      markPlaying(false);
    },
    onEnded: () => {
      if (opening !== activeRef.current) return;
      if (opening && running.current) seekTo(seconds, { play: true });
      else markPlaying(false);
    },
  });
  const toggle = () => {
    if (running.current) pause();
    else if (!active && songRef.current?.ended) seekTo(0, { play: true });
    else play();
  };

  return {
    cold: { active, audioRef, scenes, seconds, time, setTime, events: events(true, setTime) },
    songEvents: events(false, setSongTime),
    position: active ? time : hasOpening ? mediaTime(seconds + songTime) : songTime,
    durationSec: timeline.songDurationSec ? timeline.durationSec : seconds + mediaDuration,
    shots, playing, pause, toggle, seekTo,
  };
}
