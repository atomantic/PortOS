/**
 * WalzerPreview — transport, spectrum, and colored lanes for an accepted
 * Walzer score (#22109).
 *
 * Reads the parent playback session (play, pause, seek, position, intensity,
 * the public analyser, per-track level). Lane colors and occupancy are ours;
 * nothing here copies the upstream editor's artwork or renderer. A compile
 * error is shown beside the last accepted picture.
 */

import { useEffect, useRef, useState } from 'react';
import useKeyCapture from '../../hooks/useKeyCapture';
import { noPointerFocusSurfaceProps } from '../../lib/a11yKeyboard.js';
import { formatTimecode } from '../../lib/formatters';
import { Pause, Play } from '../icons';
import { GHOST_BTN, LABEL_CLASS } from './designerStyles';
import {
  WALZER_DEFAULT_INTENSITY,
  clampWalzerIntensity,
  readWalzerPreview,
  walzerBarAt,
  walzerSeekSeconds,
} from './walzerLanes';

const clockOf = (controls) => ({
  position: controls?.position?.() ?? 0,
  loops: controls?.loops?.() ?? 0,
});

function Spectrum({ analyser, active }) {
  const canvasRef = useRef(null);
  const binsRef = useRef(null);

  useEffect(() => {
    if (!analyser || !active || typeof analyser.getByteFrequencyData !== 'function') return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    let frame = 0;
    const draw = () => {
      const ctx = canvas.getContext('2d');
      const width = canvas.clientWidth || 300;
      const height = canvas.clientHeight || 64;
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const count = analyser.frequencyBinCount || 0;
      if (ctx && count > 0) {
        if (!binsRef.current || binsRef.current.length !== count) binsRef.current = new Uint8Array(count);
        const bins = binsRef.current;
        analyser.getByteFrequencyData(bins);
        ctx.clearRect(0, 0, width, height);
        ctx.fillStyle = 'rgb(167, 139, 250)';
        const barWidth = width / count;
        for (let i = 0; i < count; i += 1) {
          const barHeight = (bins[i] / 255) * height;
          ctx.fillRect(i * barWidth, height - barHeight, Math.max(1, barWidth - 1), barHeight);
        }
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [analyser, active]);

  if (!analyser) return null;
  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label="Live spectrum"
      className="h-16 w-full rounded bg-black/40"
    />
  );
}

function seekRatio(event) {
  const rect = event.currentTarget.getBoundingClientRect();
  if (!rect.width) return 0;
  return (event.clientX - rect.left) / rect.width;
}

export default function WalzerPreview({
  score,
  error = '',
  playing = false,
  paused = false,
  busy = false,
  controls,
}) {
  const preview = readWalzerPreview(score);
  const [clock, setClock] = useState(() => clockOf(controls));
  const [intensity, setIntensity] = useState(() => clampWalzerIntensity(controls?.intensity?.()));
  const [levels, setLevels] = useState({});
  const controlsRef = useRef(controls);
  controlsRef.current = controls;

  useEffect(() => {
    if (!playing) return undefined;
    let frame = 0;
    const tick = () => {
      const next = clockOf(controlsRef.current);
      setClock((prev) => (prev.position === next.position && prev.loops === next.loops ? prev : next));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  const seekTo = (seconds) => {
    setClock((prev) => ({ ...prev, position: seconds }));
    controlsRef.current?.seek?.(seconds);
  };

  const seekFromEvent = (event) => {
    seekTo(walzerSeekSeconds(preview, seekRatio(event)));
  };

  const bar = preview.readable ? walzerBarAt(preview, clock.position) : 0;
  const playhead = preview.readable && preview.seconds
    ? `${Math.min(100, Math.max(0, (clock.position / preview.seconds) * 100))}%`
    : '0%';

  const seekOneBar = (step) => {
    if (!preview.readable) return;
    const next = Math.min(preview.barCount - 1, Math.max(0, bar + step));
    seekTo(next * preview.barSeconds);
  };

  const onSeekKeyDown = (event) => {
    if (event.key === 'Home') {
      event.preventDefault();
      seekTo(0);
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      seekOneBar(event.key === 'ArrowRight' ? 1 : -1);
    }
  };

  useKeyCapture({
    enabled: true,
    onKeyDown: (event) => {
      if (event.key === ' ' || event.code === 'Space') {
        if (playing) controlsRef.current?.pause?.();
        return true;
      }
      if (!preview.readable) return false;
      if (event.key === 'Home') {
        seekTo(0);
        return true;
      }
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        seekOneBar(event.key === 'ArrowRight' ? 1 : -1);
        return true;
      }
      return false;
    },
  });

  const showPlay = !playing;
  const showPause = playing;

  return (
    <div
      role="region"
      aria-label="Walzer preview"
      className="space-y-3 rounded border border-port-border bg-port-bg/60 p-3"
      {...noPointerFocusSurfaceProps}
    >
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => (paused ? controls?.resume?.() : controls?.start?.())}
          disabled={busy || !showPlay}
          className={GHOST_BTN}
        >
          <Play className="h-4 w-4" />
          <span>{busy ? 'Loading…' : 'Play'}</span>
        </button>
        <button
          type="button"
          onClick={() => controls?.pause?.()}
          disabled={!showPause}
          className={GHOST_BTN}
        >
          <Pause className="h-4 w-4" />
          <span>Pause</span>
        </button>
        <span aria-label="Elapsed time" className="font-mono text-xs tabular-nums text-gray-200">
          {formatTimecode(clock.position)}
        </span>
        <span aria-label="Current bar" className="text-xs text-gray-300">Bar {preview.readable ? bar : '—'}</span>
        <span aria-label="Tempo" className="text-xs text-gray-400">{preview.bpm ? `${Math.round(preview.bpm)} BPM` : '—'}</span>
        <span aria-label="Bar count" className="text-xs text-gray-400">{preview.readable ? `${preview.barCount} bars` : '—'}</span>
        <span aria-label="Loop count" className="text-xs text-gray-400">Loop {clock.loops}</span>
      </div>

      <Spectrum analyser={typeof controls?.analyser === 'function' ? controls.analyser() : null} active={playing} />

      {preview.hasIntensity && (
        <div className="flex items-center gap-3">
          <label htmlFor="walzer-intensity" className={`${LABEL_CLASS} mb-0 w-24 shrink-0`}>Intensity</label>
          <input
            id="walzer-intensity"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={Math.round(intensity * 100) / 100}
            title="Double-click to reset"
            onChange={(event) => {
              const next = clampWalzerIntensity(Number(event.target.value));
              setIntensity(next);
              controls?.setIntensity?.(next);
            }}
            onDoubleClick={() => {
              setIntensity(WALZER_DEFAULT_INTENSITY);
              controls?.setIntensity?.(WALZER_DEFAULT_INTENSITY);
            }}
            className="min-w-0 flex-1 accent-port-accent"
          />
          <span className="w-10 shrink-0 text-right font-mono text-xs tabular-nums text-gray-300">
            {intensity.toFixed(2)}
          </span>
        </div>
      )}

      {preview.readable && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="w-24 shrink-0" aria-hidden="true" />
            <div
              role="slider"
              aria-label="Song ruler"
              aria-valuemin={0}
              aria-valuemax={Math.max(0, preview.barCount - 1)}
              aria-valuenow={bar}
              tabIndex={0}
              onClick={seekFromEvent}
              onKeyDown={onSeekKeyDown}
              className="relative h-3 min-w-0 flex-1 cursor-pointer rounded bg-black/30"
            >
              <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-0.5 bg-white" style={{ left: playhead }} />
            </div>
            {typeof controls?.setTrackLevel === 'function' && preview.lanes.length > 0 && (
              <span className="w-24 shrink-0" aria-hidden="true" />
            )}
          </div>
          {preview.lanes.map((lane) => {
            const level = levels[lane.name] ?? 1;
            const levelId = `walzer-level-${lane.trackIndex}`;
            return (
              <div key={lane.trackIndex} className="flex items-center gap-2" data-lane={lane.name}>
                <span className="w-24 shrink-0 truncate font-mono text-xs" style={{ color: lane.color }} title={lane.name}>
                  {lane.name}
                </span>
                <div
                  role="slider"
                  aria-label={`${lane.name} lane`}
                  aria-valuemin={0}
                  aria-valuemax={Math.max(0, preview.barCount - 1)}
                  aria-valuenow={bar}
                  tabIndex={0}
                  onClick={seekFromEvent}
                  onKeyDown={onSeekKeyDown}
                  className="relative flex h-7 min-w-0 flex-1 cursor-pointer overflow-hidden rounded bg-black/30"
                >
                  {lane.occupied.map((on, index) => (
                    <span
                      key={index}
                      data-occupied={on ? 'true' : 'false'}
                      className="h-full min-w-0 flex-1"
                      style={on ? { backgroundColor: lane.color } : undefined}
                    />
                  ))}
                  <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-0.5 bg-white" style={{ left: playhead }} />
                </div>
                {typeof controls?.setTrackLevel === 'function' && (
                  <input
                    id={levelId}
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={level}
                    aria-label={`${lane.name} level`}
                    onChange={(event) => {
                      const next = Math.min(1, Math.max(0, Number(event.target.value)));
                      setLevels((prev) => ({ ...prev, [lane.name]: next }));
                      controls.setTrackLevel(lane.name, next);
                    }}
                    className="w-24 shrink-0 accent-port-accent"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {error
        ? <p role="alert" className="whitespace-pre-wrap break-words text-xs text-port-error">{error}</p>
        : <p role="status" className="text-xs text-gray-400">Song compiles</p>}
    </div>
  );
}
