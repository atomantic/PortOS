// Shared visual clip offset scrubber and frame-accurate timing controls for Film and Music Video.

import { useRef, useState } from 'react';
import { filmShotSourceWindow } from '../../../../server/lib/film/retime/shotSourceWindow.js';
import { MAX_VOLUME } from '../../../../server/lib/video/videoTimelineConstraints.js';
import useFieldDraft from '../../hooks/useFieldDraft.js';
import { CLIP_SPEED_FPS_RANGE, CLIP_TIMING_FPS, clipSpeedRate } from '../../lib/musicVideoLayers.js';
import { Minus, Plus, RotateCcw, Scissors } from '../icons';
import ScreenTravelSelect from '../media/ScreenTravelSelect.jsx';
import ShotLengthControl from './ShotLengthControl.jsx';
import { commitOnEnterToGroup } from '../../lib/a11yKeyboard.js';

// Common speeds as frames per second added to the 24 fps grid.
const SPEED_PRESETS = [[-18, '¼×'], [-12, '½×'], [0, '1×'], [12, '1½×'], [24, '2×'], [48, '3×']];

const roundSec = (value) => Math.round(value * 100) / 100;
const roundFrameSec = (sec, fps) => Math.round(Math.round(sec * fps) / fps * 1000) / 1000;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// `300% · +9.5 dB`: 100% is the clip's recorded level, 0 dB.
const clipLevelText = (volume) => {
  const db = (20 * Math.log10(volume)).toFixed(1);
  return volume > 0 ? `${Math.round(volume * 100)}% · ${volume > 1 ? '+' : ''}${db} dB` : '0% · off';
};

// The source a cut reads, in seconds on the playback clock (after any reverse, before speed). A
// negative start holds the first frame for that long, so less footage is read.
const cutSource = ({ startSec, inSec, shotSec, rate }) => {
  const playStart = inSec + startSec;
  const from = Math.max(0, playStart);
  return { from, to: from + Math.max(0, shotSec - Math.max(0, -playStart)) * rate };
};

