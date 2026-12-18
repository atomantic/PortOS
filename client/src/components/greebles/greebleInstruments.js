// Data-driven canvas renderers for PortOS functional greeble instruments.
// Visual grammar adapted from Greeble Systems (MIT License · https://labs.sntx.co/greeble-systems/LICENSE.txt).

import { rgba, toneRgb } from './greebleTheme.js';
import {
  TAU,
  block,
  brackets,
  clamp,
  drawGrid,
  drawPanelFrame,
  drawSevenSegment,
  lettering,
  line,
  ring,
  scaleTicks,
} from './greeblePrimitives.js';

function resolveThresholdRgb(value, warn, critical, palette, defaultTone) {
  if (value == null || !Number.isFinite(value)) return palette.muted;
  if (critical != null && value >= critical) return palette.error;
  if (warn != null && value >= warn) return palette.warning;
  return toneRgb(palette, defaultTone);
}

/**
 * Analog dial gauge with outer scale ticks, threshold redline arc, damped needle,
 * and seven-segment numeric readout. Displays an explicit unavailable sentinel
 * when `value` is null/non-finite so absent telemetry never reads as zero.
 */
export function renderGauge(ctx, { w, h, dpr, palette, t, state }, props) {
  const {
    value,
    min = 0,
    max = 100,
    warn = null,
    critical = null,
    tone = 'accent',
    label = '',
  } = props;

  const valid = value != null && Number.isFinite(value);
  const ratio = valid ? clamp((value - min) / Math.max(0.0001, max - min), 0, 1) : null;
  const activeRgb = resolveThresholdRgb(value, warn, critical, palette, tone);

  drawPanelFrame(ctx, w, h, palette, dpr, activeRgb);

  // Smooth damped needle approach toward real target value.
  if (ratio != null) {
    if (state.needle == null) state.needle = ratio;
    else state.needle += (ratio - state.needle) * 0.22;
  } else {
    state.needle = null;
  }

  const headerH = label && h >= 58 ? 11 : 0;
  const pad = Math.min(7, Math.max(4, Math.floor(Math.min(w, h) * 0.08)));
  const cx = w / 2;
  const cy = pad + headerH + (h - pad * 2 - headerH) * 0.52;
  const r = Math.max(10, Math.min(w / 2 - pad - 2, (h - pad * 2 - headerH) / 2 - 1));
  const start = 2.35;
  const range = TAU - 1.56;

  if (headerH) {
    lettering(ctx, pad, pad + 6, label.toUpperCase(), palette.ink, palette.paper ? 0.92 : 0.78, 7, 'left', dpr, palette.fontMono);
  }

  // Outer ticks & base track.
  scaleTicks(ctx, cx, cy, r, r >= 26 ? 32 : 16, start, range, palette.guide, 0.52);
  ring(ctx, cx, cy, r - 5, palette.guide, 0.26, start, start + range, 1);

  // Threshold warning/critical redline zones on the outer bezel.
  if (warn != null && Number.isFinite(warn)) {
    const warnRatio = clamp((warn - min) / Math.max(0.0001, max - min), 0, 1);
    const critRatio = critical != null && Number.isFinite(critical)
      ? clamp((critical - min) / Math.max(0.0001, max - min), warnRatio, 1)
      : 1;
    ring(ctx, cx, cy, r - 2, palette.warning, 0.72, start + range * warnRatio, start + range * critRatio, 2);
    if (critRatio < 1) {
      ring(ctx, cx, cy, r - 2, palette.error, 0.85, start + range * critRatio, start + range, 2);
    }
  } else {
    ring(ctx, cx, cy, r - 2, activeRgb, 0.45, start + range * 0.82, start + range, 1.5);
  }

  if (state.needle != null) {
    // Micro instrument flutter only when live and above 0.
    const flutter = t > 0 && ratio > 0 ? Math.sin(t * 9.5) * 0.003 : 0;
    const shown = clamp(state.needle + flutter, 0, 1);
    const angle = start + shown * range;
    ring(ctx, cx, cy, r * 0.58, activeRgb, 0.72, start, angle, Math.max(2, r * 0.1));
    line(
      ctx,
      cx - 3 * Math.cos(angle),
      cy - 3 * Math.sin(angle),
      cx + (r - 3) * Math.cos(angle),
      cy + (r - 3) * Math.sin(angle),
      palette.paper ? activeRgb : palette.bright,
      0.98,
      1.25,
    );
    block(ctx, cx - 1.5, cy - 1.5, 3, 3, activeRgb, 1, dpr);
  } else {
    block(ctx, cx - 1.5, cy - 1.5, 3, 3, palette.muted, 0.55, dpr);
  }

  if (r >= 22) {
    drawSevenSegment(
      ctx,
      cx - 10,
      cy + r - 8,
      valid ? value : null,
      palette.paper ? activeRgb : palette.bright,
      palette.guide,
      valid ? 0.92 : 0.45,
      dpr,
    );
  }
}

