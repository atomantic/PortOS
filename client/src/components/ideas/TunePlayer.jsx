/** Plays a tune in place: one round button, and the song line once it has started. Only one plays at a time. */
import { useRef, useState } from 'react';
import useSoloPlayback from '../../hooks/useSoloPlayback';
import { formatDurationSec } from '../../lib/formatters';
import { Pause, Play } from '../icons';

export default function TunePlayer({ src, title, className = '' }) {
  const audio = useRef(null);
  const [{ playing, started, time, duration, failed }, setState] = useState({ playing: false, started: false, time: 0, duration: 0, failed: false });
  const update = (patch) => setState((now) => ({ ...now, ...patch }));
  const solo = useSoloPlayback(() => audio.current?.pause());
  const toggle = () => {
    if (playing) { audio.current.pause(); return; }
    update({ started: true, failed: false });
    audio.current.play().catch(() => update({ playing: false, failed: true }));
  };
  const Icon = playing ? Pause : Play;
  return (
    <div className={`flex min-w-0 items-center gap-3 ${className}`}>
      {/* instrumental sketch, no captions */}
      <audio
        ref={audio}
        src={src}
        preload="none"
        onPlay={() => { solo.started(); update({ playing: true }); }}
        onPause={() => { solo.stopped(); update({ playing: false }); }}
        onLoadedMetadata={({ currentTarget }) => update({ duration: currentTarget.duration })}
        onTimeUpdate={({ currentTarget }) => update({ time: currentTarget.currentTime })}
        onError={() => update({ playing: false, failed: true })}
      />
      <button type="button" onClick={toggle} aria-label={`${playing ? 'Pause' : 'Play'} ${title}`} className="idea-play h-14 w-14">
        <Icon className={`h-6 w-6 ${playing ? '' : 'ml-0.5'}`} aria-hidden="true" />
      </button>
      {failed ? <p role="alert" className="min-w-0 text-xs">This tune cannot be played.</p> : started && (
        <>
          <input
            type="range" min="0" max={duration || 1} step="0.1" value={Math.min(time, duration || 1)}
            onChange={(event) => { audio.current.currentTime = Number(event.target.value); }}
            aria-label={`Position in ${title}`} aria-valuetext={formatDurationSec(time)}
            className="idea-line idea-tune-line min-w-0 flex-1"
          />
          <span className="idea-tune-line shrink-0 text-xs tabular-nums">{formatDurationSec(duration ? duration - time : 0)}</span>
        </>
      )}
    </div>
  );
}
