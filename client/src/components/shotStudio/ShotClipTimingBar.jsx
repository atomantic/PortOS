// Shared visual clip offset scrubber and frame-accurate timing controls for Film and Music Video.

import { useEffect, useRef, useState } from 'react';
import { CLIP_SPEED_FPS_RANGE, CLIP_TIMING_FPS, clipSpeedRate } from '../../lib/musicVideoLayers.js';
import { Minus, Plus, RotateCcw, Scissors } from '../icons';
import ScreenTravelSelect from '../media/ScreenTravelSelect.jsx';

const roundSec = (value) => Math.round(value * 100) / 100;
const roundFrameSec = (sec, fps) => Math.round(Math.round(sec * fps) / fps * 1000) / 1000;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function CutWindowScrubber({
  clipSec, shotSec, startSec, rate, fps, playheadSec, disabled, onPreviewStartSec, onChangeStartSec,
}) {
  const trackRef = useRef(null);
  const dragRef = useRef(null);
  const [draggingSec, setDraggingSec] = useState(null);
  const activeStart = draggingSec ?? startSec;
  const sourceSpan = Math.max(0.05, shotSec * rate);
  const windowEnd = activeStart + sourceSpan;
  const trackTotal = Math.max(clipSec, windowEnd);
  const maxStart = Math.max(0, clipSec - 1 / fps);

  const sourceEndRightPct = (1 - clipSec / trackTotal) * 100;
  const leftPct = (clamp(activeStart, 0, trackTotal) / trackTotal) * 100;
  const coveredEndSec = Math.min(clipSec, windowEnd);
  const coveredRightPct = Math.max(0, Math.min(100 - leftPct - 2, (1 - coveredEndSec / trackTotal) * 100));
  const overhangLeftPct = (clipSec / trackTotal) * 100;
  const overhangRightPct = Math.max(0, (1 - windowEnd / trackTotal) * 100);
  const hasOverhang = windowEnd - clipSec > 0.05;
  const playheadPct = playheadSec != null ? (clamp(playheadSec, 0, trackTotal) / trackTotal) * 100 : null;

  const commit = (sec) => {
    const next = roundFrameSec(clamp(sec, 0, maxStart), fps);
    setDraggingSec(null);
    if (next !== startSec) onChangeStartSec?.(next);
  };

  const secFromClientX = (clientX) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return startSec;
    return clamp((clientX - rect.left) / rect.width, 0, 1) * trackTotal;
  };

  const onWindowPointerDown = (event) => {
    if (disabled) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, originX: event.clientX, originStart: activeStart };
    setDraggingSec(activeStart);
  };

  const onWindowPointerMove = (event) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const deltaSec = ((event.clientX - drag.originX) / rect.width) * trackTotal;
    const next = roundFrameSec(clamp(drag.originStart + deltaSec, 0, maxStart), fps);
    setDraggingSec(next);
    onPreviewStartSec?.(next);
  };

  const onWindowPointerUp = (event) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) { setDraggingSec(null); return; }
    const deltaSec = ((event.clientX - drag.originX) / rect.width) * trackTotal;
    commit(drag.originStart + deltaSec);
  };

  const onTrackPointerDown = (event) => {
    if (disabled) return;
    const clicked = secFromClientX(event.clientX);
    commit(clicked);
  };

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums text-port-text-muted">
        <span>Source {roundSec(clipSec)}s ({Math.round(clipSec * fps)} fr)</span>
        <span>Cut {roundSec(activeStart)}s → {roundSec(Math.min(clipSec, windowEnd))}s</span>
      </div>
      <div
        ref={trackRef}
        data-testid="clip-window-scrubber"
        onPointerDown={onTrackPointerDown}
        className={`relative h-7 w-full select-none overflow-hidden rounded border border-port-border bg-port-bg/80 ${disabled ? 'opacity-50' : 'cursor-pointer'}`}
        title="Click or drag the highlighted window to adjust where the clip starts"
      >
        {/* Available source footage */}
        <div
          className="pointer-events-none absolute inset-y-0 left-0 bg-port-border/40"
          style={{ right: `${sourceEndRightPct}%` }}
        />
        {/* Draggable cut window */}
        <div
          data-testid="clip-window-handle"
          onPointerDown={onWindowPointerDown}
          onPointerMove={onWindowPointerMove}
          onPointerUp={onWindowPointerUp}
          onPointerCancel={() => { dragRef.current = null; setDraggingSec(null); }}
          className={`touch-none absolute inset-y-0.5 flex rounded-sm border border-port-accent bg-port-accent/30 ${disabled ? '' : 'cursor-grab active:cursor-grabbing'}`}
          style={{ left: `${leftPct}%`, right: `${coveredRightPct}%` }}
        />
        {/* Shortfall overhang past the clip end */}
        {hasOverhang && (
          <div
            data-testid="clip-window-overhang"
            className="pointer-events-none absolute inset-y-0.5 rounded-r-sm border border-l-0 border-port-warning bg-port-warning/35"
            style={{ left: `${overhangLeftPct}%`, right: `${overhangRightPct}%` }}
          />
        )}
        {/* Current preview playhead needle */}
        {playheadPct != null && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 w-0.5 bg-port-text shadow"
            style={{ left: `${playheadPct}%` }}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Unified clip timing & finishing strip: visual cut-window scrubber, frame-stepped In point,
 * Set In here, Speed (±fps around 24fps), Clip sound, Hold last frame, Mirror, Reverse, and Screen travel.
 */
export default function ShotClipTimingBar({
  idPrefix = 'film-clip',
  clipSec = null,
  shotSec = 0,
  fps = CLIP_TIMING_FPS,
  startSec = 0,
  minStartSec = 0,
  speedFps = 0,
  reverse = false,
  mirror = false,
  holdLastFrame = false,
  clipVolume = null,
  screenTravel = undefined,
  playheadSec = null,
  disabled = false,
  compact = false,
  onChangeStartSec = null,
  onPreviewStartSec = null,
  onChangeSpeedFps = null,
  onChangeReverse = null,
  onChangeMirror = null,
  onChangeHoldLastFrame = null,
  onPreviewVolume = null,
  onSettleVolume = null,
  onScreenTravelChange = null,
}) {
  const rate = clipSpeedRate({ speedFps });
  const sourceNeeded = shotSec * rate;
  const shortSource = clipSec != null ? startSec + sourceNeeded - clipSec : 0;
  const shortBy = clipSec != null ? roundSec(shortSource / rate) : 0;
  const [startText, setStartText] = useState(String(roundSec(startSec)));

  useEffect(() => {
    setStartText(String(roundSec(startSec)));
  }, [startSec]);

  const maxStart = clipSec != null ? Math.max(0, clipSec - 1 / fps) : 3600;

  const commitStart = (next) => {
    if (!onChangeStartSec) return;
    const clamped = roundFrameSec(clamp(next, minStartSec, maxStart), fps);
    if (Number.isFinite(clamped) && clamped !== startSec) onChangeStartSec(clamped);
    else setStartText(String(roundSec(startSec)));
  };

  const stepFrame = (delta) => {
    if (disabled || !onChangeStartSec) return;
    const frame = Math.round(startSec * fps) + delta;
    const next = roundFrameSec(clamp(frame / fps, minStartSec, maxStart), fps);
    if (next !== startSec) {
      onPreviewStartSec?.(next);
      onChangeStartSec(next);
    }
  };

  const setInFromPlayhead = () => {
    if (disabled || !onChangeStartSec || playheadSec == null) return;
    commitStart(playheadSec);
  };

  const commitSpeed = (next) => {
    if (disabled || !onChangeSpeedFps) return;
    const clamped = clamp(next, CLIP_SPEED_FPS_RANGE.min, CLIP_SPEED_FPS_RANGE.max);
    if (clamped !== speedFps) onChangeSpeedFps(clamped);
  };

  const field = 'min-h-7 rounded border border-port-border bg-port-bg px-1.5 text-xs tabular-nums pointer-coarse:min-h-11';
  const stepBtn = 'port-studio-btn px-1.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11';

  return (
    <div className={`space-y-2 ${compact ? '' : 'rounded-lg border border-port-border/80 bg-port-bg/40 p-2.5'}`} role="group" aria-label="Clip finishing">
      {clipSec != null && clipSec > 0 && shotSec > 0 && onChangeStartSec && (
        <CutWindowScrubber
          clipSec={clipSec}
          shotSec={shotSec}
          startSec={startSec}
          rate={rate}
          fps={fps}
          playheadSec={playheadSec}
          disabled={disabled}
          onPreviewStartSec={onPreviewStartSec}
          onChangeStartSec={onChangeStartSec}
        />
      )}

      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        {onChangeStartSec && (
          <div className="flex flex-wrap items-center gap-1 text-xs text-port-text-muted">
            <label htmlFor={`${idPrefix}-start`}>Start clip at</label>
            <button
              type="button"
              className={stepBtn}
              disabled={disabled || startSec <= minStartSec}
              aria-label="Step clip start back 1 frame"
              title="Back 1 frame"
              onClick={() => stepFrame(-1)}
            >
              <Minus size={12} aria-hidden="true" />
            </button>
            <input
              id={`${idPrefix}-start`}
              type="number"
              min={minStartSec}
              step="0.1"
              disabled={disabled}
              className={`${field} w-16`}
              value={startText}
              aria-describedby={clipSec != null ? `${idPrefix}-length` : undefined}
              onChange={(event) => setStartText(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
              onBlur={() => {
                const next = Number(startText);
                if (Number.isFinite(next) && next >= minStartSec && next !== startSec) onChangeStartSec(next);
                else setStartText(String(roundSec(startSec)));
              }}
            />
            <button
              type="button"
              className={stepBtn}
              disabled={disabled || (clipSec != null && startSec >= maxStart)}
              aria-label="Step clip start forward 1 frame"
              title="Forward 1 frame"
              onClick={() => stepFrame(1)}
            >
              <Plus size={12} aria-hidden="true" />
            </button>
            <span className="tabular-nums">s</span>
            <span className="tabular-nums text-[11px] text-port-text-subtle">fr {Math.round(startSec * fps)}</span>
            {clipSec != null && (
              <span id={`${idPrefix}-length`} className="tabular-nums text-port-text-subtle">
                of {roundSec(clipSec)} s
              </span>
            )}
            {playheadSec != null && (
              <button
                type="button"
                className="port-studio-btn ml-1"
                disabled={disabled}
                onClick={setInFromPlayhead}
                title="Set clip start offset to the current preview frame"
              >
                <Scissors size={12} aria-hidden="true" /> Set In here
              </button>
            )}
          </div>
        )}

        {onChangeSpeedFps && (
          <div className="flex flex-wrap items-center gap-1 text-xs text-port-text-muted">
            <span>Speed</span>
            <button
              type="button"
              className={stepBtn}
              disabled={disabled || speedFps <= CLIP_SPEED_FPS_RANGE.min}
              aria-label="Play clip slower"
              onClick={() => commitSpeed(speedFps - 1)}
            >
              <Minus size={12} aria-hidden="true" />
            </button>
            <span className="min-w-[5.5rem] text-center tabular-nums text-port-text" data-testid="clip-speed-readout">
              {CLIP_TIMING_FPS + speedFps} fps ({Number(rate.toFixed(2))}×)
            </span>
            <button
              type="button"
              className={stepBtn}
              disabled={disabled || speedFps >= CLIP_SPEED_FPS_RANGE.max}
              aria-label="Play clip faster"
              onClick={() => commitSpeed(speedFps + 1)}
            >
              <Plus size={12} aria-hidden="true" />
            </button>
            {speedFps !== 0 && (
              <button
                type="button"
                className={stepBtn}
                disabled={disabled}
                aria-label="Reset clip speed"
                title="Reset to 1× speed"
                onClick={() => commitSpeed(0)}
              >
                <RotateCcw size={11} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {clipVolume != null && onPreviewVolume && (
          <label className="flex items-center gap-1.5 text-xs text-port-text-muted" htmlFor={`${idPrefix}-volume`}>
            Clip sound
            <input
              id={`${idPrefix}-volume`}
              type="range"
              min="0"
              max="100"
              step="5"
              disabled={disabled}
              value={Math.round(clipVolume * 100)}
              onChange={(event) => onPreviewVolume(Number(event.target.value) / 100)}
              onPointerUp={onSettleVolume}
              onKeyUp={onSettleVolume}
              onBlur={onSettleVolume}
            />
            <span className="w-9 tabular-nums">{Math.round(clipVolume * 100)}%</span>
          </label>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {onChangeHoldLastFrame && (
          <label className="flex min-h-7 items-center gap-1.5 text-xs text-port-text-muted pointer-coarse:min-h-11" htmlFor={`${idPrefix}-hold`}>
            <input
              id={`${idPrefix}-hold`}
              type="checkbox"
              disabled={disabled}
              checked={holdLastFrame}
              onChange={(event) => onChangeHoldLastFrame(event.target.checked)}
            />
            Hold last frame
          </label>
        )}
        {onChangeMirror && (
          <label className="flex min-h-7 items-center gap-1.5 text-xs text-port-text-muted pointer-coarse:min-h-11" htmlFor={`${idPrefix}-mirror`}>
            <input
              id={`${idPrefix}-mirror`}
              type="checkbox"
              disabled={disabled}
              checked={mirror}
              onChange={(event) => onChangeMirror(event.target.checked)}
            />
            Mirror
          </label>
        )}
        {onChangeReverse && (
          <label className="flex min-h-7 items-center gap-1.5 text-xs text-port-text-muted pointer-coarse:min-h-11" htmlFor={`${idPrefix}-reverse`}>
            <input
              id={`${idPrefix}-reverse`}
              type="checkbox"
              disabled={disabled}
              checked={reverse}
              onChange={(event) => onChangeReverse(event.target.checked)}
            />
            Reverse
          </label>
        )}
        {onScreenTravelChange && (
          <ScreenTravelSelect
            id={`${idPrefix}-screen-travel`}
            value={screenTravel ?? null}
            disabled={disabled}
            onChange={onScreenTravelChange}
          />
        )}
      </div>

      {shortBy > 0.05 && (
        <p role="status" className={`text-[11px] ${holdLastFrame ? 'text-port-text-muted' : 'text-port-warning'}`}>
          {holdLastFrame
            ? `The clip ends ${shortBy} s before the shot does; its last frame holds for ${shortBy} s.`
            : `Starting at ${roundSec(startSec)} s, the clip runs out ${shortBy} s before the shot ends (clip ${roundSec(clipSec)} s, shot ${roundSec(shotSec)} s). Prepare cut will refuse it: tick Hold last frame, start the clip earlier or shorten the shot.`}
        </p>
      )}
    </div>
  );
}
