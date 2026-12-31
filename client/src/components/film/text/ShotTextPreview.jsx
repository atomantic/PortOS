// The shot's text over a still of its picture, with its own play button, so it can be judged without the Stage (a phone shows one panel at a time).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { pictureCropStyle } from '../../../lib/videoFrame.js';
import { Pause, Play } from '../../icons';
import { frameRatio } from '../../../../../server/lib/film/filmFrame.js';
import { shotTextWindow } from '../../../../../server/lib/film/shotText.js';
import FilmShotTextOverlay from '../stage/FilmShotTextOverlay.jsx';

export default function ShotTextPreview({ effect, lengthSec, picture, aspect, crop, mirror }) {
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(null);
  const started = useRef({ t: 0, wall: 0 });
  const window = effect ? shotTextWindow(effect, 0, lengthSec) : null;
  const from = window?.startSec ?? 0;
  const to = window?.endSec ?? lengthSec;
  // Resting on a frame with every word on screen, not the first one, which a title usually leaves empty.
  const time = Math.min(at ?? from + (to - from) * 0.5, to - 0.001);
  const read = useCallback(() => ({ t: Math.min(to - 0.001, started.current.t + (performance.now() - started.current.wall) / 1000) }), [to]);
  const clock = useMemo(() => ({ read, playing }), [read, playing]);

  useEffect(() => {
    if (!playing) return undefined;
    if (effect?.hidden) { setPlaying(false); return undefined; }
    let animation = 0;
    const tick = () => {
      const { t } = read();
      if (t >= to - 0.01) { setPlaying(false); setAt(null); return; }
      setAt(t);
      animation = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(animation);
  }, [playing, read, to, effect?.hidden]);

  const play = () => {
    if (playing) { setAt(read().t); setPlaying(false); return; }
    started.current = { t: at === null || at < from ? from : at, wall: performance.now() };
    setPlaying(true);
  };

  return (
    // Stays in view above the settings, which are longer than a docked panel.
    <div className="port-opaque-surface sticky -top-2.5 z-10 -mx-2.5 -mt-2.5 space-y-1.5 px-2.5 pb-1.5 pt-2.5">
      <div className="relative mx-auto w-full overflow-hidden rounded border border-port-border bg-black"
        style={{ aspectRatio: String(frameRatio(aspect)), maxWidth: `${44 * frameRatio(aspect)}dvh` }}>
        {picture ? <img src={picture} alt="" className="absolute inset-0 h-full w-full object-contain"
          style={{ ...pictureCropStyle(crop, mirror), transform: mirror ? 'scaleX(-1)' : undefined }} /> : null}
        {effect?.hidden ? null : effect && window
          ? <FilmShotTextOverlay effect={effect} startSec={0} endSec={lengthSec} clock={clock} time={playing ? null : time} aspect={aspect} />
          : <p className="absolute inset-0 flex items-center justify-center p-3 text-center text-xs text-port-text-muted">{effect ? 'The text starts after this shot ends.' : 'Type a title to see it here.'}</p>}
      </div>
      <div className="flex items-center gap-2">
        <button type="button" className="port-studio-btn shrink-0" disabled={!window} onClick={play}>
          {playing ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}{playing ? 'Pause' : 'Play'}
        </button>
        <input type="range" aria-label="Preview time" className="min-w-0 flex-1" min={0} max={lengthSec} step={0.04} value={time} disabled={!window}
          onChange={(event) => { setPlaying(false); setAt(event.target.valueAsNumber); }} />
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-port-text-muted">{time.toFixed(1)} / {lengthSec.toFixed(1)} s</span>
      </div>
    </div>
  );
}
