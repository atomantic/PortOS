/**
 * The shared browser half of the overlay text check (overlayTextService.js).
 *
 * Installed before a composition document's own scripts (openComposition
 * `initScripts`). Between `begin()` and `end()` it records every piece of text
 * the page draws: canvas `fillText` / `strokeText` (its glyph box through the
 * current transform, the font, colours, outline width, shadow and alpha) and
 * visible DOM / SVG text. While a capture is open the text is also HIDDEN —
 * canvas text calls are skipped and DOM text turns transparent — so the
 * screenshot taken after `end()` shows exactly what sits behind the words
 * (picture, plates, scrims), which is what contrast is measured against.
 *
 * Text drawn on a canvas that is not in the document (an offscreen canvas, a
 * WebGL texture) cannot be placed on the frame and is not recorded.
 *
 * The function is serialized into the page, so it must stay self-contained.
 */
import { SRGB_TO_LINEAR } from './overlayText.js';

function overlayTextProbe() {
  const C2D = globalThis.CanvasRenderingContext2D?.prototype;
  if (!C2D || globalThis.__portosTextProbe) return;
  const MAX_RECORDS = 400;
  // `on` records; `hidden` (from the first begin() on) keeps every later text
  // call off the canvas, so a redraw between end() and the screenshot (an
  // animation-frame loop) cannot paint the words back over the backdrop.
  const state = { on: false, hidden: false, records: [], seq: 0, style: null };
  const canvases = new Map();
  const fillText = C2D.fillText;
  const strokeText = C2D.strokeText;
  const layerOf = canvas => {
    if (!canvases.has(canvas)) canvases.set(canvas, `canvas-${canvases.size}`);
    return canvases.get(canvas);
  };
  const colorOf = (style) => (typeof style === 'string' ? style : null);
  const emOf = (font) => {
    const match = /(\d+(?:\.\d+)?)px/.exec(String(font || ''));
    return match ? Number(match[1]) : null;
  };
  function recordCanvas(ctx, kind, text, x, y, maxWidth) {
    if (state.records.length >= MAX_RECORDS) return;
    const canvas = ctx.canvas;
    if (!(canvas instanceof HTMLCanvasElement) || !canvas.isConnected || !canvas.width || !canvas.height) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const str = String(text);
    if (!str.trim()) return;
    const sx = rect.width / canvas.width;
    const sy = rect.height / canvas.height;
    const m = ctx.measureText(str);
    let left = -m.actualBoundingBoxLeft;
    let right = m.actualBoundingBoxRight;
    if (maxWidth != null && Number.isFinite(maxWidth) && m.width > maxWidth && m.width > 0) {
      left *= maxWidth / m.width;
      right *= maxWidth / m.width;
    }
    const top = -m.actualBoundingBoxAscent;
    const bottom = m.actualBoundingBoxDescent;
    const T = ctx.getTransform();
    const xs = [];
    const ys = [];
    for (const [px, py] of [[x + left, y + top], [x + right, y + top], [x + left, y + bottom], [x + right, y + bottom]]) {
      xs.push(rect.left + (T.a * px + T.c * py + T.e) * sx);
      ys.push(rect.top + (T.b * px + T.d * py + T.f) * sy);
    }
    const scale = Math.sqrt(Math.abs(T.a * T.d - T.b * T.c)) * Math.sqrt(sx * sy);
    const em = emOf(ctx.font);
    const shadow = ctx.shadowBlur > 0 || ctx.shadowOffsetX || ctx.shadowOffsetY
      ? { color: colorOf(ctx.shadowColor), px: (ctx.shadowBlur / 2) * Math.sqrt(sx * sy) } : null;
    state.records.push({
      seq: state.seq++, source: 'canvas', layer: layerOf(canvas), kind, text: str.slice(0, 160),
      x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys),
      emPx: em ? em * scale : null, font: String(ctx.font || ''),
      color: kind === 'fill' ? colorOf(ctx.fillStyle) : colorOf(ctx.strokeStyle),
      lineWidth: kind === 'stroke' ? ctx.lineWidth * scale : 0,
      alpha: ctx.globalAlpha, shadow,
    });
  }
  const wrap = (original, kind) => function (text, x, y, maxWidth) {
    if (state.on) {
      try { recordCanvas(this, kind, text, x, y, maxWidth); } catch { /* a probe fault never breaks the page */ }
    }
    if (state.hidden) return undefined;
    return maxWidth === undefined ? original.call(this, text, x, y) : original.call(this, text, x, y, maxWidth);
  };
  C2D.fillText = wrap(fillText, 'fill');
  C2D.strokeText = wrap(strokeText, 'stroke');

  function opacityOf(element) {
    let alpha = 1;
    for (let el = element; el && el.nodeType === 1; el = el.parentElement) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none') return 0;
      alpha *= Number(cs.opacity);
    }
    return alpha;
  }
  function domRecords(separateDomBlocks, respectSurfaceOpacity) {
    const out = [];
    const blocks = new Map();
    if (!document.body) return out;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && out.length < MAX_RECORDS; node = walker.nextNode()) {
      const text = node.nodeValue.replace(/\s+/g, ' ').trim();
      const el = node.parentElement;
      if (!text || !el || el.closest('script, style, noscript, template, title')) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility !== 'visible') continue;
      const alpha = opacityOf(el);
      if (!(alpha > 0)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = range.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      const svg = el instanceof SVGElement;
      const strokeWidth = svg ? parseFloat(cs.strokeWidth) || 0 : parseFloat(cs.webkitTextStrokeWidth) || 0;
      const stroke = svg ? (cs.stroke !== 'none' ? cs.stroke : null) : cs.webkitTextStrokeColor;
      const shadow = !svg && cs.textShadow && cs.textShadow !== 'none'
        ? { color: (/rgba?\([^)]*\)/.exec(cs.textShadow) || [null])[0], px: Math.max(...(cs.textShadow.match(/(\d+(?:\.\d+)?)px/g) || ['0px']).map(parseFloat)) / 2 }
        : null;
      const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      let layer = 'dom';
      if (separateDomBlocks) {
        // Inline fragments in a paragraph are one block. Independently
        // positioned elements must still be checked against each other.
        let block = svg ? el.closest('text') || el : el;
        if (!svg) {
          while (block.parentElement && ['inline', 'contents'].includes(getComputedStyle(block).display)) block = block.parentElement;
        }
        if (!blocks.has(block)) blocks.set(block, blocks.size);
        layer += '-' + blocks.get(block);
      }
      const base = { source: 'dom', layer, text: text.slice(0, 160), x0: box.left, y0: box.top, x1: box.right, y1: box.bottom,
        emPx: parseFloat(cs.fontSize) || null, font, alpha, shadow };
      const strokeAlpha = svg && respectSurfaceOpacity ? alpha * Number(cs.strokeOpacity) : alpha;
      const fillAlpha = svg && respectSurfaceOpacity ? alpha * (cs.fill === 'none' ? 0 : Number(cs.fillOpacity)) : alpha;
      if (strokeWidth > 0 && stroke) out.push({ ...base, alpha: strokeAlpha, seq: state.seq++, kind: 'stroke', color: stroke, lineWidth: strokeWidth });
      out.push({ ...base, alpha: fillAlpha, seq: state.seq++, kind: 'fill', color: svg ? (cs.fill !== 'none' ? cs.fill : null) : cs.color, lineWidth: 0, shadow });
    }
    return out;
  }
  const HIDE_CSS = '*, *::before, *::after { color: transparent !important; -webkit-text-stroke-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; } svg text, svg tspan, svg textPath { fill: transparent !important; stroke: transparent !important; }';
  globalThis.__portosTextProbe = Object.freeze({
    /** Start recording (and hiding) text for the next seek. */
    begin() {
      state.style?.remove();
      state.style = null;
      state.records = [];
      canvases.clear();
      state.seq = 0;
      state.on = true;
      state.hidden = true;
      return true;
    },
    /** Stop recording; returns every text record and hides DOM text for the backdrop screenshot. */
    end({ separateDomBlocks = false, respectSurfaceOpacity = false } = {}) {
      state.on = false;
      if (respectSurfaceOpacity) {
        // The seek may fade the canvas after drawing into it. Use its final
        // computed opacity, including its ancestors, once per surface.
        const alphaByLayer = new Map();
        for (const [canvas, layer] of canvases) {
          alphaByLayer.set(layer, canvas.isConnected && getComputedStyle(canvas).visibility === 'visible' ? opacityOf(canvas) : 0);
        }
        for (const record of state.records) record.alpha *= alphaByLayer.get(record.layer);
      }
      const records = state.records.concat(domRecords(separateDomBlocks, respectSurfaceOpacity));
      state.records = [];
      const style = document.createElement('style');
      style.textContent = HIDE_CSS;
      (document.head || document.documentElement).appendChild(style);
      state.style = style;
      return records;
    },
    /** Allow the next format to draw its text normally. */
    reset() {
      state.on = false;
      state.hidden = false;
      state.records = [];
      state.style?.remove();
      state.style = null;
    },
  });
}

