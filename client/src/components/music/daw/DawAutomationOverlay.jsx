/** Interactive SVG breakpoint automation overlay for DAW lanes, buses, and master. */

import { memo, useEffect, useRef, useState } from 'react';
import {
  AUTOMATION_META, SNAP_MODES, automationCurveOf, automationRange, clampAutomationValue,
  deleteAutomationPoint, moveAutomationPoint, snapSeconds, toggleAutomationPointShape,
  upsertAutomationPoint,
} from './dawArrangement.js';

/** Compact one-line gesture legend rendered above the timeline ruler while automation editing is active. */
export function AutomationGestureBar({ snap = 'beat' }) {
  const snapLabel = SNAP_MODES.find((mode) => mode.id === snap)?.label ?? snap;
  return (
    <div
      role="note"
      aria-label="Automation gestures"
      className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-0.5 border-b border-port-border bg-port-bg/90 px-2.5 py-1 text-[11px] text-port-text-muted"
    >
      <span>
        <strong className="font-medium text-port-text">Automation:</strong> Click to add · Drag to move (Alt free, Shift fine) · Click/Right-click linear/hold · Double-click delete
      </span>
      <span className="shrink-0 font-mono text-[10px] uppercase tracking-wider text-port-text-muted tabular-nums">
        Snap: {snapLabel}
      </span>
    </div>
  );
}

const DRAG_SLOP_PX = 3;
// A click toggles a point's shape only after this window, so a double-click can cancel it before it lands.
// Matches the common OS double-click interval.
const DOUBLE_CLICK_WINDOW_MS = 500;
const TOP_PAD = 8;
const BOTTOM_PAD = 92;
const USABLE_SPAN = BOTTOM_PAD - TOP_PAD;

function formatAutomationValue(value, target) {
  if (target === 'muted') return value >= 0.5 ? 'Muted' : 'On';
  if (target === 'pan') {
    if (Math.abs(value) < 0.005) return 'C';
    return `${value < 0 ? 'L' : 'R'}${Math.round(Math.abs(value) * 100)}`;
  }
  const rounded = Math.round(value * 10) / 10;
  return `${rounded > 0 ? '+' : ''}${rounded} dB`;
}

function valueToY(value, target, ownerKind) {
  const { min, max } = automationRange(target, ownerKind);
  const norm = max > min ? (value - min) / (max - min) : 0;
  return BOTTOM_PAD - Math.min(1, Math.max(0, norm)) * USABLE_SPAN;
}

function clientYToValue(clientY, rect, target, ownerKind, { fine = false, startY = null, startValue = null } = {}) {
  const { min, max } = automationRange(target, ownerKind);
  if (fine && startY !== null && startValue !== null && target !== 'muted') {
    const dy = clientY - startY;
    const usablePx = Math.max(1, rect.height * (USABLE_SPAN / 100));
    const deltaNorm = -(dy / usablePx) * 0.2;
    return clampAutomationValue(startValue + deltaNorm * (max - min), target, ownerKind);
  }
  const frac = (clientY - rect.top) / Math.max(1, rect.height);
  const norm = (BOTTOM_PAD / 100 - frac) / (USABLE_SPAN / 100);
  return clampAutomationValue(min + Math.min(1, Math.max(0, norm)) * (max - min), target, ownerKind);
}

function buildCurvePath(points, width, pxPerSec, target, ownerKind) {
  if (!points.length) return '';
  const y0 = valueToY(points[0].value, target, ownerKind);
  const parts = [`M 0 ${y0}`, `L ${points[0].atSec * pxPerSec} ${y0}`];
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const x1 = p1.atSec * pxPerSec;
    const y1 = valueToY(p1.value, target, ownerKind);
    if (p0.shape === 'hold') {
      parts.push(`L ${x1} ${valueToY(p0.value, target, ownerKind)}`, `L ${x1} ${y1}`);
    } else {
      parts.push(`L ${x1} ${y1}`);
    }
  }
  const lastY = valueToY(points[points.length - 1].value, target, ownerKind);
  parts.push(`L ${width} ${lastY}`);
  return parts.join(' ');
}

