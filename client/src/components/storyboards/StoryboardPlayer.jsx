import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Music, Pause, Play, SkipBack, SkipForward, Trash2, Upload } from '../icons';
import FilePickerButton from '../ui/FilePickerButton';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import toast from '../ui/Toast';
import { getUploadUrl, uploadFile } from '../../services/apiMedia.js';
import { formatTimecode } from '../../lib/formatters';
import { storyboardTimeline } from '../../../../server/lib/storyboard/storyboardSongBrief.js';
import SongMarkers from './SongMarkers';
import { aspectClass, MUSICAL_ROLE_LABELS, selectedTake, takeSrc } from './storyboardArt';

const controlButton = 'min-h-[44px] min-w-[44px] inline-flex items-center justify-center gap-1.5 rounded-lg border border-port-border px-2 text-sm text-gray-200 hover:border-port-accent/60 hover:text-white disabled:opacity-40';

// Portrait frames get a narrower stage so the whole frame stays above the fold.
const STAGE_WIDTH = { '9:16': 'max-w-[22rem]', '4:5': 'max-w-md', '1:1': 'max-w-xl' };

/** First panel in a monotonically non-decreasing timeline whose end is strictly after `t`. */
function findPanelIndex(timeline, t) {
  let lo = 0;
  let hi = timeline.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (timeline[mid].end <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo < timeline.length ? lo : -1;
}

/** Last stamped lyric (in stably sorted `at` order) sounding at `songTime`, or -1 before the song / first stamp. */
function findActiveLyricIndex(stampedLines, songTime) {
  if (!stampedLines.length || songTime < 0) return -1;
  let lo = 0;
  let hi = stampedLines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (stampedLines[mid].at <= songTime) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * Play: the animatic. Each panel holds for its estimated seconds (or the
 * default), and a beat pinned to a song marker starts there; the beat and the
 * lyric line (or the panel's line) show in small type. The sound is `song`
 * when given (a music video's own song, `{ src, name, lines }` with its timed
 * lines), else the board's temp track when attached; it is the clock while it
 * sounds. Beats before the song play first, and the sound starts after them.
 */
export default function StoryboardPlayer({ board, sketchNonce, onTempTrack, song = null }) {
  const { panels: timeline, end: panelsEnd, songStartSec } = useMemo(() => storyboardTimeline(board), [board]);
  const track = board.tempTrack;
  const audioSrc = song?.src || (track ? getUploadUrl(track.filename) : null);
  const stampedLines = useMemo(() => {
    const source = song ? song.lines || [] : track?.lines || [];
    return source.filter((line) => line.at !== null).sort((a, b) => a.at - b.at);
  }, [song, track?.lines]);
  const [panelIndex, setPanelIndex] = useState(() => findPanelIndex(timeline, 0));
  const [lyricIndex, setLyricIndex] = useState(() => findActiveLyricIndex(stampedLines, -songStartSec));
  const [playing, setPlaying] = useState(false);
  const [audioMeta, setAudioMeta] = useState({ src: null, duration: 0, missing: false });
  const [uploading, setUploading] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const audioRef = useRef(null);
  const scrubRef = useRef(null);
  const timecodeRef = useRef(null);
  const clockRef = useRef({ base: 0, at: 0 });
  const timeRef = useRef(0);
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const panelIndexRef = useRef(panelIndex);
  const lyricIndexRef = useRef(lyricIndex);
  const songStartSecRef = useRef(songStartSec);
  songStartSecRef.current = songStartSec;
  const timeListenersRef = useRef(new Set());
  const startingRef = useRef(null);
  const unlockRef = useRef(null);
  const audioPending = !!audioSrc && audioMeta.src !== audioSrc;
  const audioDuration = audioMeta.src === audioSrc ? audioMeta.duration : 0;
  const audioMissing = audioMeta.src === audioSrc ? audioMeta.missing : false;
  const audible = !!audioSrc && !audioMissing && audioDuration > 0;
  const soundEnd = audible ? songStartSec + audioDuration : 0;
  const duration = Math.max(panelsEnd, soundEnd);

  const getSongTime = useCallback(() => Math.max(0, timeRef.current - songStartSecRef.current), []);
  const subscribeSongTime = useCallback((listener) => {
    timeListenersRef.current.add(listener);
    return () => {
      timeListenersRef.current.delete(listener);
    };
  }, []);

  const syncPlayhead = useCallback((t) => {
    timeRef.current = t;
    const displayTime = Math.max(0, Math.min(t, duration));
    if (scrubRef.current) scrubRef.current.value = String(displayTime);
    if (timecodeRef.current) timecodeRef.current.textContent = `${formatTimecode(t)} / ${formatTimecode(duration)}`;
    const rawSongTime = t - songStartSec;
    const clampedSongTime = Math.max(0, rawSongTime);
    for (const listener of timeListenersRef.current) listener(clampedSongTime);
    const nextPanelIndex = findPanelIndex(timeline, t);
    if (nextPanelIndex !== panelIndexRef.current) {
      panelIndexRef.current = nextPanelIndex;
      setPanelIndex(nextPanelIndex);
    }
    const nextLyricIndex = findActiveLyricIndex(stampedLines, rawSongTime);
    if (nextLyricIndex !== lyricIndexRef.current) {
      lyricIndexRef.current = nextLyricIndex;
      setLyricIndex(nextLyricIndex);
    }
  }, [duration, songStartSec, timeline, stampedLines]);

  const clearUnlock = useCallback(() => {
    const unlock = unlockRef.current;
    if (!unlock) return;
    unlockRef.current = null;
    unlock.audio.muted = false;
  }, []);

  useEffect(() => {
    // Keep the authoritative playhead intact while replacement audio metadata is
    // loading; only constrain it once metadata resolves, errors, or is removed.
    const next = audioPending
      ? Math.max(0, timeRef.current)
      : Math.max(0, Math.min(timeRef.current, duration));
    syncPlayhead(next);
    if (!audioPending && playingRef.current && next >= duration) {
      unlockRef.current?.audio.pause();
      clearUnlock();
      audioRef.current?.pause();
      setPlaying(false);
    }
  }, [audioPending, duration, syncPlayhead, clearUnlock]);

  useEffect(() => {
    if (!audioSrc) setAudioMeta({ src: null, duration: 0, missing: false });
    return () => {
      startingRef.current = null;
      audioRef.current?.pause();
      unlockRef.current?.audio.pause();
      clearUnlock();
    };
  }, [audioSrc, clearUnlock]);

  // The sound at board time `t`: playing from the matching song time while
  // the song runs, waiting at its start before it.
  const cueAudio = useCallback((t, start) => {
    const audio = audioRef.current;
    if (!audio || !audible) return;
    if (t >= songStartSec && t < soundEnd) {
      audio.currentTime = t - songStartSec;
      clearUnlock();
      if (start && audio.paused && !startingRef.current) {
        const attempt = {};
        startingRef.current = attempt;
        audio.play().catch(() => {}).finally(() => {
          if (startingRef.current === attempt) startingRef.current = null;
        });
      }
    } else {
      audio.pause();
      clearUnlock();
      if (t < songStartSec) audio.currentTime = 0;
    }
  }, [audible, songStartSec, soundEnd, clearUnlock]);

  const seek = useCallback((t) => {
    const next = Math.max(0, Math.min(t, duration));
    clockRef.current = { base: next, at: performance.now() };
    syncPlayhead(next);
    cueAudio(next, playing);
  }, [duration, syncPlayhead, cueAudio, playing]);

  const onSongSeek = useCallback((at) => seek(songStartSec + at), [seek, songStartSec]);

  useEffect(() => {
    if (!audible || !playingRef.current || unlockRef.current) return;
    if (timeRef.current >= songStartSec && timeRef.current < soundEnd) {
      clockRef.current = { base: timeRef.current, at: performance.now() };
      cueAudio(timeRef.current, true);
    }
  }, [audioSrc, audible, songStartSec, soundEnd, cueAudio]);

  useEffect(() => {
    if (!playing) return undefined;
    let frame = 0;
    const tick = (now) => {
      const audio = audioRef.current;
      let t;
      // While the sound plays it is the clock; before it starts, past its
      // end (or with none) the panels keep time on their own.
      if (audio && audible && !unlockRef.current && !audio.paused && !audio.ended) {
        t = songStartSec + audio.currentTime;
        clockRef.current = { base: t, at: now };
      } else {
        t = clockRef.current.base + (now - clockRef.current.at) / 1000;
        // A pending unlock can take over as soon as the prelude ends.
        if (audio && audible && t >= songStartSec && t < soundEnd &&
          (unlockRef.current || (audio.paused && !startingRef.current && audio.currentTime === 0))) cueAudio(t, true);
      }
      if (!audioPending && t >= duration) {
        unlockRef.current?.audio.pause();
        clearUnlock();
        syncPlayhead(duration);
        setPlaying(false);
        return;
      }
      syncPlayhead(t);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, duration, songStartSec, soundEnd, audible, audioPending, cueAudio, clearUnlock, syncPlayhead]);

  const play = () => {
    const from = !audioPending && timeRef.current >= duration ? 0 : timeRef.current;
    clockRef.current = { base: from, at: performance.now() };
    syncPlayhead(from);
    const audio = audioRef.current;
    if (audio && audible && from < songStartSec) {
      // Phones only let sound start from a tap: unlock it now, silently, for when the song comes in.
      const unlock = { audio };
      unlockRef.current = unlock;
      audio.muted = true;
      audio.play().then(() => {
        if (unlockRef.current !== unlock) return;
        audio.pause();
        audio.currentTime = 0;
      }).catch(() => {}).finally(() => {
        if (unlockRef.current === unlock) clearUnlock();
      });
    } else cueAudio(from, true);
    setPlaying(true);
  };

  const pause = () => {
    audioRef.current?.pause();
    clearUnlock();
    setPlaying(false);
  };

  const current = panelIndex >= 0 ? timeline[panelIndex] || null : null;
  const next = panelIndex >= 0 ? timeline[panelIndex + 1] || null : null;
  const jump = (step) => {
    const idx = panelIndexRef.current;
    const entry = timeline[(idx < 0 ? timeline.length : idx) + step];
    if (entry) seek(entry.start);
  };

  const attach = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setUploading(true);
    const saved = await uploadFile(file, file.name, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Could not upload the temp track');
      return null;
    });
    // A new mix of the same song keeps its section and lyric marks.
    if (saved?.filename) await onTempTrack({ ...track, filename: saved.filename, name: file.name });
    setUploading(false);
  };

  const marks = (track?.sections?.length || 0) + (track?.lines?.length || 0);
  const remove = () => {
    pause();
    onTempTrack(null);
  };

  const take = selectedTake(current?.panel);
  const src = takeSrc(take, sketchNonce?.(take?.sketchKey));
  const nextTake = selectedTake(next?.panel);
  const nextSrc = takeSrc(nextTake, sketchNonce?.(nextTake?.sketchKey));
  const role = current?.beat.musicalRole ? MUSICAL_ROLE_LABELS[current.beat.musicalRole] : null;
  // The stamped lyric line sounding now, else the panel's own line.
  const lyric = stampedLines.length
    ? (lyricIndex >= 0 ? stampedLines[lyricIndex]?.text : '') || ''
    : current?.panel.dialogue || '';

  return (
    <div className="mx-auto w-full max-w-3xl space-y-2">
      {audioSrc && (
        <audio ref={audioRef} src={audioSrc} preload="auto"
          onLoadedMetadata={(e) => setAudioMeta({
            src: audioSrc,
            duration: Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0,
            missing: false,
          })}
          onError={() => setAudioMeta({ src: audioSrc, duration: 0, missing: true })} />
      )}
      <div className={`mx-auto w-full ${STAGE_WIDTH[board.aspectRatio] || ''}`}>
        <div className={`${aspectClass(board.aspectRatio)} relative w-full overflow-hidden rounded-lg bg-black`}>
          {!timeline.length ? (
            <p className="absolute inset-0 flex items-center justify-center p-4 text-center text-sm text-gray-400">Add panels to play the animatic.</p>
          ) : !current ? (
            <p className="absolute inset-0 flex items-center justify-center text-sm text-gray-500">End</p>
          ) : src ? (
            <img src={src} alt={current.panel.action || `Panel ${current.number}`} className="h-full w-full object-cover" />
          ) : (
            <p className="absolute inset-0 flex items-center justify-center p-4 text-center text-sm text-gray-300">{current.panel.action || `Panel ${current.number}`}</p>
          )}
          {current && (
            <>
              <span className="port-media-overlay-strong absolute left-1 top-1 rounded px-1 text-[10px] tabular-nums">
                {current.number}{role ? ` · ${role}` : ''}
              </span>
              <div className="absolute inset-x-0 bottom-0 space-y-0.5 p-2 text-center">
                <p className="port-media-overlay-strong mx-auto w-fit max-w-full truncate rounded px-1 text-[10px]">{current.beat.title || `Beat ${current.beatIndex + 1}`}</p>
                {lyric && <p className="port-media-overlay-strong mx-auto w-fit max-w-full rounded px-1 text-[11px] line-clamp-2">{lyric}</p>}
              </div>
            </>
          )}
        </div>
        {/* Warms the next frame so the cut lands without a blank. */}
        {nextSrc && nextSrc !== src && <img src={nextSrc} alt="" aria-hidden="true" className="hidden" />}
      </div>

      <div className="flex items-center gap-1.5">
        <button type="button" onClick={() => jump(-1)} disabled={!timeline.length} aria-label="Previous panel" className={controlButton}><SkipBack size={16} aria-hidden="true" /></button>
        <button type="button" onClick={playing ? pause : play} disabled={!duration && !playing} aria-label={playing ? 'Pause' : 'Play'} className={`port-btn port-btn-tint pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${controlButton}`}>
          {playing ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
        </button>
        <button type="button" onClick={() => jump(1)} disabled={!timeline.length} aria-label="Next panel" className={controlButton}><SkipForward size={16} aria-hidden="true" /></button>
        <label htmlFor="storyboard-play-scrub" className="sr-only">Playhead</label>
        <input ref={scrubRef} id="storyboard-play-scrub" type="range" min={0} max={duration || 0} step={0.01} defaultValue={0}
          onChange={(e) => seek(Number(e.target.value))} disabled={!duration} className="min-w-0 flex-1 accent-port-accent" />
        <span ref={timecodeRef} className="shrink-0 text-xs text-gray-400 tabular-nums">{`${formatTimecode(timeRef.current)} / ${formatTimecode(duration)}`}</span>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        {song ? (
          <>
            <Music size={16} className="shrink-0 text-gray-400" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-gray-300" title={song.name}>{song.name}</span>
            {songStartSec > 0 && <span className="shrink-0 text-xs text-gray-400 tabular-nums">starts at {formatTimecode(songStartSec)}</span>}
          </>
        ) : track ? (
          <>
            <Music size={16} className="shrink-0 text-gray-400" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-gray-300" title={track.name}>{track.name}</span>
            <FilePickerButton id="storyboard-temp-track" accept="audio/*" onChange={attach} disabled={uploading} className={controlButton}
              ariaLabel={uploading ? undefined : 'Replace temp track'}>
              <Upload size={16} aria-hidden="true" /> {uploading ? 'Uploading…' : 'Replace'}
            </FilePickerButton>
            <button type="button" onClick={() => (marks ? setConfirmRemove(true) : remove())} aria-label="Remove temp track" className={controlButton}>
              <Trash2 size={16} aria-hidden="true" />
            </button>
          </>
        ) : (
          <FilePickerButton id="storyboard-temp-track" accept="audio/*" onChange={attach} disabled={uploading} className={controlButton}>
            <Music size={16} aria-hidden="true" /> {uploading ? 'Uploading…' : 'Add temp track'}
          </FilePickerButton>
        )}
        {audioMissing && <p role="alert" className="basis-full text-xs text-port-warning">{song ? "The song can't be played on this machine." : "The temp track can't be played on this machine. Replace it to hear it here."}</p>}
        {confirmRemove && (
          <InlineConfirmRow autoFocus aria-label="Remove temp track" className="basis-full" confirmText="Remove"
            question={`Remove the temp track? Its ${marks} section and lyric mark${marks === 1 ? '' : 's'} go with it, and beats pinned to them are unpinned.`}
            onConfirm={() => { setConfirmRemove(false); remove(); }} onCancel={() => setConfirmRemove(false)} />
        )}
      </div>
      {track && !song && <SongMarkers track={track} getTime={getSongTime} subscribeTime={subscribeSongTime} onSeek={onSongSeek} onChange={onTempTrack} />}
    </div>
  );
}