function TrimToShot({ from, to, clipSec, fps, disabled, onTrim }) {
  const [trimming, setTrimming] = useState(false);
  // The gallery expects only the edges that remove frames. Send source seconds at
  // full precision so the encoder snaps the cut to the file's own frame rate.
  const atStart = from <= 0;
  const atEnd = to >= clipSec - 0.001;
  const blocked = from < 0 || to > clipSec + 0.5 / fps ? 'Fit the cut inside the source clip first.'
    : atStart && atEnd ? 'The cut already uses the whole clip.'
    : Math.round((to - from) * fps) < 2 ? 'Select at least two frames.' : null;
  const trim = async () => {
    setTrimming(true);
    try {
      await onTrim({ ...(atStart ? {} : { startSec: from }), ...(atEnd ? {} : { endSec: to }) });
    } finally {
      setTrimming(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-1">
      <button type="button" className="port-studio-btn pointer-coarse:min-h-11" onClick={trim}
        disabled={disabled || trimming || Boolean(blocked)}
        title={blocked ?? 'Use this window as a new take in the cut and keep the original clip.'}>
        <Scissors className="h-3.5 w-3.5" /> {trimming ? 'Trimming…' : 'Trim to new take'}
      </button>
      {blocked && <span>{blocked}</span>}
    </div>
  );
}

/**
 * The draggable source window. `startSec` is the clip offset the caller saves, counted from `inSec`.
 * With `offsetFromEnd` (a reversed Music Video shot) it counts back from the file's last frame, so
 * the window is drawn and dragged mirrored on the file's timeline.
 * `onPreviewStartSec(offsetSec, fileSec)` also gets the file time of the frame the cut opens on.
 * `onChangeShotSec(seconds)`, for a page whose shots may change length, adds a handle on the window's end; a drag
 * stays within `minShotSec` and `maxShotSec` and stops where the footage runs out.
 * A drag never deepens a lead hold; `minStartSec` below zero lets an existing one survive it.
 */
export function CutWindowScrubber({
  clipSec, shotSec, startSec, rate, fps, playheadSec, disabled, onPreviewStartSec, onChangeStartSec,
  inSec = 0, offsetFromEnd = false, minStartSec = 0, minShotSec = 0, maxShotSec = Infinity, onChangeShotSec = null, onTrimToShot = null,
}) {
  const trackRef = useRef(null);
  const dragRef = useRef(null);
  const [draggingSec, setDraggingSec] = useState(null);
  const endDragRef = useRef(null);
  const [draggingShotSec, setDraggingShotSec] = useState(null);
  const activeStart = draggingSec ?? startSec;
  const source = cutSource({ startSec: activeStart, inSec, shotSec: draggingShotSec ?? shotSec, rate });
  const sourceTo = Math.max(source.to, source.from + 0.05);
  // The window on the file's own timeline.
  const windowStart = offsetFromEnd ? clipSec - sourceTo : source.from;
  const windowEnd = offsetFromEnd ? clipSec - source.from : sourceTo;
  const trackStart = Math.min(0, windowStart);
  const trackTotal = Math.max(clipSec, windowEnd) - trackStart;
  const pct = (sec) => ((clamp(sec, trackStart, trackStart + trackTotal) - trackStart) / trackTotal) * 100;

  const leftPct = pct(Math.max(0, windowStart));
  const coveredRightPct = Math.max(0, Math.min(100 - leftPct - 2, 100 - pct(Math.min(clipSec, windowEnd))));
  // Footage the cut wants beyond the file: past its end, or before its start when reversed.
  const overhang = offsetFromEnd
    ? { from: windowStart, to: 0 }
    : { from: clipSec, to: windowEnd };
  const hasOverhang = overhang.to - overhang.from > 0.05;
  const playheadPct = playheadSec != null ? pct(playheadSec) : null;
  const direction = offsetFromEnd ? -1 : 1;

  const clampStart = (sec, originSec) => {
    // Down to the file's start, or an existing hold. `0 - inSec` avoids a saved -0.
    const floor = Math.max(minStartSec, Math.min(0 - inSec, originSec));
    return roundFrameSec(clamp(sec, floor, Math.max(floor, clipSec - inSec - 1 / fps)), fps);
  };

  const preview = (next) => {
    const playSec = clamp(inSec + next, 0, Math.max(0, clipSec - 1 / fps));
    onPreviewStartSec?.(next, offsetFromEnd ? Math.max(0, clipSec - 1 / fps - playSec) : playSec);
  };

  // `originSec` is the saved start the gesture began on; a live preview may already have moved `startSec`.
  const commit = (sec, originSec = startSec) => {
    const next = clampStart(sec, originSec);
    setDraggingSec(null);
    if (next !== roundFrameSec(originSec, fps)) onChangeStartSec?.(next);
  };

  const startFromClientX = (clientX) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return startSec;
    const fileSec = trackStart + clamp((clientX - rect.left) / rect.width, 0, 1) * trackTotal;
    return (offsetFromEnd ? clipSec - fileSec : fileSec) - inSec;
  };

  const draggedSec = (drag, clientX, width) => drag.originStart + direction * ((clientX - drag.originX) / width) * drag.trackTotal;

  const onWindowPointerDown = (event) => {
    if (disabled) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, originX: event.clientX, originStart: activeStart, trackTotal };
    setDraggingSec(activeStart);
  };

  const onWindowPointerMove = (event) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const next = clampStart(draggedSec(drag, event.clientX, rect.width), drag.originStart);
    setDraggingSec(next);
    preview(next);
  };

  const onWindowPointerUp = (event) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) { setDraggingSec(null); return; }
    commit(draggedSec(drag, event.clientX, rect.width), drag.originStart);
  };

  const draggedShotSec = (drag, clientX) => {
    const width = trackRef.current?.getBoundingClientRect().width;
    if (!width) return shotSec;
    const covered = Math.floor(((clipSec - source.from) / rate) * fps + 1e-6) / fps;
    const longest = Math.min(maxShotSec, Math.max(shotSec, covered));
    const next = shotSec + (((clientX - drag.originX) / width) * drag.trackTotal) / rate;
    return clamp(Math.round(next * fps) / fps, minShotSec, longest);
  };

  const onEndPointerDown = (event) => {
    if (disabled) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    endDragRef.current = { pointerId: event.pointerId, originX: event.clientX, trackTotal };
  };

  const onEndPointerMove = (event) => {
    const drag = endDragRef.current;
    if (drag?.pointerId === event.pointerId) setDraggingShotSec(draggedShotSec(drag, event.clientX));
  };

  const onEndPointerUp = (event) => {
    const drag = endDragRef.current;
    if (drag?.pointerId !== event.pointerId) return;
    endDragRef.current = null;
    setDraggingShotSec(null);
    // A press without a drag keeps a length that sits between frames.
    if (event.clientX !== drag.originX) onChangeShotSec(draggedShotSec(drag, event.clientX));
  };

  const onTrackPointerDown = (event) => {
    if (disabled) return;
    commit(startFromClientX(event.clientX));
  };

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums text-port-text-muted">
        <span>Source {roundSec(clipSec)}s ({Math.round(clipSec * fps)} fr)</span>
        {/* Read in play order, so a reversed cut counts down the file. */}
        <span>Cut {roundSec(clamp(offsetFromEnd ? windowEnd : windowStart, 0, clipSec))}s → {roundSec(clamp(offsetFromEnd ? windowStart : windowEnd, 0, clipSec))}s</span>
        {onTrimToShot && (
          <TrimToShot from={offsetFromEnd ? clipSec - source.to : source.from} to={offsetFromEnd ? clipSec - source.from : source.to}
            clipSec={clipSec} fps={fps} disabled={disabled || draggingSec != null || draggingShotSec != null} onTrim={onTrimToShot} />
        )}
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
          className="pointer-events-none absolute inset-y-0 bg-port-border/40"
          style={{ left: `${pct(0)}%`, right: `${100 - pct(clipSec)}%` }}
        />
        {/* Draggable cut window */}
        <div
          data-testid="clip-window-handle"
          onPointerDown={onWindowPointerDown}
          onPointerMove={onWindowPointerMove}
          onPointerUp={onWindowPointerUp}
          onPointerCancel={() => {
            // Nothing is saved, so put a live preview back where the gesture began.
            if (dragRef.current) preview(dragRef.current.originStart);
            dragRef.current = null;
            setDraggingSec(null);
          }}
          className={`touch-none absolute inset-y-0.5 flex rounded-sm border border-port-accent bg-port-accent/30 ${disabled ? '' : 'cursor-grab active:cursor-grabbing'}`}
          style={{ left: `${leftPct}%`, right: `${coveredRightPct}%` }}
        />
        {/* Shortfall overhang past the clip end */}
        {hasOverhang && (
          <div
            data-testid="clip-window-overhang"
            className={`pointer-events-none absolute inset-y-0.5 border border-port-warning bg-port-warning/35 ${offsetFromEnd ? 'rounded-l-sm border-r-0' : 'rounded-r-sm border-l-0'}`}
            style={{ left: `${pct(overhang.from)}%`, right: `${100 - pct(overhang.to)}%` }}
          />
        )}
        {onChangeShotSec && !offsetFromEnd && (
          <div
            data-testid="clip-window-end"
            title="Drag to change the shot length"
            onPointerDown={onEndPointerDown}
            onPointerMove={onEndPointerMove}
            onPointerUp={onEndPointerUp}
            onPointerCancel={() => { endDragRef.current = null; setDraggingShotSec(null); }}
            className={`touch-none absolute inset-y-0.5 w-2 rounded-r-sm bg-port-accent pointer-coarse:w-6 ${disabled ? '' : 'cursor-ew-resize'}`}
            style={{ right: `${100 - pct(windowEnd)}%` }}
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
 * Unified clip timing & finishing strip: visual cut-window scrubber, shot length (with `shotLength`), frame-stepped In point,
 * Set In here, Speed (±fps around 24fps), Clip sound, Hold last frame, Mirror, Reverse, and Screen travel.
 */
export default function ShotClipTimingBar({
  idPrefix = 'film-clip',
  clipSec = null,
  shotSec = 0,
  fps = CLIP_TIMING_FPS,
  startSec = 0,
  minStartSec = 0,
  inSec = 0,
  offsetFromEnd = false,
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
  onTrimToShot = null,
  onPreviewStartSec = null,
  onChangeSpeedFps = null,
  onChangeReverse = null,
  onChangeMirror = null,
  onChangeHoldLastFrame = null,
  onPreviewVolume = null,
  onSettleVolume = null,
  onScreenTravelChange = null,
  shotLength = null,
  offerFit = true,
  // What a clip that runs out costs this page's render; the default is Film's. `null` means the render
  // covers the gap itself, so no warning.
  shortNote = 'Prepare cut will refuse it: tick Hold last frame, start the clip earlier or shorten the shot.',
}) {
  const rate = clipSpeedRate({ speedFps });
  const shortSource = clipSec != null ? cutSource({ startSec, inSec, shotSec, rate }).to - clipSec : 0;
  const shortBy = clipSec != null ? roundSec(shortSource / rate) : 0;
  // The longest whole-frame length the clip covers from its start (from the unrounded shortfall, not the display one), for a page whose shots may change the film's length.
  const fitSec = Math.floor((shotSec - shortSource / rate) * fps + 1e-6) / fps;
  const startDraft = useFieldDraft(roundSec(startSec), (text) => {
    const next = Number(text);
    if (onChangeStartSec && Number.isFinite(next) && next >= minStartSec && next !== startSec) onChangeStartSec(next);
  });

  const maxStart = clipSec != null ? Math.max(0, clipSec - inSec - 1 / fps) : 3600;

  const commitStart = (next) => {
    if (!onChangeStartSec) return;
    const clamped = roundFrameSec(clamp(next, minStartSec, maxStart), fps);
    if (Number.isFinite(clamped) && clamped !== startSec) onChangeStartSec(clamped);
    else startDraft.reset();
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

  // Opens the shot on the frame on screen. A sped-up cut opens a little after its start, and a reversed Film cut ends on
  // its start, so the start goes that much earlier.
  const frameOnScreen = playheadSec == null ? null : Math.floor(playheadSec * fps + 0.01);
  const reversedFromStart = reverse && !offsetFromEnd;
  const setInFromPlayhead = () => {
    if (disabled || !onChangeStartSec || frameOnScreen == null) return;
    const { firstFrameSec } = filmShotSourceWindow({ startSec: 0, endSec: shotSec }, { speedFps }, { fps });
    commitStart(reversedFromStart ? Math.max(0, (frameOnScreen + 1) / fps - shotSec * rate) : frameOnScreen / fps - firstFrameSec);
  };

  const commitSpeed = (next) => {
    if (disabled || !onChangeSpeedFps) return;
    const clamped = clamp(next, CLIP_SPEED_FPS_RANGE.min, CLIP_SPEED_FPS_RANGE.max);
    if (clamped !== speedFps) onChangeSpeedFps(clamped);
  };

  // The field holds the playing rate in fps; the saved value is its distance from 24. A blank field changes nothing.
  const speedDraft = useFieldDraft(CLIP_TIMING_FPS + speedFps, (text) => {
    const next = Number(text);
    if (text.trim() && Number.isFinite(next)) commitSpeed(Math.round(next) - CLIP_TIMING_FPS);
  });
  const speedPreset = SPEED_PRESETS.some(([value]) => value === speedFps) ? speedFps : '';

  // Ends the shot after the frame on screen, at the clip's speed. A reversed cut ends on its start frame, which the length does not move.
  const endHereSec = frameOnScreen == null || reverse ? null
    : ((frameOnScreen + 1) / fps - inSec - startSec) / rate;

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
          onTrimToShot={onTrimToShot}
          inSec={inSec}
          offsetFromEnd={offsetFromEnd}
          minStartSec={minStartSec}
          minShotSec={shotLength?.minSec}
          maxShotSec={shotLength?.maxSec}
          onChangeShotSec={shotLength && !shotLength.blocked ? shotLength.onChange : null}
        />
      )}

      {shotLength && (
        <ShotLengthControl
          idPrefix={idPrefix}
          shotSec={shotSec}
          shotLength={shotLength}
          fps={fps}
          endHereSec={endHereSec}
          disabled={disabled}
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
            <span role="group" aria-label="Start clip at" className="inline-flex">
              <input
                id={`${idPrefix}-start`}
                type="number"
                min={minStartSec}
                step="0.1"
                disabled={disabled}
                className={`${field} w-16`}
                value={startDraft.value}
                aria-describedby={clipSec != null ? `${idPrefix}-length` : undefined}
                onChange={startDraft.onChange}
                onKeyDown={commitOnEnterToGroup}
                onBlur={startDraft.onBlur}
              />
            </span>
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
                title={reversedFromStart ? 'Open the reversed shot on the current preview frame' : 'Set clip start offset to the current preview frame'}
              >
                <Scissors size={12} aria-hidden="true" /> Set In here
              </button>
            )}
          </div>
        )}

        {onChangeSpeedFps && (
          <div className="flex flex-wrap items-center gap-1 text-xs text-port-text-muted">
            <label htmlFor={`${idPrefix}-speed`}>Speed</label>
            <select
              aria-label="Speed preset"
              className={field}
              disabled={disabled}
              value={speedPreset}
              onChange={(event) => commitSpeed(Number(event.target.value))}
            >
              {speedPreset === '' && <option value="">Custom</option>}
              {SPEED_PRESETS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <button
              type="button"
              className={stepBtn}
              disabled={disabled || speedFps <= CLIP_SPEED_FPS_RANGE.min}
              aria-label="Play clip slower"
              onClick={() => commitSpeed(speedFps - 1)}
            >
              <Minus size={12} aria-hidden="true" />
            </button>
            <span role="group" aria-label="Speed" className="inline-flex">
              <input
                id={`${idPrefix}-speed`}
                type="number"
                min={CLIP_TIMING_FPS + CLIP_SPEED_FPS_RANGE.min}
                max={CLIP_TIMING_FPS + CLIP_SPEED_FPS_RANGE.max}
                step="1"
                disabled={disabled}
                className={`${field} w-14`}
                value={speedDraft.value}
                onChange={speedDraft.onChange}
                onKeyDown={commitOnEnterToGroup}
                onBlur={speedDraft.onBlur}
              />
            </span>
            <span className="min-w-[4rem] tabular-nums text-port-text" data-testid="clip-speed-readout">
              fps ({Number(rate.toFixed(2))}×)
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
          <label className="flex flex-wrap items-center gap-1.5 text-xs text-port-text-muted" htmlFor={`${idPrefix}-volume`}>
            Clip sound
            <input
              id={`${idPrefix}-volume`}
              type="range"
              min="0"
              max={MAX_VOLUME * 100}
              step="5"
              disabled={disabled}
              value={Math.round(clipVolume * 100)}
              onChange={(event) => onPreviewVolume(Number(event.target.value) / 100)}
              onPointerUp={onSettleVolume}
              onKeyUp={onSettleVolume}
              onBlur={onSettleVolume}
            />
            <span className="min-w-[6.5rem] tabular-nums">{clipLevelText(clipVolume)}</span>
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

      {shortBy > 0.05 && (holdLastFrame || shortNote) && (<>
        <p role="status" className={`text-[11px] ${holdLastFrame ? 'text-port-text-muted' : 'text-port-warning'}`}>
          {holdLastFrame
            ? `The clip ends ${shortBy} s before the shot does; its last frame holds for ${shortBy} s.`
            : `Starting at ${roundSec(startSec)} s, the clip runs out ${shortBy} s before the shot ends (clip ${roundSec(clipSec)} s, shot ${roundSec(shotSec)} s). ${shortNote}`}
        </p>
        {shotLength && !shotLength.blocked && offerFit && !holdLastFrame && fitSec >= shotLength.minSec && (
          <button type="button" className="port-studio-btn self-start" disabled={disabled} onClick={() => shotLength.onChange(fitSec)}
            title={shotLength.scope === 'next' ? 'Make the shot as long as the clip. The next shot starts earlier.' : 'Make the shot as long as the clip. Later shots move up, so the film gets shorter.'}>
            Shorten shot to {roundSec(fitSec)} s
          </button>
        )}
      </>)}
    </div>
  );
}