/**
 * Concentric telemetry rings — up to 4 real utilization ratios stacked in one
 * square HUD dial (e.g., Memory / CPU / Disk, or multi-window subscription quotas).
 */
export function renderRings(ctx, { w, h, dpr, palette, t, state }, props) {
  const { rings = [], tone = 'accent', active = false } = props;
  const accentRgb = toneRgb(palette, tone);
  drawPanelFrame(ctx, w, h, palette, dpr, accentRgb);

  const pad = Math.min(6, Math.max(3, Math.floor(Math.min(w, h) * 0.09)));
  const cx = w / 2;
  const cy = h / 2;
  const maxR = Math.max(8, Math.min(w, h) / 2 - pad - 1);
  const items = rings.slice(0, 4);
  const count = Math.max(1, items.length);
  const ringStep = (maxR * 0.72) / count;
  const strokeW = Math.max(1.8, Math.min(4.2, ringStep * 0.56));

  if (maxR >= 18) {
    scaleTicks(ctx, cx, cy, maxR, 24, 0, TAU, palette.guide, 0.35);
  }

  if (!state.smooth) state.smooth = [];

  items.forEach((item, index) => {
    const radius = maxR - 3 - index * ringStep;
    if (radius <= 2.5) return;
    const valid = item.value != null && Number.isFinite(item.value);
    const target = valid ? clamp(item.value / 100, 0, 1) : 0;
    if (state.smooth[index] == null) state.smooth[index] = target;
    else state.smooth[index] += (target - state.smooth[index]) * 0.25;

    const itemRgb = resolveThresholdRgb(item.value, item.warn, item.critical, palette, item.tone || tone);
    const startAngle = -Math.PI / 2;
    // Background track.
    ring(ctx, cx, cy, radius, itemRgb, palette.paper ? 0.16 : 0.14, 0, TAU, strokeW);

    if (valid) {
      const sweep = Math.max(0.04, state.smooth[index]) * TAU;
      const endAngle = startAngle + sweep;
      ring(ctx, cx, cy, radius, itemRgb, 0.88, startAngle, endAngle, strokeW);
      // Terminal indicator pip.
      const px = cx + radius * Math.cos(endAngle);
      const py = cy + radius * Math.sin(endAngle);
      block(ctx, px - 1, py - 1, 2.2, 2.2, palette.paper ? itemRgb : palette.bright, 0.96, dpr);
    }
  });

  // Core heartbeat pip.
  const pulse = active && t > 0 ? 0.55 + 0.45 * Math.sin(t * 3.6) : 0.72;
  block(ctx, cx - 1.5, cy - 1.5, 3, 3, accentRgb, pulse, dpr);
}

/**
 * Multi-channel horizontal pressure bar bank with tick rulers, warning hatch,
 * and peak-hold markers. Ideal for media render lanes, process load, tier rates.
 */
