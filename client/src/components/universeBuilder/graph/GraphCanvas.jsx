/**
 * The Universe Builder graph canvas: force/radial/timeline layout, pan + zoom,
 * node drag, hover tooltip and selection.
 *
 * Positions live on the node objects the parent hands down (the simulation
 * mutates them in place), so toggling a filter or switching layout keeps the
 * graph where the user left it instead of re-scattering it.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, Minus, Plus } from '../../icons';
import {
  GRAPH_KINDS, GRAPH_KIND_ORDER, edgeDef, hexToRgba, kindDef, nodeInitials,
} from '../../../lib/universeGraphModel';
import {
  applyAnchors, computeFit, hitTest, radiusFor, seedPositions, settleLayout,
  stepLayout, syncSettleBudget, timelineGeometry, toScreen,
} from '../../../lib/universeGraphLayout';
import InlineStatus from '../../ui/InlineStatus';

const ALPHA_MIN = 0.003;
const ZOOM_STEP = 1.3;
const MIN_ZOOM = 0.15;
const MAX_ZOOM = 6;
// A drag under this many pixels is a click, not a pan — otherwise a slightly
// shaky click on a node never selects it.
const CLICK_SLOP_PX = 3;
const KEY_PAN_PX = 60;

const LABELLED_KINDS = new Set(['character', 'place', 'series']);
const LABEL_FONT_FAMILY = '-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif';
const MEASURE_LABEL_FONT = `11px ${LABEL_FONT_FAMILY}`;
const LABEL_GRID_CELL_W = 128;
const LABEL_GRID_CELL_H = 32;

const rectsOverlap = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

/**
 * Uniform 2D screen-space grid for O(1) amortized label overlap culling.
 * Wide labels insert into every covered cell so adjacent checks never miss.
 */
export function createLabelGrid(cellWidth = LABEL_GRID_CELL_W, cellHeight = LABEL_GRID_CELL_H) {
  const rows = new Map();

  const tryPlace = (rect, pinned = false) => {
    const gx0 = Math.floor(rect.x0 / cellWidth);
    const gx1 = Math.floor(rect.x1 / cellWidth);
    const gy0 = Math.floor(rect.y0 / cellHeight);
    const gy1 = Math.floor(rect.y1 / cellHeight);
    if (!Number.isFinite(gx0) || !Number.isFinite(gx1) || !Number.isFinite(gy0) || !Number.isFinite(gy1)) {
      return pinned;
    }

    if (!pinned) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const row = rows.get(gy);
        if (!row) continue;
        for (let gx = gx0; gx <= gx1; gx += 1) {
          const cell = row.get(gx);
          if (!cell) continue;
          for (let i = 0; i < cell.length; i += 1) {
            if (rectsOverlap(rect, cell[i])) return false;
          }
        }
      }
    }

    for (let gy = gy0; gy <= gy1; gy += 1) {
      let row = rows.get(gy);
      if (!row) {
        row = new Map();
        rows.set(gy, row);
      }
      for (let gx = gx0; gx <= gx1; gx += 1) {
        let cell = row.get(gx);
        if (!cell) {
          cell = [];
          row.set(gx, cell);
        }
        cell.push(rect);
      }
    }
    return true;
  };

  return { tryPlace };
}

/**
 * Single-pass O(I + S) derivation of timeline series bands.
 * Skips series with zero issues while preserving original series index parity
 * for alternating band opacity.
 */
export function buildTimelineBands(series, issues) {
  if (!series.length || !issues.length) return [];
  const spans = new Map();
  for (let i = 0; i < issues.length; i += 1) {
    const issue = issues[i];
    const existing = spans.get(issue.seriesId);
    if (existing) {
      existing.lastIndex = issue.index;
    } else {
      spans.set(issue.seriesId, { firstIndex: issue.index, lastIndex: issue.index });
    }
  }
  const bands = [];
  for (let i = 0; i < series.length; i += 1) {
    const s = series[i];
    const span = spans.get(s.id);
    if (!span) continue;
    bands.push({
      name: s.name,
      firstIndex: span.firstIndex,
      lastIndex: span.lastIndex,
      fillAlpha: 0.05 + (i % 2) * 0.03,
    });
  }
  return bands;
}

