// Accessible pointer- and keyboard-driven splitter between adjacent docked panes.

import { useEffect, useRef, useState } from 'react';

const KEY_STEP = 0.03;
const KEY_STEP_LARGE = 0.08;

export default function DockSplitter({ splitter, onResize, onEqualize }) {
  const { splitId, index, orientation, x, y, width, height, flexTotal, flexWeightSum, valueNow } = splitter;
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef(null);
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;

  useEffect(() => () => cleanupRef.current?.(), []);

  const onPointerDown = (event) => {
    if (event.button > 0) return;
    event.preventDefault();
    cleanupRef.current?.();

    let lastPos = orientation === 'vertical' ? event.clientX : event.clientY;
    const total = Math.max(1, flexTotal);
    const weightSum = flexWeightSum;
    setDragging(true);

    const onMove = (moveEvent) => {
      const pos = orientation === 'vertical' ? moveEvent.clientX : moveEvent.clientY;
      const deltaPx = pos - lastPos;
      if (Math.abs(deltaPx) < 0.5) return;
      lastPos = pos;
      onResizeRef.current(splitId, index, (deltaPx / total) * weightSum);
    };

    const stop = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      cleanupRef.current = null;
      setDragging(false);
    };

    // Attach synchronously on pointerdown so fast swipes never drop the first frames.
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    cleanupRef.current = stop;
  };

  const onKeyDown = (event) => {
    const step = event.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    const isVert = orientation === 'vertical';
    if ((isVert && event.key === 'ArrowLeft') || (!isVert && event.key === 'ArrowUp')) {
      event.preventDefault();
      onResize(splitId, index, -step);
    } else if ((isVert && event.key === 'ArrowRight') || (!isVert && event.key === 'ArrowDown')) {
      event.preventDefault();
      onResize(splitId, index, step);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onEqualize(splitId);
    }
  };

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={orientation}
      aria-label={orientation === 'vertical' ? 'Resize adjacent columns' : 'Resize stacked panes'}
      aria-valuemin={10}
      aria-valuemax={90}
      aria-valuenow={valueNow}
      title="Drag to resize · Double-click or Enter to equalize"
      data-orientation={orientation}
      data-dragging={dragging ? 'true' : undefined}
      className="port-dock-splitter touch-none"
      style={{ left: x, top: y, width, height }}
      onPointerDown={onPointerDown}
      onDoubleClick={() => onEqualize(splitId)}
      onKeyDown={onKeyDown}
    >
      <span className="port-dock-splitter-grip" aria-hidden="true" />
    </div>
  );
}