export function renderPressureBank(ctx, { w, h, dpr, palette, t, state }, props) {
  const { channels = [], title = '', tone = 'accent' } = props;
  const accentRgb = toneRgb(palette, tone);
  drawPanelFrame(ctx, w, h, palette, dpr, accentRgb);

  const padX = 6;
  const padY = 5;
  const headerH = title ? 10 : 0;
  if (title) {
    lettering(ctx, padX, padY + 6, title.toUpperCase(), palette.ink, palette.paper ? 0.92 : 0.82, 7.5, 'left', dpr, palette.fontMono);
  }

  const list = channels.slice(0, 6);
  if (!list.length) return;

  const usableY = padY + headerH + (title ? 2 : 0);
  const usableH = Math.max(10, h - usableY - padY);
  const rowH = usableH / list.length;
  const hasLabels = list.some((ch) => ch.label) && w >= 120;
  const labelW = hasLabels ? Math.min(54, Math.floor(w * 0.34)) : 0;
  const barX = padX + labelW;
  const barW = Math.max(16, w - barX - padX);

  if (!state.peaks) state.peaks = [];
  if (!state.smooth) state.smooth = [];

  list.forEach((ch, idx) => {
    const cy = usableY + rowH * (idx + 0.5);
    const valid = ch.ratio != null && Number.isFinite(ch.ratio);
    const target = valid ? clamp(ch.ratio, 0, 1) : 0;
    if (state.smooth[idx] == null) state.smooth[idx] = target;
    else state.smooth[idx] += (target - state.smooth[idx]) * 0.25;

    const prevPeak = state.peaks[idx] ?? target;
    state.peaks[idx] = target >= prevPeak ? target : Math.max(target, prevPeak - 0.008);

    const chRgb = toneRgb(palette, ch.tone || tone);

    if (hasLabels && ch.label) {
      const shortLabel = ch.label.length > 8 ? `${ch.label.slice(0, 7)}…` : ch.label;
      lettering(ctx, padX, cy + 2.5, shortLabel.toUpperCase(), palette.ink, palette.paper ? 0.9 : 0.78, 7, 'left', dpr, palette.fontMono);
    }

    // Track + warning tail + graduation ticks.
    const barH = Math.max(2, Math.min(4, Math.floor(rowH * 0.36)));
    block(ctx, barX, cy - barH / 2, barW, barH, chRgb, palette.paper ? 0.14 : 0.12, dpr);
    block(ctx, barX + barW * 0.8, cy - barH / 2, barW * 0.2, barH, palette.warning, 0.16, dpr);
    for (let tick = 0; tick <= 10; tick++) {
      block(ctx, barX + (barW * tick) / 10, cy - barH / 2 - 1, 1, barH + 2, palette.guide, tick % 5 === 0 ? 0.42 : 0.2, dpr);
    }

    if (valid) {
      const fillW = barW * state.smooth[idx];
      block(ctx, barX, cy - barH / 2, fillW, barH, chRgb, 0.82, dpr);
      // Leading indicator pip.
      block(ctx, barX + fillW, cy - barH / 2 - 1.5, 2, barH + 3, palette.paper ? chRgb : palette.bright, 0.96, dpr);
      // Peak-hold marker.
      if (state.peaks[idx] > state.smooth[idx] + 0.02) {
        block(ctx, barX + barW * state.peaks[idx], cy - barH / 2 - 1, 1, barH + 2, palette.warning, 0.85, dpr);
      }
      // Subtle travelling pulse along active lane.
      if (ch.active && t > 0 && fillW > 6) {
        const q = (t * 0.85 + idx * 0.27) % 1;
        block(ctx, barX + fillW * q, cy - barH / 2, 3, barH, palette.paper ? palette.card : palette.bright, 0.78, dpr);
      }
    }
  });
}

/**
 * Relay contact / status lamp bus where every slot reflects a real system unit
 * (running agent slot, active processing lane, online/errored service, queue item).
 */