export function drawGraph(ctx, {
  view, width, height, orderedNodes, edges, degree, match, near,
  selectedId, hoveredId, activeId, timeIndex, layout, totalIssues, timelineBands,
  kinds, dpr, labelWidthCache,
}) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const ghost = (node) => timeIndex != null && (node.firstIssue || 0) > timeIndex;
  const highlightId = selectedId || hoveredId;

  ctx.save();
  ctx.translate(view.x, view.y);
  ctx.scale(view.k, view.k);

  if (layout === 'timeline' && totalIssues > 0) {
    // Series bands + kind lane labels sit under the nodes so the strip reads
    // as a chart rather than a scatter.
    const { width: TW, laneHeight, top } = timelineGeometry;
    ctx.font = `${11 / view.k}px -apple-system, Segoe UI, sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    for (const band of timelineBands) {
      const x0 = (band.firstIndex / totalIssues) * TW - TW / 2;
      const x1 = ((band.lastIndex + 1) / totalIssues) * TW - TW / 2;
      ctx.fillStyle = hexToRgba(GRAPH_KINDS.series.color, band.fillAlpha);
      ctx.fillRect(x0, top - 50, x1 - x0, GRAPH_KIND_ORDER.length * laneHeight + 100);
      ctx.fillStyle = '#6b7280';
      ctx.fillText(band.name, x0 + 6, top - 34);
    }
    GRAPH_KIND_ORDER.forEach((kind, lane) => {
      if (!kinds.has(kind)) return;
      ctx.fillStyle = hexToRgba(GRAPH_KINDS[kind].color, 0.5);
      ctx.fillText(GRAPH_KINDS[kind].label, -TW / 2 - 150, lane * laneHeight + top + 4);
      ctx.strokeStyle = 'rgba(255,255,255,0.04)';
      ctx.beginPath();
      ctx.moveTo(-TW / 2 - 150, lane * laneHeight + top + 30);
      ctx.lineTo(TW / 2 + 60, lane * laneHeight + top + 30);
      ctx.stroke();
    });
  }

  ctx.lineCap = 'round';
  for (const edge of edges) {
    const def = edgeDef(edge.type);
    let alpha = def.group === 'relationship' ? 0.7 : def.group === 'attachment' ? 0.45 : 0.22;
    if (near) {
      alpha = near.has(edge.source) && near.has(edge.target)
        && (edge.source === highlightId || edge.target === highlightId) ? 0.95 : 0.05;
    }
    if (ghost(edge.sourceNode) || ghost(edge.targetNode)
      || (timeIndex != null && (edge.since || 0) > timeIndex)) alpha *= 0.15;
    if (match && !(match.has(edge.source) || match.has(edge.target))) alpha *= 0.2;
    ctx.strokeStyle = hexToRgba(def.color, alpha);
    ctx.lineWidth = (def.group === 'relationship' ? 1.6 : def.group === 'appearance' ? 1 : 0.7) / Math.sqrt(view.k);
    ctx.setLineDash(def.dashed ? [4 / view.k, 4 / view.k] : []);
    ctx.beginPath();
    ctx.moveTo(edge.sourceNode.x, edge.sourceNode.y);
    if (def.group === 'relationship') {
      // Bow typed links so a mutual pair draws as two arcs, not one line.
      const mx = (edge.sourceNode.x + edge.targetNode.x) / 2;
      const my = (edge.sourceNode.y + edge.targetNode.y) / 2;
      const dx = edge.targetNode.x - edge.sourceNode.x;
      const dy = edge.targetNode.y - edge.sourceNode.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const off = Math.min(18, d * 0.12);
      ctx.quadraticCurveTo(mx - (dy / d) * off, my + (dx / d) * off, edge.targetNode.x, edge.targetNode.y);
    } else ctx.lineTo(edge.targetNode.x, edge.targetNode.y);
    ctx.stroke();
    if (edge.directed && alpha > 0.3) {
      const dx = edge.targetNode.x - edge.sourceNode.x;
      const dy = edge.targetNode.y - edge.sourceNode.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const r = radiusFor(edge.targetNode, degree.get(edge.target) || 0) + 2;
      const ax = edge.targetNode.x - (dx / d) * r;
      const ay = edge.targetNode.y - (dy / d) * r;
      const size = 5 / Math.sqrt(view.k);
      ctx.fillStyle = hexToRgba(def.color, alpha);
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(ax - (dx / d) * size - (dy / d) * size * 0.6, ay - (dy / d) * size + (dx / d) * size * 0.6);
      ctx.lineTo(ax - (dx / d) * size + (dy / d) * size * 0.6, ay - (dy / d) * size - (dx / d) * size * 0.6);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.setLineDash([]);

  // Labels are placed in screen space and culled on overlap, highest priority
  // first — otherwise a dense cast renders as a wall of overlapping names.
  const labelFont = `${11 / view.k}px ${LABEL_FONT_FAMILY}`;
  const labelGrid = createLabelGrid();
  const labelFits = (node, r) => {
    let textWidth = labelWidthCache.get(node.name);
    if (textWidth === undefined) {
      ctx.font = MEASURE_LABEL_FONT;
      textWidth = ctx.measureText(node.name).width;
      labelWidthCache.set(node.name, textWidth);
    }
    const w = textWidth + 6;
    const [sx, sy] = toScreen(view, node.x, node.y + r);
    const rect = { x0: sx - w / 2, y0: sy + 2, x1: sx + w / 2, y1: sy + 16 };
    const pinned = node.id === selectedId || node.id === hoveredId;
    return labelGrid.tryPlace(rect, pinned);
  };

  const labelPass = [];
  for (const node of orderedNodes) {
    const color = kindDef(node.kind).color;
    const r = radiusFor(node, degree.get(node.id) || 0);
    let alpha = 1;
    if (near && !near.has(node.id)) alpha = 0.18;
    if (match && !match.has(node.id)) alpha = Math.min(alpha, 0.15);
    const isGhost = ghost(node);
    if (isGhost) alpha *= 0.25;
    const isSelected = node.id === selectedId;
    const isHovered = node.id === hoveredId;

    if (node.kind === 'image' || node.kind === 'composite' || node.kind === 'moodboard') {
      ctx.fillStyle = hexToRgba(color, alpha * 0.85);
      ctx.strokeStyle = hexToRgba('#ffffff', alpha * 0.35);
      ctx.lineWidth = 0.8 / view.k;
      const rr = r * 1.1;
      ctx.beginPath();
      ctx.roundRect(node.x - rr, node.y - rr, rr * 2, rr * 2, 1.5);
      ctx.fill();
      ctx.stroke();
    } else {
      if (node.hasImage) {
        const g = ctx.createRadialGradient(node.x - r * 0.35, node.y - r * 0.35, r * 0.1, node.x, node.y, r);
        g.addColorStop(0, hexToRgba('#ffffff', alpha * 0.35));
        g.addColorStop(0.5, hexToRgba(color, alpha * 0.9));
        g.addColorStop(1, hexToRgba(color, alpha * 0.55));
        ctx.fillStyle = g;
      } else ctx.fillStyle = hexToRgba(color, alpha * 0.28);
      ctx.beginPath();
      ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = (node.hasImage ? 1.6 : 1.2) / Math.sqrt(view.k);
      ctx.strokeStyle = hexToRgba(color, alpha);
      if (isGhost) ctx.setLineDash([2 / view.k, 3 / view.k]);
      ctx.stroke();
      ctx.setLineDash([]);
      if (node.kind === 'character' && r * view.k > 9) {
        ctx.fillStyle = hexToRgba('#ffffff', alpha * (node.hasImage ? 0.95 : 0.75));
        ctx.font = `600 ${Math.max(6, r * 0.85)}px -apple-system, Segoe UI, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(nodeInitials(node.name), node.x, node.y + 0.5);
      }
    }
    if (node.locked) {
      ctx.fillStyle = hexToRgba('#2563eb', alpha);
      ctx.beginPath();
      ctx.arc(node.x + r * 0.75, node.y - r * 0.75, 2.2 / Math.sqrt(view.k), 0, Math.PI * 2);
      ctx.fill();
    }
    if (isSelected || isHovered) {
      ctx.strokeStyle = isSelected ? '#ffffff' : hexToRgba('#ffffff', 0.6);
      ctx.lineWidth = 2 / view.k;
      ctx.beginPath();
      ctx.arc(node.x, node.y, r + 3.5 / view.k, 0, Math.PI * 2);
      ctx.stroke();
    }
    const isActive = node.id === activeId;
    if (isActive) {
      // Keyboard cursor: dashed so it reads distinctly from selection/hover.
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 2 / view.k;
      ctx.setLineDash([4 / view.k, 3 / view.k]);
      ctx.beginPath();
      ctx.arc(node.x, node.y, r + 6 / view.k, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    const wantsLabel = isSelected || isHovered || isActive
      || (near && near.has(node.id)) || (match && match.has(node.id))
      || node.kind === 'character' || (LABELLED_KINDS.has(node.kind) && view.k > 0.75)
      || view.k > 1.6;
    if (wantsLabel && alpha > 0.2 && labelFits(node, r)) labelPass.push([node, r, alpha, isSelected]);
  }
  for (const [node, r, alpha, isSelected] of labelPass) {
    ctx.font = (isSelected ? '600 ' : '') + labelFont;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const ly = node.y + r + 3 / view.k;
    ctx.lineWidth = 3 / view.k;
    ctx.strokeStyle = 'rgba(30,30,30,0.85)';
    ctx.lineJoin = 'round';
    ctx.strokeText(node.name, node.x, ly);
    ctx.fillStyle = isSelected
      ? '#ffffff'
      : hexToRgba(node.kind === 'issue' || node.kind === 'image' ? '#6b7280' : '#d1d5db', alpha);
    ctx.fillText(node.name, node.x, ly);
  }
  ctx.restore();
}

