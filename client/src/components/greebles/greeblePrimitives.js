// Pixel-snapped 2D canvas drawing primitives for functional PortOS greeble instruments.
// Adapted from Greeble Systems (MIT License · https://labs.sntx.co/greeble-systems/LICENSE.txt).

import { rgba } from './greebleTheme.js';

export const TAU = Math.PI * 2;
export const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));

export function snap(value, dpr = 1) {
  return Math.round(value * dpr) / dpr;
}

export function block(ctx, x, y, w, h, rgb, alpha = 1, dpr = 1) {
  if (w <= 0 || h <= 0) return;
  ctx.fillStyle = rgba(rgb, alpha);
  const left = snap(x, dpr);
  const top = snap(y, dpr);
  ctx.fillRect(
    left,
    top,
    Math.max(1 / dpr, snap(x + w, dpr) - left),
    Math.max(1 / dpr, snap(y + h, dpr) - top),
  );
}

export function line(ctx, x1, y1, x2, y2, rgb, alpha = 1, width = 1) {
  ctx.strokeStyle = rgba(rgb, alpha);
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.lineWidth = 1;
}

export function ring(ctx, cx, cy, r, rgb, alpha = 1, start = 0, end = TAU, width = 1) {
  if (r <= 0.5) return;
  ctx.strokeStyle = rgba(rgb, alpha);
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.arc(cx, cy, r, start, end);
  ctx.stroke();
  ctx.lineWidth = 1;
}

export function brackets(ctx, x, y, w, h, length, rgb, alpha = 0.65, dpr = 1) {
  ctx.fillStyle = rgba(rgb, alpha);
  ctx.beginPath();
  for (let i = 0; i < 4; i++) {
    const dx = i & 1 ? -1 : 1;
    const dy = i & 2 ? -1 : 1;
    const u = snap(dx > 0 ? x : x + w, dpr);
    const v = snap(dy > 0 ? y : y + h, dpr);
    ctx.rect(u, v, length * dx, dy);
    ctx.rect(u, v, dx, length * dy);
  }
  ctx.fill();
}

export function lettering(ctx, x, y, text, rgb, alpha = 0.85, size = 8, align = 'left', dpr = 1, fontMono = null) {
  ctx.fillStyle = rgba(rgb, alpha);
  const family = fontMono || '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.font = `600 ${size}px ${family}`;
  ctx.textAlign = align;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(String(text), snap(x, dpr), snap(y, dpr));
  ctx.textAlign = 'left';
}

export function drawPanelFrame(ctx, w, h, palette, dpr = 1, accentRgb = null) {
  const stroke = Math.round(dpr) / dpr;
  ctx.fillStyle = rgba(palette.panelBg, palette.panelAlpha ?? (palette.paper ? 0.92 : 0.84));
  ctx.fillRect(0, 0, w, h);

  if (palette.paper && w >= 28 && h >= 20) {
    // Subtle recessed drafting-plate top bevel in day themes.
    const bevel = ctx.createLinearGradient(0, 0, 0, Math.min(18, h));
    bevel.addColorStop(0, rgba(palette.text, 0.055));
    bevel.addColorStop(1, rgba(palette.text, 0));
    ctx.fillStyle = bevel;
    ctx.fillRect(1, 1, w - 2, Math.min(18, h - 2));
  } else if (!palette.paper && w >= 28 && h >= 20) {
    // Subtle CRT glass sheen + micro scanlines in night themes.
    const sheen = ctx.createLinearGradient(0, 0, 0, h);
    sheen.addColorStop(0, rgba(palette.guide, 0.08));
    sheen.addColorStop(0.22, rgba(palette.guide, 0.01));
    sheen.addColorStop(0.75, rgba(palette.bg, 0));
    sheen.addColorStop(1, rgba(palette.bg, 0.42));
    ctx.fillStyle = sheen;
    ctx.fillRect(1, 1, w - 2, h - 2);

    ctx.fillStyle = rgba(palette.text, 0.032);
    ctx.beginPath();
    for (let j = 3; j < h - 2; j += 3) {
      ctx.rect(2, j, w - 4, 1);
    }
    ctx.fill();
  }

  // Outer bezel honoring the active theme's `--port-border-alpha`.
  ctx.strokeStyle = rgba(palette.border, palette.borderAlpha ?? (palette.paper ? 0.65 : 0.55));
  ctx.lineWidth = stroke;
  ctx.beginPath();
  ctx.rect(stroke / 2, stroke / 2, w - stroke, h - stroke);
  ctx.stroke();
  ctx.lineWidth = 1;

  // Crisp corner greeble brackets.
  const cs = Math.min(5, Math.max(3, Math.floor(Math.min(w, h) * 0.14)));
  const cornerRgb = accentRgb || palette.guide;
  brackets(ctx, 1, 1, w - 2, h - 2, cs, cornerRgb, palette.paper ? 0.62 : 0.48, dpr);

  // Micro top highlight edge.
  if (!palette.paper && w >= 36) {
    block(ctx, 5, 1, w - 10, 1, accentRgb || palette.bright, 0.14, dpr);
  }
}