const DawAutomationOverlay = memo(function DawAutomationOverlay({
  owner, ownerKind = 'lane', ownerName, target = 'gainDb', color = '#3b82f6',
  session, seconds, width, pxPerSec, snap, interactive = true, onCommit,
}) {
  const containerRef = useRef(null);
  const [drag, setDrag] = useState(null); // { index, startX, startY, startPoint, preview, moved }
  // The one click toggle waiting out the double-click window: { atSec, value, timer }.
  // It names the clicked point rather than holding a curve, since the curve can change before the window ends.
  const pendingToggle = useRef(null);
  const curve = automationCurveOf(owner, target);
  const latestCurve = useRef(curve);
  latestCurve.current = curve;
  const takePendingToggle = () => {
    const pending = pendingToggle.current;
    pendingToggle.current = null;
    if (pending) clearTimeout(pending.timer);
    return pending;
  };
  // Points are matched by place, not index: an edit in the window can shift the indexes.
  const isSamePoint = (pt, pending) => pt?.atSec === pending.atSec && pt.value === pending.value;
  // The latest curve with the waiting toggle applied, or null when that point is gone (nothing to commit).
  const toggledCurve = (pending) => {
    const base = latestCurve.current;
    const index = base?.points?.findIndex((pt) => isSamePoint(pt, pending)) ?? -1;
    return index >= 0 ? toggleAutomationPointShape(base, index, target) : null;
  };
  // Commit the waiting toggle now, if any.
  const flushPendingToggle = () => {
    const pending = takePendingToggle();
    const next = pending && toggledCurve(pending);
    if (next) onCommit(next);
  };
  // A click on another point in the window lands now; the same point is a double-click in progress.
  const dismissPendingToggle = (index) => {
    const waiting = pendingToggle.current;
    if (waiting && isSamePoint(latestCurve.current?.points?.[index], waiting)) takePendingToggle();
    else flushPendingToggle();
  };
  // For an edit that commits its own curve: the same point is a double-click (cancel), another point's toggle folds into that edit.
  const takeWaitingBase = (index) => {
    const pending = takePendingToggle();
    if (!pending || isSamePoint(latestCurve.current?.points?.[index], pending)) return latestCurve.current;
    return toggledCurve(pending) ?? latestCurve.current;
  };
  // For an edit that keeps the point (arrow keys): the waiting toggle always folds into that edit.
  const settleWaitingToggle = () => {
    const pending = takePendingToggle();
    return (pending && toggledCurve(pending)) || latestCurve.current;
  };
  const scheduleToggle = (index) => {
    const point = curve.points[index];
    const pending = { atSec: point.atSec, value: point.value, timer: null };
    pending.timer = setTimeout(() => {
      pendingToggle.current = null;
      const next = toggledCurve(pending);
      if (next) onCommit(next);
    }, DOUBLE_CLICK_WINDOW_MS);
    pendingToggle.current = pending;
  };
  // A toggle waiting on a removed row's parameter is dropped, as on unmount.
  useEffect(() => () => takePendingToggle(), [target]);
  const activeCurve = drag?.preview ?? curve;
  const points = activeCurve?.points ?? [];
  const enabled = activeCurve ? activeCurve.enabled : true;
  const manualFallback = target === 'muted' ? (owner?.muted ? 1 : 0) : (owner?.[target] ?? 0);
  const manualY = valueToY(manualFallback, target, ownerKind);
  const zeroY = valueToY(0, target, ownerKind);
  const targetLabel = AUTOMATION_META[target]?.label ?? target;

  if (!interactive && !points.length) return null;

  const timeAt = (clientX, rect, altKey) => {
    const raw = Math.max(0, Math.min(seconds, (clientX - rect.left) / pxPerSec));
    return snapSeconds(raw, session, altKey ? 'off' : snap);
  };

  const handleSurfacePointerDown = (event) => {
    if (!interactive || event.button > 0) return;
    if (event.target.closest('[data-automation-point]')) return;
    event.stopPropagation();
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const atSec = timeAt(event.clientX, rect, event.altKey);
    const value = clientYToValue(event.clientY, rect, target, ownerKind);
    const next = upsertAutomationPoint(curve, { atSec, value, shape: target === 'muted' ? 'hold' : 'linear' }, target, ownerKind);
    onCommit(next);
  };

  const handlePointPointerDown = (index) => (event) => {
    dismissPendingToggle(index);
    if (!interactive || event.button > 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({
      index,
      startX: event.clientX,
      startY: event.clientY,
      startPoint: points[index],
      preview: curve,
      moved: false,
    });
  };

  const handlePointPointerMove = (event) => {
    if (!drag) return;
    event.stopPropagation();
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const atSec = timeAt(event.clientX, rect, event.altKey);
    const value = clientYToValue(event.clientY, rect, target, ownerKind, {
      fine: event.shiftKey,
      startY: drag.startY,
      startValue: drag.startPoint.value,
    });
    const preview = moveAutomationPoint(curve, drag.index, { atSec, value }, target, ownerKind);
    setDrag({ ...drag, preview, moved: true });
  };

  const handlePointPointerUp = (event) => {
    if (!drag) return;
    event.stopPropagation();
    const finished = drag;
    setDrag(null);
    if (finished.moved) {
      takePendingToggle();
      onCommit(finished.preview);
    } else if (target !== 'muted') {
      dismissPendingToggle(finished.index);
      scheduleToggle(finished.index);
    }
  };

  const handlePointKeyDown = (index) => (event) => {
    if (!interactive || !curve) return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      onCommit(deleteAutomationPoint(takeWaitingBase(index), index));
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      const base = takeWaitingBase(index);
      if (target !== 'muted') onCommit(toggleAutomationPointShape(base, index, target));
      return;
    }
    const { min, max } = automationRange(target, ownerKind);
    const valStep = target === 'muted' ? 1 : (max - min) * (event.shiftKey ? 0.01 : 0.05);
    const timeStep = event.shiftKey ? 0.05 : 0.25;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      const base = settleWaitingToggle();
      const pt = base.points[index];
      if (!pt) return;
      const delta = event.key === 'ArrowUp' ? valStep : -valStep;
      onCommit(moveAutomationPoint(base, index, { atSec: pt.atSec, value: pt.value + delta }, target, ownerKind));
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      const base = settleWaitingToggle();
      const pt = base.points[index];
      if (!pt) return;
      const delta = event.key === 'ArrowRight' ? timeStep : -timeStep;
      onCommit(moveAutomationPoint(base, index, { atSec: pt.atSec + delta, value: pt.value }, target, ownerKind));
    }
  };

  const path = buildCurvePath(points, width, pxPerSec, target, ownerKind);

  return (
    <div
      ref={containerRef}
      data-automation-overlay={target}
      aria-label={`${ownerName} ${targetLabel} automation`}
      role={interactive ? 'region' : undefined}
      className={`absolute inset-0 z-15 ${interactive ? 'cursor-crosshair bg-port-bg/25' : 'pointer-events-none'}`}
      style={{ width }}
      onPointerDown={handleSurfacePointerDown}
    >
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
        viewBox={`0 0 ${Math.max(1, width)} 100`}
        preserveAspectRatio="none"
      >
        {target !== 'muted' && (
          <line x1={0} y1={zeroY} x2={width} y2={zeroY} stroke="currentColor" strokeOpacity={0.2} strokeDasharray="3 3" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        )}
        {!points.length ? (
          <line x1={0} y1={manualY} x2={width} y2={manualY} stroke={color} strokeOpacity={0.45} strokeDasharray="4 4" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        ) : (
          <path
            d={path}
            fill="none"
            stroke={color}
            strokeOpacity={enabled ? 0.95 : 0.4}
            strokeDasharray={enabled ? undefined : '5 4'}
            strokeWidth={interactive ? 2 : 1.5}
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
      {interactive && points.map((point, index) => {
        const left = point.atSec * pxPerSec;
        const topPct = valueToY(point.value, target, ownerKind);
        const isHold = point.shape === 'hold';
        const isDragging = drag?.index === index;
        const label = `${ownerName} ${targetLabel} point ${index + 1} at ${point.atSec.toFixed(2)}s, ${formatAutomationValue(point.value, target)}, ${point.shape}`;
        return (
          <button
            key={index}
            type="button"
            data-automation-point={index}
            data-shape={point.shape}
            aria-label={label}
            title={`${formatAutomationValue(point.value, target)} @ ${point.atSec.toFixed(2)}s (${point.shape})`}
            className={`absolute z-20 h-3 w-3 -translate-x-1/2 -translate-y-1/2 touch-none border border-port-bg transition-transform hover:scale-125 focus-visible:scale-125 focus-visible:outline-2 focus-visible:outline-port-accent pointer-coarse:h-5 pointer-coarse:w-5 ${isHold ? 'rounded-none' : 'rounded-full'} ${isDragging ? 'scale-125 ring-2 ring-port-accent' : ''}`}
            style={{ left, top: `${topPct}%`, backgroundColor: enabled ? color : 'var(--port-text-muted, #94a3b8)' }}
            onPointerDown={handlePointPointerDown(index)}
            onPointerMove={handlePointPointerMove}
            onPointerUp={handlePointPointerUp}
            onPointerCancel={() => setDrag(null)}
            onDoubleClick={(event) => {
              event.stopPropagation();
              setDrag(null);
              onCommit(deleteAutomationPoint(takeWaitingBase(index), index));
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              const base = takeWaitingBase(index);
              if (target !== 'muted') onCommit(toggleAutomationPointShape(base, index, target));
            }}
            onKeyDown={handlePointKeyDown(index)}
          />
        );
      })}
      {drag?.moved && (
        <span
          role="status"
          className="pointer-events-none absolute z-30 -translate-x-1/2 -translate-y-full rounded bg-port-bg/95 px-1.5 py-0.5 font-mono text-[10px] text-port-text shadow ring-1 ring-port-border"
          style={{
            left: drag.preview.points[drag.index].atSec * pxPerSec,
            top: `${Math.max(16, valueToY(drag.preview.points[drag.index].value, target, ownerKind))}%`,
          }}
        >
          {formatAutomationValue(drag.preview.points[drag.index].value, target)}
        </span>
      )}
    </div>
  );
});

export default DawAutomationOverlay;