export function renderRelayBank(ctx, { w, h, dpr, palette, t }, props) {
  const { slots = [], title = '', tone = 'accent' } = props;
  const accentRgb = toneRgb(palette, tone);
  drawPanelFrame(ctx, w, h, palette, dpr, accentRgb);

  const padX = 6;
  const padY = 5;
  const headerH = title && h >= 34 ? 10 : 0;
  if (headerH) {
    lettering(ctx, padX, padY + 6, title.toUpperCase(), palette.ink, palette.paper ? 0.92 : 0.8, 7.5, 'left', dpr, palette.fontMono);
  }

  const list = slots.length ? slots : [{ state: 'idle' }];
  const areaY = padY + headerH;
  const areaH = Math.max(10, h - areaY - padY);
  const areaW = Math.max(16, w - padX * 2);

  // Two layouts: compact single-row lamp strip (h < 46) or multi-row circuit bus.
  if (h < 48 || list.length <= 6) {
    const cy = areaY + areaH / 2;
    // Horizontal bus rail.
    block(ctx, padX, cy, areaW, 1, palette.guide, 0.28, dpr);
    const step = areaW / list.length;
    const lampR = Math.min(5, Math.max(2.5, step * 0.26, areaH * 0.24));

    list.forEach((slot, idx) => {
      const cx = padX + (idx + 0.5) * step;
      const stateTone = slot.state === 'error' ? 'error'
        : slot.state === 'warning' || slot.state === 'queued' ? 'warning'
          : slot.state === 'active' || slot.state === 'online' ? (slot.tone || tone)
            : 'muted';
      const slotRgb = toneRgb(palette, stateTone);
      const isLive = slot.state === 'active' || slot.state === 'online' || slot.state === 'warning' || slot.state === 'error';

      ring(ctx, cx, cy, lampR + 1.5, isLive ? slotRgb : palette.guide, isLive ? 0.65 : 0.35, 0, TAU, 1);

      const pulse = isLive && slot.pulse && t > 0
        ? 0.58 + 0.42 * Math.sin(t * 4.2 + idx * 1.1)
        : isLive ? 0.92 : 0.18;
      block(ctx, cx - lampR * 0.68, cy - lampR * 0.68, lampR * 1.36, lampR * 1.36, slotRgb, pulse, dpr);

      if (slot.label && areaH >= 24 && step >= 22) {
        const short = slot.label.slice(0, 4).toUpperCase();
        lettering(ctx, cx, cy + lampR + 9, short, palette.ink, isLive ? 0.92 : palette.paper ? 0.62 : 0.48, 6.5, 'center', dpr, palette.fontMono);
      }
    });

    // Travelling bus telemetry packet only when at least one slot is actively pulsing.
    if (t > 0 && list.some((s) => s.pulse)) {
      const scanX = padX + ((t * 0.55) % 1) * areaW;
      block(ctx, scanX - 2, cy - 1, 5, 3, palette.paper ? accentRgb : palette.bright, 0.72, dpr);
    }
    return;
  }

  // Multi-row relay contact bus for taller panels.
  const rows = Math.min(5, list.length);
  const dy = areaH / rows;
  const contacts = 6;
  const dx = (areaW - 14) / contacts;

  for (let j = 0; j < rows; j++) {
    const slot = list[j];
    const v = areaY + dy * (j + 0.5);
    const isLive = slot.state === 'active' || slot.state === 'online';
    const isWarn = slot.state === 'warning' || slot.state === 'queued';
    const isErr = slot.state === 'error';
    const rowRgb = isErr ? palette.error : isWarn ? palette.warning : isLive ? toneRgb(palette, slot.tone || tone) : palette.guide;

    block(ctx, padX, v, areaW - 10, 1, rowRgb, isLive || isWarn || isErr ? 0.78 : 0.24, dpr);
    ring(ctx, padX + areaW - 5, v, 2.8, rowRgb, isLive || isWarn || isErr ? 0.9 : 0.42);
    if (isLive || isWarn || isErr) {
      block(ctx, padX + areaW - 6.5, v - 1.5, 3, 3, rowRgb, 0.95, dpr);
    }

    const activeStep = t > 0 && (isLive || isWarn) ? Math.floor(t * 4 + j * 2) % contacts : -1;
    for (let i = 0; i < contacts; i++) {
      const u = padX + dx * (i + 0.5);
      block(ctx, u - 2, v - 2.5, 1, 5, palette.guide, 0.42, dpr);
      block(ctx, u + 2, v - 2.5, 1, 5, palette.guide, 0.42, dpr);
      if (isLive && (i === activeStep || i < Math.ceil((slot.load ?? 0.5) * contacts))) {
        block(ctx, u - 1, v - 1.5, 3, 3, i === activeStep ? (palette.paper ? rowRgb : palette.bright) : rowRgb, 0.82, dpr);
      }
    }
  }
}