/** The script openComposition installs (an IIFE of overlayTextProbe). */
export const OVERLAY_TEXT_PROBE_SCRIPT = `(${overlayTextProbe.toString()})();`;

const PROBE_SCREENSHOT = Object.freeze({ format: 'png', optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: false });
// Backdrop luminance is measured on a half-size frame (plenty for a contrast percentile).
const PROBE_BACKDROP_SCALE = 0.5;
// Two animation frames after the seek and the text-hiding style: the first
// commits what seek() painted, the second runs once that frame was produced, so
// the backdrop screenshot cannot catch the page as it was before the seek (a
// caption on a plate would read as pale on the bare page). Bounded for a page
// that schedules no frames.
const PROBE_PAINTED = `new Promise((resolve) => {
  const timer = setTimeout(() => resolve(false), 1000);
  requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(true); }));
})`;

/** Capture a settled frame with text hidden and convert it to linear luminance. */
export async function captureTextBackdrop(page, frameWidth) {
  const { default: sharp } = await import('sharp');
  await page.evaluate(PROBE_PAINTED);
  page.check();
  const { data: png } = await page.send('Page.captureScreenshot', PROBE_SCREENSHOT);
  const width = Math.max(1, Math.round(frameWidth * PROBE_BACKDROP_SCALE));
  const { data: rgb, info } = await sharp(Buffer.from(png, 'base64')).removeAlpha().resize({ width }).raw().toBuffer({ resolveWithObject: true });
  const values = new Float32Array(info.width * info.height);
  for (let p = 0, o = 0; p < values.length; p++, o += info.channels) {
    values[p] = 0.2126 * SRGB_TO_LINEAR[rgb[o]] + 0.7152 * SRGB_TO_LINEAR[rgb[o + 1]] + 0.0722 * SRGB_TO_LINEAR[rgb[o + 2]];
  }
  return { width: info.width, height: info.height, scale: info.width / frameWidth, values };
}
