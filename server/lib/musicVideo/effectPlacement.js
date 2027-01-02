/** Place a film effect in a movable window of the source picture, shared by the canvas preview and FFmpeg. */

export const EFFECT_BOUNDS = { x: [-50, 50], y: [-50, 50], width: [10, 100], height: [10, 100] };
export const FULL_FRAME = { x: 0, y: 0, width: 100, height: 100 };

export function effectPlacement(input) {
  if (!input) return undefined;
  const values = { ...FULL_FRAME };
  for (const [key, [min, max]] of Object.entries(EFFECT_BOUNDS)) {
    if (Number.isFinite(input[key])) values[key] = Math.min(max, Math.max(min, input[key]));
  }
  return Object.keys(values).some(key => values[key] !== FULL_FRAME[key]) ? values : undefined;
}

// Also embedded in the document painter. Even edges keep chroma registered.
// Offscreen windows keep their size so a moving band crosses the edge naturally.
export function effectBox(placement, width, height) {
  const axis = (extent, size, offset) => {
    const even = n => 2 * Math.round(n / 2);
    const span = Math.min(extent, Math.max(2, even(extent * size / 100)));
    const bleed = 2 * Math.floor(span / 4);
    const start = Math.max(-bleed, Math.min(extent - span + bleed, even((extent - span) / 2 + extent * offset / 100)));
    return [start, span, Math.max(0, -start), Math.max(0, start + span - extent)];
  };
  const [x, w, left, right] = axis(width, placement.width, placement.x);
  const [y, h, top, bottom] = axis(height, placement.height, placement.y);
  return { x, y, w, h, left, right, top, bottom };
}

// Same-depth effects are disjoint in time. Share one branch for every frame
// in the same window and composite it back only on that window's active frames.
export function placedFilter(groups, size, render, framesExpr) {
  const layers = new Map();
  for (const group of groups) {
    const { layer, params } = group;
    if (!layers.has(layer)) layers.set(layer, new Map());
    const windows = layers.get(layer);
    const key = JSON.stringify(params.placement);
    if (!windows.has(key)) windows.set(key, []);
    windows.get(key).push(group);
  }
  const chain = [];
  for (const [depth, windows] of layers) {
    const branches = [], overlays = [], inputs = [];
    const base = `pos${depth}base`;
    for (const items of windows.values()) {
      const { placement } = items[0].params;
      const { width, height } = size;
      const { x, y, w, h, left, right, top, bottom } = effectBox(placement ?? FULL_FRAME, width, height);
      const inner = render(items, { width: w, height: h });
      if (!inner) continue;
      const id = `pos${depth}w${inputs.length}`;
      const filters = [];
      if (placement) {
        filters.push(`crop=${w - left - right}:${h - top - bottom}:${x + left}:${y + top}`);
        if (left || top || right || bottom) {
          filters.push(`pad=${w}:${h}:${left}:${top}`, `fillborders=left=${left}:right=${right}:top=${top}:bottom=${bottom}:mode=smear`);
        }
      }
      filters.push(inner.replaceAll('smr', id + 'smr'));
      inputs.push(`[${id}in]`);
      branches.push(`[${id}in]${filters.join(',')}[${id}out]`);
      const at = framesExpr(items.flatMap(item => item.frames));
      const prev = overlays.length ? `pos${depth}w${overlays.length - 1}mix` : base;
      overlays.push(`[${prev}][${id}out]overlay=x=${x}:y=${y}:enable='${at}'[${id}mix]`);
    }
    if (inputs.length) {
      const last = `pos${depth}w${inputs.length - 1}mix`;
      chain.push(`split=${inputs.length + 1}[${base}]${inputs.join('')};${branches.join(';')};${overlays.join(';')};[${last}]null`);
    }
  }
  return chain.join(',') || null;
}
