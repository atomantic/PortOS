// Tracks brush and rectangle gestures and renders their masks at the source's natural size.
import { useCallback, useRef, useState } from 'react';

export function paintMaskShape(ctx, shape, { fill, stroke }) {
  ctx.fillStyle = fill;
  ctx.strokeStyle = stroke;
  if (shape.type === 'rect') {
    const x = Math.min(shape.x0, shape.x1);
    const y = Math.min(shape.y0, shape.y1);
    ctx.fillRect(x, y, Math.abs(shape.x1 - shape.x0), Math.abs(shape.y1 - shape.y0));
  } else {
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.lineWidth = shape.size;
    ctx.beginPath();
    shape.points.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    if (shape.points.length === 1) {
      ctx.arc(shape.points[0].x, shape.points[0].y, shape.size / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.stroke();
    }
  }
}

export function useMaskShapes({ canvasRef, dims, tool, brushSize, onPointAt }) {
  const activePointerIdRef = useRef(null);
  const drawingRef = useRef(null);
  const [shapes, setShapes] = useState([]);
  const [inProgress, setInProgress] = useState(null);

  const toNatural = useCallback((e) => {
    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(canvas.width, (e.clientX - rect.left) * (canvas.width / (rect.width || 1)))),
      y: Math.max(0, Math.min(canvas.height, (e.clientY - rect.top) * (canvas.height / (rect.height || 1)))),
    };
  }, [canvasRef]);

  const handlePointerDown = useCallback((e) => {
    if (e.button > 0 || !dims || activePointerIdRef.current !== null) return;
    e.preventDefault();
    const { x, y } = toNatural(e);
    if (onPointAt?.(x, y) === true) return;
    activePointerIdRef.current = e.pointerId;
    canvasRef.current?.setPointerCapture?.(e.pointerId);
    const shape = tool === 'rect'
      ? { type: 'rect', x0: x, y0: y, x1: x, y1: y }
      : { type: 'brush', size: brushSize, points: [{ x, y }] };
    drawingRef.current = shape;
    setInProgress(shape);
  }, [canvasRef, dims, tool, brushSize, onPointAt, toNatural]);

  const handlePointerMove = useCallback((e) => {
    if (e.pointerId !== activePointerIdRef.current || !drawingRef.current) return;
    e.preventDefault();
    const { x, y } = toNatural(e);
    const cur = drawingRef.current;
    const next = cur.type === 'rect'
      ? { ...cur, x1: x, y1: y }
      : { ...cur, points: [...cur.points, { x, y }] };
    drawingRef.current = next;
    setInProgress(next);
  }, [toNatural]);

  const finishShape = useCallback((e) => {
    if (e.pointerId !== activePointerIdRef.current) return;
    activePointerIdRef.current = null;
    const shape = drawingRef.current;
    if (!shape) return;
    drawingRef.current = null;
    setInProgress(null);
    setShapes((prev) => [...prev, shape]);
  }, []);

  const undo = useCallback(() => setShapes((prev) => prev.slice(0, -1)), []);

  const clear = useCallback(({ hideInProgress = false } = {}) => {
    setShapes([]);
    // The video toolbar clears the preview while allowing a captured gesture to finish.
    if (hideInProgress) setInProgress(null);
  }, []);

  const renderMask = useCallback(() => {
    if (!dims || shapes.length === 0) return null;
    const canvas = document.createElement('canvas');
    canvas.width = dims.w;
    canvas.height = dims.h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, dims.w, dims.h);
    for (const shape of shapes) {
      paintMaskShape(ctx, shape, { fill: '#ffffff', stroke: '#ffffff' });
    }
    return canvas;
  }, [dims, shapes]);

  return {
    shapes,
    inProgress,
    pointerHandlers: {
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: finishShape,
      onPointerCancel: finishShape,
    },
    undo,
    clear,
    renderMask,
  };
}
