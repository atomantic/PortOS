/**
 * Interactive video frame scrubber + mask/keypoint painter for Video Object Eraser.
 *
 * Paints translucent red-orange shapes over the live paused `<video>` frame using
 * natural pixel coordinates, and exports an opaque white-on-black PNG data URL
 * (white = erase, black = keep) matching `videoWidth × videoHeight`.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Pause, Play, RotateCcw, Trash2 } from '../icons';

const TOOL_BUTTON = 'px-2.5 py-1 text-xs rounded border transition-colors';
const TOOL_ACTIVE = `${TOOL_BUTTON} bg-port-accent/20 border-port-accent text-white`;
const TOOL_IDLE = `${TOOL_BUTTON} border-port-border text-gray-300 hover:text-white hover:border-port-accent/60`;

const VideoMaskPainter = forwardRef(function VideoMaskPainter({
  videoSrc,
  fps = 24,
  allowKeypoints = false,
  onMaskChange,
  onKeypointsChange,
  onSetStartSec,
  onSetEndSec,
}, ref) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const activePointerIdRef = useRef(null);
  const drawingRef = useRef(null);

  const [dims, setDims] = useState(null);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);

  const [tool, setTool] = useState('brush'); // 'brush' | 'rect' | 'point-pos' | 'point-neg'
  const [brushSize, setBrushSize] = useState(32);
  const [shapes, setShapes] = useState([]);
  const [inProgress, setInProgress] = useState(null);
  const [keypoints, setKeypoints] = useState([]);

  useEffect(() => {
    if (!allowKeypoints && (tool === 'point-pos' || tool === 'point-neg')) {
      setTool('brush');
    }
  }, [allowKeypoints, tool]);

  useEffect(() => {
    onMaskChange?.(shapes.length > 0);
  }, [shapes.length, onMaskChange]);

  useEffect(() => {
    onKeypointsChange?.(keypoints);
  }, [keypoints, onKeypointsChange]);

  const paintShape = useCallback((ctx, shape, { fill, stroke }) => {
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
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !dims) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const allShapes = inProgress ? [...shapes, inProgress] : shapes;
    for (const shape of allShapes) {
      paintShape(ctx, shape, { fill: 'rgba(239, 68, 68, 0.48)', stroke: 'rgba(239, 68, 68, 0.48)' });
    }
    if (allowKeypoints) {
      const radius = Math.max(6, Math.round(Math.min(dims.w, dims.h) * 0.012));
      for (const pt of keypoints) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = pt.type === 'positive' ? 'rgba(34, 197, 94, 0.9)' : 'rgba(239, 68, 68, 0.9)';
        ctx.fill();
        ctx.lineWidth = Math.max(2, Math.round(radius * 0.25));
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
      }
    }
  }, [shapes, inProgress, keypoints, allowKeypoints, dims, paintShape]);

  const toNatural = useCallback((e) => {
    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(canvas.width, (e.clientX - rect.left) * (canvas.width / (rect.width || 1)))),
      y: Math.max(0, Math.min(canvas.height, (e.clientY - rect.top) * (canvas.height / (rect.height || 1)))),
    };
  }, []);

  const handlePointerDown = useCallback((e) => {
    if (!dims || activePointerIdRef.current !== null) return;
    e.preventDefault();
    const { x, y } = toNatural(e);
    if (tool === 'point-pos' || tool === 'point-neg') {
      const type = tool === 'point-pos' ? 'positive' : 'negative';
      setKeypoints((prev) => [...prev, { x: Math.round(x), y: Math.round(y), type }]);
      return;
    }
    activePointerIdRef.current = e.pointerId;
    canvasRef.current?.setPointerCapture?.(e.pointerId);
    const shape = tool === 'rect'
      ? { type: 'rect', x0: x, y0: y, x1: x, y1: y }
      : { type: 'brush', size: brushSize, points: [{ x, y }] };
    drawingRef.current = shape;
    setInProgress(shape);
  }, [dims, tool, brushSize, toNatural]);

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
    if (e && e.pointerId !== activePointerIdRef.current) return;
    activePointerIdRef.current = null;
    const shape = drawingRef.current;
    if (!shape) return;
    drawingRef.current = null;
    setInProgress(null);
    setShapes((prev) => [...prev, shape]);
  }, []);

  const handleUndo = useCallback(() => {
    if ((tool === 'point-pos' || tool === 'point-neg') && keypoints.length > 0) {
      setKeypoints((prev) => prev.slice(0, -1));
      return;
    }
    if (shapes.length > 0) setShapes((prev) => prev.slice(0, -1));
    else if (keypoints.length > 0) setKeypoints((prev) => prev.slice(0, -1));
  }, [tool, shapes.length, keypoints.length]);

  const handleClear = useCallback(() => {
    setShapes([]);
    setInProgress(null);
    setKeypoints([]);
  }, []);

  useImperativeHandle(ref, () => ({
    exportMaskDataUrl: () => {
      if (!dims || shapes.length === 0) return null;
      const offscreen = document.createElement('canvas');
      offscreen.width = dims.w;
      offscreen.height = dims.h;
      const ctx = offscreen.getContext('2d');
      if (!ctx) return null;
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, dims.w, dims.h);
      for (const shape of shapes) {
        paintShape(ctx, shape, { fill: '#ffffff', stroke: '#ffffff' });
      }
      return offscreen.toDataURL('image/png');
    },
    getKeypoints: () => keypoints,
    clear: handleClear,
  }), [dims, shapes, keypoints, paintShape, handleClear]);

  const seekTo = useCallback((sec) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(sec)) return;
    const clamped = Math.max(0, Math.min(duration || 0, sec));
    video.currentTime = clamped;
    setCurrentTime(clamped);
  }, [duration]);

  const stepFrame = useCallback((delta) => {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused) video.pause();
    const step = 1 / (fps > 0 ? fps : 24);
    seekTo((video.currentTime || 0) + delta * step);
  }, [fps, seekTo]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => {});
    else video.pause();
  }, []);

  const canClear = shapes.length > 0 || keypoints.length > 0;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Mask drawing tools">
          <button type="button" onClick={() => setTool('brush')} className={tool === 'brush' ? TOOL_ACTIVE : TOOL_IDLE}>
            Brush
          </button>
          <button type="button" onClick={() => setTool('rect')} className={tool === 'rect' ? TOOL_ACTIVE : TOOL_IDLE}>
            Box
          </button>
          {allowKeypoints && (
            <>
              <button type="button" onClick={() => setTool('point-pos')} className={tool === 'point-pos' ? TOOL_ACTIVE : TOOL_IDLE}>
                + Erase point
              </button>
              <button type="button" onClick={() => setTool('point-neg')} className={tool === 'point-neg' ? TOOL_ACTIVE : TOOL_IDLE}>
                − Keep point
              </button>
            </>
          )}
        </div>
        {tool === 'brush' && (
          <div className="flex items-center gap-1.5 text-xs text-gray-400">
            <label htmlFor="erase-brush-size">Brush</label>
            <input
              id="erase-brush-size"
              type="range"
              min={8}
              max={120}
              step={2}
              value={brushSize}
              onChange={(e) => setBrushSize(Number(e.target.value))}
              className="w-24 accent-port-accent"
            />
            <span className="tabular-nums w-9">{brushSize}px</span>
          </div>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button type="button" onClick={handleUndo} disabled={!canClear} className={`${TOOL_IDLE} disabled:opacity-40 flex items-center gap-1`}>
            <RotateCcw size={12} aria-hidden="true" /> Undo
          </button>
          <button type="button" onClick={handleClear} disabled={!canClear} className={`${TOOL_IDLE} disabled:opacity-40 flex items-center gap-1`}>
            <Trash2 size={12} aria-hidden="true" /> Clear
          </button>
        </div>
      </div>

      <div className="relative bg-black rounded border border-port-border overflow-hidden select-none">
        <video
          ref={videoRef}
          src={videoSrc}
          preload="auto"
          muted
          playsInline
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            if (v.videoWidth > 0 && v.videoHeight > 0) setDims({ w: v.videoWidth, h: v.videoHeight });
            if (Number.isFinite(v.duration) && v.duration > 0) setDuration(v.duration);
          }}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime || 0)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          className="block w-full max-h-[360px] object-contain"
        />
        {dims && (
          <canvas
            ref={canvasRef}
            width={dims.w}
            height={dims.h}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishShape}
            onPointerCancel={finishShape}
            aria-label="Paint mask over the object to erase"
            className="absolute inset-0 w-full h-full touch-none cursor-crosshair"
          />
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button type="button" onClick={togglePlay} className={`${TOOL_IDLE} flex items-center gap-1`} aria-label={playing ? 'Pause clip' : 'Play clip'}>
          {playing ? <Pause size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
          {playing ? 'Pause' : 'Play'}
        </button>
        <button type="button" onClick={() => stepFrame(-1)} className={TOOL_IDLE}>−1f</button>
        <button type="button" onClick={() => stepFrame(1)} className={TOOL_IDLE}>+1f</button>
        <label htmlFor="erase-frame-scrubber" className="sr-only">Scrub video frame</label>
        <input
          id="erase-frame-scrubber"
          type="range"
          min={0}
          max={duration || 0.01}
          step={0.04}
          value={Math.min(currentTime, duration || 0)}
          onChange={(e) => seekTo(Number(e.target.value))}
          className="flex-1 min-w-[120px] accent-port-accent"
        />
        <span className="text-gray-400 tabular-nums">
          {currentTime.toFixed(2)}s / {duration.toFixed(2)}s
        </span>
        {onSetStartSec && (
          <button type="button" onClick={() => onSetStartSec(Number(currentTime.toFixed(2)))} className={TOOL_IDLE}>
            Set start
          </button>
        )}
        {onSetEndSec && (
          <button type="button" onClick={() => onSetEndSec(Number(currentTime.toFixed(2)))} className={TOOL_IDLE}>
            Set end
          </button>
        )}
      </div>
    </div>
  );
});

export default VideoMaskPainter;