/**
 * Data-driven phosphor oscilloscope / sparkline chart with grid, LOW/HIGH
 * telemetry bounds, peak marker, and optional live sweep cursor.
 */
export function renderScope(ctx, { w, h, dpr, palette, t }, props) {
  const {
    values = [],
    min: fixedMin = null,
    max: fixedMax = null,
    tone = 'accent',
    label = '',
    unit = '',
    live = false,
  } = props;

  const accentRgb = toneRgb(palette, tone);
  drawPanelFrame(ctx, w, h, palette, dpr, accentRgb);

  const pad = 5;
  const headerH = label && h >= 44 ? 11 : 0;
  const fx = pad;
  const fy = pad + headerH;
  const fw = Math.max(12, w - pad * 2);
  const fh = Math.max(10, h - pad * 2 - headerH);

  drawGrid(ctx, fx, fy, fw, fh, palette, 14, dpr);

  const finite = values.filter((v) => v != null && Number.isFinite(v));
  if (headerH) {
    lettering(ctx, pad, pad + 6, label.toUpperCase(), palette.ink, palette.paper ? 0.92 : 0.8, 7.5, 'left', dpr, palette.fontMono);
    if (finite.length) {
      const latest = finite[finite.length - 1];
      const text = `${Math.round(latest)}${unit}`;
      lettering(ctx, w - pad, pad + 6, text, accentRgb, 0.95, 7.5, 'right', dpr, palette.fontMono);
    }
  }

  if (finite.length < 2) {
    // Baseline flatline indicator when fewer than 2 samples exist.
    line(ctx, fx + 2, fy + fh / 2, fx + fw - 2, fy + fh / 2, palette.muted, 0.35, 1);
    return;
  }

  const lo = fixedMin != null ? fixedMin : Math.min(...finite);
  const hi = fixedMax != null ? fixedMax : Math.max(...finite);
  const span = Math.max(0.001, hi - lo);
  const stepX = fw / (finite.length - 1);

  // Ghost persistence trace slightly offset vertically for CRT phosphor depth.
  if (!palette.paper) {
    ctx.beginPath();
    finite.forEach((v, i) => {
      const px = fx + i * stepX;
      const py = fy + fh - 3 - ((v - lo) / span) * (fh - 6) + 1.5;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = rgba(palette.guide, 0.28);
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // Primary live trace.
  ctx.beginPath();
  finite.forEach((v, i) => {
    const px = fx + i * stepX;
    const py = fy + fh - 3 - ((v - lo) / span) * (fh - 6);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.strokeStyle = rgba(accentRgb, 0.94);
  ctx.lineWidth = 1.4;
  ctx.stroke();
  ctx.lineWidth = 1;

  // Latest sample terminal reticle.
  const lastVal = finite[finite.length - 1];
  const lastX = fx + fw;
  const lastY = fy + fh - 3 - ((lastVal - lo) / span) * (fh - 6);
  ring(ctx, lastX - 1, lastY, 2.8, palette.paper ? accentRgb : palette.bright, 0.95);
  block(ctx, lastX - 2, lastY - 1, 2, 2, accentRgb, 1, dpr);

  // Optional sweeping scan gate when live.
  if (live && t > 0) {
    const gate = (t * 0.25) % 1;
    const idx = Math.min(finite.length - 1, Math.round(gate * (finite.length - 1)));
    const gx = fx + gate * fw;
    const gy = fy + fh - 3 - ((finite[idx] - lo) / span) * (fh - 6);
    block(ctx, gx, fy, 1, fh, palette.guide, 0.32, dpr);
    ring(ctx, gx, gy, 2.2, accentRgb, 0.85);
  }
}

/**
 * Security / readiness azimuth radar plotting real discrete signals as blips
 * (e.g. TLS trust, bind scope, loopback mirror, voice secure context).
 */
export function renderRadar(ctx, { w, h, dpr, palette, t }, props) {
  const { blips = [], tone = 'success', sweeping = true } = props;
  const accentRgb = toneRgb(palette, tone);
  drawPanelFrame(ctx, w, h, palette, dpr, accentRgb);

  const cx = w / 2;
  const cy = h / 2;
  const r = Math.max(10, Math.min(w, h) / 2 - 6);

  // Concentric range rings + crosshairs + outer azimuth ticks.
  for (let i = 1; i <= 3; i++) {
    ring(ctx, cx, cy, (r * i) / 3, palette.guide, i === 3 ? 0.44 : 0.22);
  }
  block(ctx, cx - r, cy, r * 2, 1, palette.guide, 0.22, dpr);
  block(ctx, cx, cy - r, 1, r * 2, palette.guide, 0.22, dpr);
  scaleTicks(ctx, cx, cy, r, r >= 24 ? 32 : 16, 0, TAU, palette.guide, 0.45);

  const sweep = sweeping && t > 0 ? t * 1.15 : -Math.PI / 4;
  if (sweeping && t > 0) {
    for (let i = 0; i < 4; i++) {
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, r, sweep - (i + 1) * 0.24, sweep - i * 0.24);
      ctx.fillStyle = rgba(accentRgb, 0.2 - i * 0.045);
      ctx.fill();
    }
    line(ctx, cx, cy, cx + Math.cos(sweep) * r, cy + Math.sin(sweep) * r, palette.paper ? accentRgb : palette.bright, 0.85, 1);
  }

  // Real posture blips placed deterministically around the compass.
  blips.forEach((blip, i) => {
    const angle = blip.angle != null ? blip.angle : (i / Math.max(1, blips.length)) * TAU - Math.PI / 2;
    const dist = r * clamp(blip.distance ?? 0.62, 0.22, 0.86);
    const bx = cx + Math.cos(angle) * dist;
    const by = cy + Math.sin(angle) * dist;
    const blipRgb = toneRgb(palette, blip.tone || tone);
    const age = sweeping && t > 0 ? (((sweep - angle) % TAU) + TAU) % TAU : 0.25;
    const alpha = clamp(1 - age * 0.1, 0.42, 1);

    block(ctx, bx - 1.5, by - 1.5, 3, 3, blipRgb, alpha, dpr);
    if (age < 1.1 && r >= 20) {
      brackets(ctx, bx - 4, by - 4, 8, 8, 2.5, blipRgb, Math.max(0.25, 0.9 - age * 0.7), dpr);
    }
  });
}

/**
 * Live federation mesh topology plotting `self` linked to each registered peer.
 * Online peers carry live telemetry pulses; syncing peers accelerate packet traffic;
 * offline/failed peers render broken links and warning/error rings.
 */
export function renderNetworkTopology(ctx, { w, h, dpr, palette, t }, props) {
  const { selfLabel = 'SELF', peers = [] } = props;
  const onlineCount = peers.filter((p) => p.status === 'online').length;
  const panelTone = peers.length === 0 ? 'muted' : onlineCount === peers.length ? 'success' : onlineCount > 0 ? 'accent' : 'warning';
  const accentRgb = toneRgb(palette, panelTone);

  drawPanelFrame(ctx, w, h, palette, dpr, accentRgb);
  drawGrid(ctx, 5, 5, w - 10, h - 10, palette, 18, dpr);

  const selfX = Math.max(36, Math.min(w * 0.22, 92));
  const selfY = h / 2;

  // Draw links and peer nodes.
  const count = peers.length;
  const rightX = w - 26;
  const spanX = Math.max(40, rightX - selfX - 24);

  peers.forEach((peer, idx) => {
    const frac = count === 1 ? 0.5 : idx / (count - 1);
    // Distribute peers cleanly across an arc/fan on the right side.
    const px = selfX + spanX * (0.58 + 0.34 * Math.sin(frac * Math.PI));
    const py = count === 1 ? selfY : 18 + frac * (h - 36);
    const isOnline = peer.status === 'online';
    const isSyncing = Boolean(peer.syncing);
    const nodeRgb = isOnline ? palette.success : peer.status === 'offline' ? palette.error : palette.warning;

    // Link path (orthogonal dog-leg bus for crisp schematic feel).
    const midX = selfX + (px - selfX) * 0.42;
    ctx.strokeStyle = rgba(isOnline ? nodeRgb : palette.muted, isOnline ? 0.52 : 0.28);
    ctx.lineWidth = 1;
    if (!isOnline) ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(selfX + 7, selfY);
    ctx.lineTo(midX, selfY);
    ctx.lineTo(midX, py);
    ctx.lineTo(px - 6, py);
    ctx.stroke();
    ctx.setLineDash([]);

    // Travelling packet on online links.
    if (isOnline && t > 0) {
      const speed = isSyncing ? 1.4 : 0.45;
      const k = (t * speed + idx * 0.29) % 1;
      // Interpolate along the 3-segment orthogonal path.
      let kx;
      let ky;
      if (k < 0.33) {
        const s = k / 0.33;
        kx = selfX + 7 + (midX - (selfX + 7)) * s;
        ky = selfY;
      } else if (k < 0.66) {
        const s = (k - 0.33) / 0.33;
        kx = midX;
        ky = selfY + (py - selfY) * s;
      } else {
        const s = (k - 0.66) / 0.34;
        kx = midX + (px - 6 - midX) * s;
        ky = py;
      }
      block(ctx, kx - 1.5, ky - 1.5, 3, 3, palette.paper ? nodeRgb : palette.bright, 0.96, dpr);
      if (peer.mutual) {
        // Reverse packet for bidirectional peers.
        const rk = 1 - k;
        const rx = rk < 0.5 ? selfX + 7 + (midX - (selfX + 7)) * (rk * 2) : midX + (px - 6 - midX) * ((rk - 0.5) * 2);
        const ry = rk < 0.5 ? selfY : py;
        block(ctx, rx - 1, ry - 1, 2, 2, palette.accent, 0.72, dpr);
      }
    }

    // Peer node housing.
    ring(ctx, px, py, 5, nodeRgb, isOnline ? 0.9 : 0.58, 0, TAU, 1.2);
    block(ctx, px - 2, py - 2, 4, 4, nodeRgb, isOnline ? 0.92 : 0.3, dpr);
    if (isSyncing && t > 0) {
      ring(ctx, px, py, 7 + ((t * 4) % 4), palette.accent, 0.55, 0, TAU, 1);
    }

    const name = String(peer.name || peer.id || 'PEER').slice(0, 12).toUpperCase();
    const latency = peer.latencyMs != null ? ` ${peer.latencyMs}ms` : '';
    lettering(ctx, px + 9, py + 2.5, `${name}${latency}`, palette.ink, isOnline ? 0.94 : palette.paper ? 0.68 : 0.55, 7.5, 'left', dpr, palette.fontMono);
  });

  // Self origin hub node.
  ring(ctx, selfX, selfY, 8, palette.accent, 0.45, 0, TAU, 1);
  ring(ctx, selfX, selfY, 5, palette.accent, 0.95, 0, TAU, 1.5);
  block(ctx, selfX - 2, selfY - 2, 4, 4, palette.paper ? palette.accent : palette.bright, 1, dpr);
  lettering(ctx, selfX, selfY + 17, String(selfLabel).slice(0, 10).toUpperCase(), palette.ink, palette.paper ? 0.94 : 0.85, 7.5, 'center', dpr, palette.fontMono);

  // Corner status telemetry stamp.
  lettering(ctx, w - 8, 13, `MESH ${onlineCount}/${count} ONLINE`, accentRgb, 0.92, 7.5, 'right', dpr, palette.fontMono);
}