export default function GraphCanvas({
  index, visible, layout, kinds, selectedId, hoveredId, focusId, timeIndex,
  loading, statsLabel, resetToken, onSelect, onHover, onFocus,
}) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const viewRef = useRef({ x: 0, y: 0, k: 1 });
  const alphaRef = useRef(1);
  const dragRef = useRef(null);
  // Seeded false, not true: every mount path below calls markDirty() before the
  // first frame, so an initial `true` would be a second, redundant source of
  // truth for "needs a repaint".
  const dirtyRef = useRef(false);
  const sizeRef = useRef({ width: 0, height: 0, dpr: 1 });
  const fitPendingRef = useRef(true);
  const seededRef = useRef(null);
  const settledRef = useRef(false);
  const labelWidthCacheRef = useRef(new Map());
  const [cursor, setCursor] = useState('grab');
  const [tip, setTip] = useState(null);
  const [legendOpen, setLegendOpen] = useState(true);
  // Keyboard cursor over visible.nodes; independent of selection so arrowing
  // around never changes the inspector until Enter.
  const [activeId, setActiveId] = useState(null);

  const highlightId = selectedId || hoveredId;
  const near = useMemo(() => {
    if (!highlightId) return null;
    const links = index.adjacency.get(highlightId) || [];
    const ids = new Set([highlightId]);
    for (let i = 0; i < links.length; i += 1) {
      const e = links[i];
      ids.add(e.source === highlightId ? e.target : e.source);
    }
    return ids;
  }, [highlightId, index.adjacency]);

  const orderedNodes = useMemo(() => {
    const priority = (node) => {
      if (node.id === selectedId || node.id === hoveredId) return 3;
      if ((near && near.has(node.id)) || (visible.match && visible.match.has(node.id))) return 2;
      return 0;
    };
    return visible.nodes.slice().sort((a, b) =>
      priority(b) - priority(a) || (visible.degree.get(b.id) || 0) - (visible.degree.get(a.id) || 0));
  }, [visible.nodes, visible.degree, visible.match, near, selectedId, hoveredId]);

  const timelineBands = useMemo(
    () => buildTimelineBands(index.series, index.issues),
    [index.series, index.issues],
  );

  // Everything the draw + step passes need, refreshed each render without
  // restarting the animation loop.
  const frame = useRef({});
  frame.current = {
    index, visible, layout, kinds, selectedId, hoveredId, activeId, timeIndex,
    near, orderedNodes, timelineBands,
  };

  const markDirty = useCallback(() => { dirtyRef.current = true; }, []);

  const fit = useCallback(() => {
    const { width, height } = sizeRef.current;
    viewRef.current = computeFit(visible.nodes, { width, height, layout });
    markDirty();
  }, [visible.nodes, layout, markDirty]);

  // Seed once per loaded graph, re-anchor on every layout switch, then settle
  // synchronously so the first paint shows a resolved shape rather than an
  // expanding blob. Re-seeding is deliberately per-GRAPH: a filter change must
  // not scatter the layout the user has been reading.
  useLayoutEffect(() => {
    if (seededRef.current !== index) {
      seededRef.current = index;
      labelWidthCacheRef.current.clear();
      seedPositions(index.nodes);
    }
    applyAnchors(index.nodes, layout, { totalIssues: index.totalIssues });
    let remainingAlpha = 0;
    settleLayout(visible.nodes, visible.edges, {
      layout,
      degree: visible.degree,
      maxIterations: syncSettleBudget(visible.nodes.length, layout),
      onComplete: ({ alpha, converged }) => {
        remainingAlpha = converged ? 0 : alpha;
      },
    });
    alphaRef.current = remainingAlpha;
    const { width, height } = sizeRef.current;
    if (remainingAlpha > ALPHA_MIN && width && height) {
      viewRef.current = computeFit(visible.nodes, { width, height, layout });
    }
    fitPendingRef.current = true;
    settledRef.current = true;
    markDirty();
    // Dependency list is intentionally partial.
  }, [index, layout]);

  // A filter / focus change re-heats the simulation gently and refits — but not
  // in the same commit the effect above already settled, or the first paint
  // would immediately jiggle out of the shape it just resolved to.
  useEffect(() => {
    if (settledRef.current) { settledRef.current = false; return; }
    alphaRef.current = Math.max(alphaRef.current, 0.5);
    fitPendingRef.current = true;
    markDirty();
  }, [visible.nodes, visible.edges, focusId, markDirty]);

  useEffect(() => { markDirty(); }, [selectedId, hoveredId, activeId, timeIndex, markDirty]);

  // "Reset view" from the toolbar — refit on the next frame rather than
  // reaching into the canvas from the parent.
  useEffect(() => {
    if (!resetToken) return;
    fitPendingRef.current = true;
    markDirty();
  }, [resetToken, markDirty]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return undefined;
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const width = wrap.clientWidth;
      const height = wrap.clientHeight;
      if (!width || !height) return;
      sizeRef.current = { width, height, dpr };
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      if (alphaRef.current > ALPHA_MIN) {
        viewRef.current = computeFit(frame.current.visible.nodes, { width, height, layout: frame.current.layout });
      }
      fitPendingRef.current = true;
      markDirty();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [markDirty]);

  useEffect(() => {
    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const { width, height, dpr } = sizeRef.current;
      const canvas = canvasRef.current;
      if (!canvas || !width) return;
      const f = frame.current;
      if (alphaRef.current > ALPHA_MIN) {
        alphaRef.current = stepLayout(f.visible.nodes, f.visible.edges, {
          alpha: alphaRef.current,
          layout: f.layout,
          degree: f.visible.degree,
          dragId: dragRef.current?.node?.id || null,
          aspect: Math.min(2, width / height),
        });
        markDirty();
        if (fitPendingRef.current && alphaRef.current < 0.01) {
          fitPendingRef.current = false;
          viewRef.current = computeFit(f.visible.nodes, { width, height, layout: f.layout });
        }
      } else if (fitPendingRef.current) {
        fitPendingRef.current = false;
        viewRef.current = computeFit(f.visible.nodes, { width, height, layout: f.layout });
        markDirty();
      }
      if (!dirtyRef.current) return;
      dirtyRef.current = false;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      drawGraph(ctx, {
        view: viewRef.current,
        width,
        height,
        dpr,
        orderedNodes: f.orderedNodes,
        edges: f.visible.edges,
        degree: f.visible.degree,
        match: f.visible.match,
        near: f.near,
        selectedId: f.selectedId,
        hoveredId: f.hoveredId,
        activeId: f.activeId,
        timeIndex: f.timeIndex,
        layout: f.layout,
        totalIssues: f.index.totalIssues,
        timelineBands: f.timelineBands,
        kinds: f.kinds,
        labelWidthCache: labelWidthCacheRef.current,
      });
    };
    loop();
    return () => cancelAnimationFrame(raf);
    // markDirty is a stable useCallback, so listing it can't restart the loop.
  }, [markDirty]);

  const pointAt = (event) => {
    const rect = canvasRef.current.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };

  const zoomAt = useCallback((sx, sy, factor) => {
    const view = viewRef.current;
    const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.k * factor));
    const ratio = k / view.k;
    viewRef.current = { k, x: sx - (sx - view.x) * ratio, y: sy - (sy - view.y) * ratio };
    markDirty();
  }, [markDirty]);

  // React routes wheel through a passive root listener, so preventDefault has
  // to come from a native non-passive listener on the canvas itself.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const onWheel = (event) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      zoomAt(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * 0.0015));
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  const handleDown = (event) => {
    const [sx, sy] = pointAt(event);
    const node = hitTest(visible.nodes, viewRef.current, sx, sy, visible.degree);
    dragRef.current = { sx, sy, x0: viewRef.current.x, y0: viewRef.current.y, node, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
    setCursor('grabbing');
  };

  const handleMove = (event) => {
    const [sx, sy] = pointAt(event);
    const drag = dragRef.current;
    if (drag) {
      const dx = sx - drag.sx;
      const dy = sy - drag.sy;
      if (Math.abs(dx) + Math.abs(dy) > CLICK_SLOP_PX) drag.moved = true;
      if (drag.node) {
        const view = viewRef.current;
        drag.node.x = (sx - view.x) / view.k;
        drag.node.y = (sy - view.y) / view.k;
        drag.node.tx = drag.node.x;
        drag.node.ty = drag.node.y;
        alphaRef.current = Math.max(alphaRef.current, 0.3);
      } else {
        viewRef.current = { ...viewRef.current, x: drag.x0 + dx, y: drag.y0 + dy };
      }
      markDirty();
      return;
    }
    const node = hitTest(visible.nodes, viewRef.current, sx, sy, visible.degree);
    setTip(node ? { x: sx, y: sy, node } : null);
    setCursor(node ? 'pointer' : 'grab');
    if ((node?.id || null) !== hoveredId) onHover(node?.id || null);
  };

  const handleUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    setCursor(drag.node ? 'pointer' : 'grab');
    if (!drag.moved) onSelect(drag.node ? drag.node.id : null);
    markDirty();
  };

  const handleLeave = () => {
    dragRef.current = null;
    setTip(null);
    setCursor('grab');
    if (hoveredId) onHover(null);
  };

  const handleDoubleClick = (event) => {
    const [sx, sy] = pointAt(event);
    const node = hitTest(visible.nodes, viewRef.current, sx, sy, visible.degree);
    if (node) onFocus(node.id);
  };

  const activeNode = activeId ? visible.nodes.find((n) => n.id === activeId) || null : null;

  const cycleActive = (step) => {
    const nodes = visible.nodes;
    if (!nodes.length) return;
    const at = activeNode ? nodes.indexOf(activeNode) : -1;
    const next = nodes[at === -1 ? (step > 0 ? 0 : nodes.length - 1) : (at + step + nodes.length) % nodes.length];
    setActiveId(next.id);
    // Centre on the node so a keyboard user never cycles to something offscreen.
    const { width, height } = sizeRef.current;
    const { k } = viewRef.current;
    viewRef.current = { k, x: width / 2 - next.x * k, y: height / 2 - next.y * k };
    markDirty();
  };

  const handleKeyDown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const { width, height } = sizeRef.current;
    const pan = (dx, dy) => {
      viewRef.current = { ...viewRef.current, x: viewRef.current.x + dx, y: viewRef.current.y + dy };
      markDirty();
    };
    switch (event.key) {
      // Arrows move the viewport, so content shifts the opposite way.
      case 'ArrowLeft': pan(KEY_PAN_PX, 0); break;
      case 'ArrowRight': pan(-KEY_PAN_PX, 0); break;
      case 'ArrowUp': pan(0, KEY_PAN_PX); break;
      case 'ArrowDown': pan(0, -KEY_PAN_PX); break;
      case '+': case '=': zoomAt(width / 2, height / 2, ZOOM_STEP); break;
      case '-': zoomAt(width / 2, height / 2, 1 / ZOOM_STEP); break;
      case '0': fit(); break;
      case ']': case 'n': cycleActive(1); break;
      case '[': case 'p': cycleActive(-1); break;
      case 'Tab': {
        // Tab walks the nodes and only hands focus on at either end, so the
        // canvas is never a keyboard trap.
        const nodes = visible.nodes;
        const at = activeNode ? nodes.indexOf(activeNode) : -1;
        const next = at + (event.shiftKey ? -1 : 1);
        if (next < 0 || next >= nodes.length) { setActiveId(null); return; }
        cycleActive(event.shiftKey ? -1 : 1);
        break;
      }
      case 'Enter': case ' ':
        if (activeNode) onSelect(activeNode.id);
        break;
      case 'f': case 'F':
        if (activeNode) onFocus(activeNode.id);
        break;
      case 'Escape':
        setActiveId(null);
        onSelect(null);
        onFocus(null);
        break;
      default: return;
    }
    event.preventDefault();
  };

  const legendKinds = useMemo(
    () => GRAPH_KIND_ORDER.filter((k) => kinds.has(k)).map((k) => ({ id: k, ...GRAPH_KINDS[k] })),
    [kinds],
  );

  const tipNode = tip?.node;

  return (
    <div
      ref={wrapRef}
      className="relative flex-1 min-w-0 min-h-[380px] bg-port-card border border-port-border rounded-lg overflow-hidden"
      style={{ cursor }}
    >
      <canvas
        ref={canvasRef}
        className="absolute inset-0 w-full h-full block"
        style={{ touchAction: 'none' }}
        tabIndex={0}
        role="application"
        aria-label="Universe relationship graph. Use arrow keys to pan, Tab or bracket keys to cycle nodes, Enter to select, F to focus neighborhood, plus and minus to zoom, 0 to fit."
        onKeyDown={handleKeyDown}
        onPointerDown={handleDown}
        onPointerMove={handleMove}
        onPointerUp={handleUp}
        onPointerLeave={handleLeave}
        onDoubleClick={handleDoubleClick}
      />
      <div className="sr-only" aria-live="polite" role="status">
        {activeNode
          ? `${activeNode.name}, ${kindDef(activeNode.kind).singular}, ${visible.degree.get(activeNode.id) || 0} visible links`
          : ''}
      </div>
      {loading && (
        <InlineStatus as="div" iconSize={16} className="absolute inset-0 z-20 flex items-center justify-center gap-2 bg-port-bg/60 text-sm text-gray-400">Building graph…</InlineStatus>
      )}
      <div className="absolute top-3 left-3 z-10 flex items-center gap-2 pointer-events-none">
        <span className="port-media-overlay px-2.5 py-1 text-[11px] rounded-lg">{statsLabel}</span>
        {focusId && (
          <button
            type="button"
            onClick={() => onFocus(null)}
            className="port-studio-btn port-btn-tint pointer-events-auto px-2.5 py-1 text-[11px] rounded-lg"
          >
            Focused on {index.byId.get(focusId)?.name || 'node'} · clear
          </button>
        )}
      </div>
      <div className="absolute top-3 right-3 z-10 flex flex-col gap-1">
        <button type="button" aria-label="Zoom in" onClick={() => zoomAt(sizeRef.current.width / 2, sizeRef.current.height / 2, ZOOM_STEP)} className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 port-media-overlay port-media-overlay-item w-8 h-8 flex items-center justify-center rounded-lg"><Plus size={14} /></button>
        <button type="button" aria-label="Zoom out" onClick={() => zoomAt(sizeRef.current.width / 2, sizeRef.current.height / 2, 1 / ZOOM_STEP)} className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 port-media-overlay port-media-overlay-item w-8 h-8 flex items-center justify-center rounded-lg"><Minus size={14} /></button>
        <button type="button" aria-label="Fit to view" onClick={fit} className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 port-media-overlay port-media-overlay-item w-8 h-8 flex items-center justify-center rounded-lg"><Maximize2 size={14} /></button>
      </div>
      <div className="absolute bottom-3 left-3 z-10 max-w-[70%] flex flex-col gap-1.5">
        <button
          type="button"
          onClick={() => setLegendOpen((open) => !open)}
          aria-pressed={legendOpen}
          className="port-media-overlay port-media-overlay-item self-start px-2 py-0.5 text-[10px] pointer-coarse:min-h-11 rounded"
        >
          {legendOpen ? 'Hide legend' : 'Legend'}
        </button>
        {legendOpen && (
          <div className="port-media-overlay flex flex-wrap gap-x-3 gap-y-1 px-2 py-1.5 rounded-lg pointer-events-none">
            {legendKinds.map((k) => (
              <span key={k.id} className="inline-flex items-center gap-1.5 text-[11px]">
                <span className="inline-block w-2.5 h-2.5 rounded-full" style={{ background: k.color }} />
                {k.label}
              </span>
            ))}
          </div>
        )}
      </div>
      {tipNode && (
        <div
          className="port-media-overlay absolute z-30 pointer-events-none rounded-lg px-2.5 py-2 min-w-[160px] max-w-[260px]"
          style={{ left: tip.x, top: tip.y, transform: 'translate(12px, 12px)' }}
        >
          <div className="flex items-center gap-1.5 text-[13px] font-medium">
            <span className="inline-block w-2 h-2 rounded-full" style={{ background: kindDef(tipNode.kind).color }} />
            {tipNode.name}
          </div>
          <div className="text-[11px] mt-0.5">{tipNode.role}</div>
          <div className="text-[11px] mt-1">
            {kindDef(tipNode.kind).singular} · {visible.degree.get(tipNode.id) || 0} visible links
          </div>
        </div>
      )}
    </div>
  );
}