export function drawGrid(ctx, x, y, w, h, palette, spacing = 14, dpr = 1) {
  if (h >= 28 && w >= 48) {
    const tickAlpha = palette.paper ? 0.3 : 0.25;
    for (let i = 3; i < w - 2; i += 4) block(ctx, x + i, y + h / 2 - 1, 1, 2, palette.guide, tickAlpha, dpr);
    for (let j = 3; j < h - 2; j += 4) block(ctx, x + w / 2 - 1, y + j, 2, 1, palette.guide, tickAlpha, dpr);
  }
  brackets(ctx, x, y, w, h, 3, palette.guide, palette.paper ? 0.48 : 0.38, dpr);
  const nx = Math.max(2, Math.round(w / spacing));
  const ny = Math.max(2, Math.round(h / spacing));
  ctx.fillStyle = rgba(palette.guide, palette.paper ? 0.15 : 0.09);
  ctx.beginPath();
  for (let i = 0; i <= nx; i++) ctx.rect(snap(x + (w * i) / nx, dpr), y, 1, h);
  for (let i = 0; i <= ny; i++) ctx.rect(x, snap(y + (h * i) / ny, dpr), w, 1);
  ctx.fill();
}

export function scaleTicks(ctx, cx, cy, r, count, start, range, rgb, alpha = 0.55) {
  ctx.beginPath();
  for (let i = 0; i <= count; i++) {
    const a = start + (range * i) / count;
    const inner = r - (i % 4 === 0 ? 4.5 : 2);
    ctx.moveTo(cx + Math.cos(a) * inner, cy + Math.sin(a) * inner);
    ctx.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
  }
  ctx.strokeStyle = rgba(rgb, alpha);
  ctx.lineWidth = 1;
  ctx.stroke();
}

// Seven-segment digital register (0-999 or '---' sentinel).
const ELECTRODES = [
  [1, 0, 3, 1],
  [4, 1, 1, 3],
  [4, 5, 1, 3],
  [1, 8, 3, 1],
  [0, 5, 1, 3],
  [0, 1, 1, 3],
  [1, 4, 3, 1],
];
const DIGIT_MASKS = [63, 6, 91, 79, 102, 109, 125, 7, 127, 111];
const DASH_MASK = 64;

export function drawSevenSegment(ctx, x, y, value, rgb, ghostRgb, alpha = 0.92, dpr = 1) {
  const isNull = value == null || !Number.isFinite(value);
  const clamped = isNull ? 0 : Math.max(0, Math.min(999, Math.round(value)));
  const startX = Math.round(x);
  const startY = Math.round(y);

  // Ghost unlit electrodes.
  ctx.fillStyle = rgba(ghostRgb, 0.14);
  ctx.beginPath();
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 7; j++) {
      const [u, v, w, h] = ELECTRODES[j];
      ctx.rect(snap(startX + 7 * i + u, dpr), snap(startY + v, dpr), w, h);
    }
  }
  ctx.fill();

  // Lit segments.
  ctx.fillStyle = rgba(rgb, alpha);
  ctx.beginPath();
  let n = clamped;
  for (let i = 2; i >= 0; i--) {
    const mask = isNull ? DASH_MASK : (i < 2 && n === 0 && clamped < 10 ** (2 - i) ? 0 : DIGIT_MASKS[n % 10]);
    if (!isNull) n = Math.floor(n / 10);
    for (let j = 0; j < 7; j++) {
      if (mask & (1 << j)) {
        const [u, v, w, h] = ELECTRODES[j];
        ctx.rect(snap(startX + 7 * i + u, dpr), snap(startY + v, dpr), w, h);
      }
    }
  }
  ctx.fill();
}

export function drawCalibrationSweep(ctx, w, h, progress, palette, accentRgb, dpr = 1) {
  if (progress <= 0 || progress >= 1) return;
  const phase = progress * Math.PI;
  const u = 3 + (w - 6) * (0.5 - 0.5 * Math.cos(phase));
  const trail = Math.min(8, u - 3);
  const strength = Math.sin(phase);
  block(ctx, u - trail, 3, trail, h - 6, accentRgb, strength * 0.2, dpr);
  block(ctx, u, 3, 1, h - 6, palette.paper ? accentRgb : palette.bright, strength * 0.9, dpr);
}
