/**
 * Shared deterministic canvas painter for music-video transition and in-shot effect frames, plus the
 * sandboxed document runtime source.
 */

import { effectBox } from './effectPlacement.js';
import { paintSignalTuning } from './signalTuningCanvas.js';
import { blockBox, crtRasterBox, edgeGlows } from './musicVideoTransitions.js';

/** Create a deterministic painter for a selected transition or in-shot effect. */
export function createMusicVideoGlitchPainter({ blockBox, crtRasterBox, edgeGlows, boxFor = effectBox, tune = paintSignalTuning }) {
  const scratchCanvas = (() => {
    const pool = new Map();
    return (key, width, height) => {
      let canvas = pool.get(key);
      if (!canvas) { canvas = document.createElement('canvas'); pool.set(key, canvas); }
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      return canvas;
    };
  })();

  // Deterministic tape snow: the same frame always shows the same grain.
  let snowTile = null;
  function snow() {
    if (snowTile) return snowTile;
    snowTile = document.createElement('canvas');
    snowTile.width = 256;
    snowTile.height = 256;
    const ctx = snowTile.getContext('2d');
    if (!ctx) return snowTile;
    const image = ctx.createImageData(256, 256);
    let seed = 123457;
    for (let i = 0; i < image.data.length; i += 4) {
      // xorshift32: an LCG's low byte repeats every 256 pixels and draws stripes.
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      const v = (seed >>> 24) & 255;
      image.data[i] = v; image.data[i + 1] = v; image.data[i + 2] = v; image.data[i + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    return snowTile;
  }

  // The render's slip (one ffmpeg swaprect): band [y, y+h) moves `a` px over and the
  // edge it uncovers shows the strip beside it.
  function slip(ctx, src, a, y, h, width) {
    const d = Math.min(Math.abs(Math.round(a)), width - 1);
    if (d < 1 || h < 1) return;
    if (a > 0) {
      ctx.drawImage(src, 0, y, width - d, h, d, y, width - d, h);
      ctx.drawImage(src, d, y, d, h, 0, y, d, h);
    } else {
      ctx.drawImage(src, d, y, width - d, h, 0, y, width - d, h);
      ctx.drawImage(src, Math.max(0, width - 2 * d), y, d, h, width - d, y, d, h);
    }
  }

  // The render's vertical roll (one ffmpeg swaprect): the frame moves `a` px down (or up)
  // and the edge it uncovers shows the strip beside it.
  function roll(ctx, src, a, width, height, wrap) {
    if (wrap) {
      const seam = Math.round((a > 0 ? a : height + a) / 2) * 2;
      ctx.drawImage(src, 0, seam);
      ctx.drawImage(src, 0, seam - height);
      return;
    }
    const d = Math.min(Math.abs(Math.round(a)), height - 1);
    if (d < 1) return;
    if (a > 0) {
      ctx.drawImage(src, 0, 0, width, height - d, 0, d, width, height - d);
      ctx.drawImage(src, 0, d, width, d, 0, 0, width, d);
    } else {
      ctx.drawImage(src, 0, d, width, height - d, 0, 0, width, height - d);
      ctx.drawImage(src, 0, Math.max(0, height - 2 * d), width, d, 0, height - d, width, d);
    }
  }

  // The render's macroblock swap (one ffmpeg swaprect): two blocks trade places.
  function swapBlocks(ctx, src, sw, width, height) {
    const a = blockBox(sw.x1, sw.y1, sw.w, sw.h, width, height);
    const b = blockBox(sw.x2, sw.y2, sw.w, sw.h, width, height);
    const w = Math.min(a.w, b.w);
    const h = Math.min(a.h, b.h);
    if (w < 2 || h < 2) return;
    ctx.drawImage(src, a.x, a.y, w, h, b.x, b.y, w, h);
    ctx.drawImage(src, b.x, b.y, w, h, a.x, a.y, w, h);
  }

  // The render's smeared band: slipped like a tear, then blurred sideways. Squeezing the band
  // narrow and stretching it back smears it horizontally, as the render's sideways blur does.
  function smear(ctx, src, sm, width, height) {
    const y = Math.round(sm.y * height);
    const h = Math.min(Math.round(sm.h * height), height - y);
    if (h < 1) return;
    slip(ctx, src, sm.shift * width, y, h, width);
    const narrow = Math.max(1, Math.round(width / Math.max(1, (sm.blur || 0) * width * 1.5)));
    const band = scratchCanvas('smear', narrow, h);
    const bctx = band.getContext('2d');
    bctx.imageSmoothingEnabled = true;
    bctx.drawImage(ctx.canvas, 0, y, width, h, 0, 0, narrow, h);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(band, 0, 0, narrow, h, 0, y, width, h);
  }

  function foldRows(ctx, src, { y, wedge, amount }, width, height) {
    if (wedge) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, width, height);
    }
    for (let row = 0; row < height; row++) {
      const d = row / height - y;
      const bend = wedge ? Math.max(0, 1 - Math.abs(d - 0.34) / 0.34)
        : Math.max(0, 1 - 2.6 * Math.abs(d)) * (Math.sin(24 * d) + 0.065 * Math.sin(583 * d));
      const dx = Math.round(amount * bend * width);
      ctx.drawImage(src, 0, row, width, 1, dx, row, width, 1);
      if (dx && !wedge) ctx.drawImage(src, 0, row, width, 1, dx > 0 ? dx - width : dx + width, row, width, 1);
    }
  }

  // Keep the limited-range YUV levels and RF pattern in step with analogSignalFilter.
  function paintAnalogColor(ctx, { signal, chroma }, width, height) {
    const { kind, pitch, snow, amount, rainbow } = signal || {};
    const offset = 2 * Math.min(255, Math.round((chroma || 0) * width / 2));
    const recolor = amount && kind !== 'fold';
    if (!offset && !recolor) return;
    // Shift the two color carriers independently of luma. Shifting RGB here
    // would turn white noise into colored snow and expose bright side bars.
    const image = ctx.getImageData(0, 0, width, height);
    const pixels = image.data;
    const luma = new Float32Array(width), cb = new Float32Array(width), cr = new Float32Array(width);
    const gap = pitch ? Math.max(3, pitch * height / 1080) : 0;
    for (let row = 0; row < height; row++) {
      const v = row / height;
      const wobble = rainbow ? 0.7 * Math.sin(46 * v) + 0.5 * Math.sin(482 * v) : 0;
      for (let x = 0; x < width; x++) {
        const i = 4 * (row * width + x);
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        const level = 0.299 * r + 0.587 * g + 0.114 * b;
        const u = (b - level) / 2.017, w = (r - level) / 1.596;
        if (!recolor) {
          luma[x] = level; cb[x] = u; cr[x] = w;
          continue;
        }
        let target, blue, red;
        if (kind === 'contour') {
          const phase = row / gap + amount * (219 / 255) * level / 285;
          target = Math.max(0, Math.min(255, 1.6 * (level - 35))) * Math.max(0, Math.cos(2 * Math.PI * phase)) ** 2;
          blue = 10; red = -13;
        } else if (v < snow) {
          target = Math.abs(255 - 2 * level);
          const hue = 29 * x / width + wobble;
          blue = Math.min(112, Math.max(-112, 20 - u + (rainbow ? rainbow * Math.sin(hue) : 0)));
          red = Math.min(112, Math.max(-112, -34 - w + (rainbow ? rainbow * Math.cos(hue) : 0)));
        } else {
          const grain = ((73 * x + 151 * row + 997 * snow) % 4093) ** 2 * 157 % 4093;
          target = (16 + grain / 21) * 255 / 219;
          blue = 13; red = -11;
        }
        luma[x] = level + amount * (target - level);
        cb[x] = u + amount * (blue - u);
        cr[x] = w + amount * (red - w);
      }
      for (let x = 0; x < width; x++) {
        const i = 4 * (row * width + x);
        const u = cb[Math.max(0, x - offset)], w = cr[Math.min(width - 1, x + offset)];
        pixels[i] = luma[x] + 1.596 * w;
        pixels[i + 1] = luma[x] - 0.392 * u - 0.813 * w;
        pixels[i + 2] = luma[x] + 2.017 * u;
      }
    }
    ctx.putImageData(image, 0, 0);
  }

  const paint = (canvas, params, frame) => {
    if (Array.isArray(params?.layers)) {
      let painted = false;
      for (const layer of params.layers) painted = paint(canvas, layer, frame) || painted;
      return painted;
    }
    const width = canvas.width;
    const height = canvas.height;
    const out = canvas.getContext('2d');
    if (!out || !width || !height) return false;
    if (params.placement) {
      const { placement, ...layer } = params;
      const { x, y, w, h, left, top, right, bottom } = boxFor(placement, width, height);
      const region = scratchCanvas('placement', w, h);
      const ctx = region.getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(canvas, -x, -y);
      // Extend the last visible row/column like FFmpeg fillborders. Only
      // the intersection is copied back, at its original picture coordinates.
      if (left) ctx.drawImage(region, left, 0, 1, h, 0, 0, left, h);
      if (right) ctx.drawImage(region, w - right - 1, 0, 1, h, w - right, 0, right, h);
      if (top) ctx.drawImage(region, 0, top, w, 1, 0, 0, w, top);
      if (bottom) ctx.drawImage(region, 0, h - bottom - 1, w, 1, 0, h - bottom, w, bottom);
      if (!paint(region, layer, frame)) return false;
      out.drawImage(region, x, y);
      return true;
    }
    if (params.treatment) {
      tune(out, width, height, params.treatment);
      return true;
    }
    let cur = scratchCanvas('a', width, height);
    // Either scratch canvas may be the one paintAnalogColor reads after the slips.
    // The browser decides the backing store on the very first getContext call.
    const base = cur.getContext('2d', { willReadFrequently: true });
    base.globalCompositeOperation = 'source-over';
    base.globalAlpha = 1;
    if (params.raster) {
      const box = crtRasterBox(params.raster, width, height);
      base.fillStyle = '#000';
      base.fillRect(0, 0, width, height);
      if (box) {
        base.drawImage(canvas, box.x, box.y, box.w, box.h);
        if (params.raster.flash) {
          base.fillStyle = `rgba(255,255,255,${params.raster.flash})`;
          base.fillRect(box.x, box.y, box.w, box.h);
        }
      }
    } else {
      base.drawImage(canvas, 0, 0);
    }
    if (params.signal?.kind === 'fold' && params.signal.amount) foldRows(base, canvas, params.signal, width, height);
    // Slips in the render's order: the whole frame, then each torn band, ping-ponging two scratch canvases.
    const slips = [
      ...(params.roll ? [{ roll: params.roll * height }] : []),
      ...(params.shift ? [{ a: params.shift * width, y: 0, h: height }] : []),
      ...(params.tears || []).map((t) => ({ a: t.shift * width, y: Math.round(t.y * height), h: Math.round(t.h * height) })),
      ...(params.smears || []).map((sm) => ({ smear: sm })),
      ...(params.swaps || []).map((sw) => ({ swap: sw })),
    ];
    slips.forEach((s, i) => {
      const next = scratchCanvas(i % 2 ? 'a' : 'b', width, height);
      const ctx = next.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(cur, 0, 0);
      if (s.roll) roll(ctx, cur, s.roll, width, height, params.wrap);
      else if (s.swap) swapBlocks(ctx, cur, s.swap, width, height);
      else if (s.smear) smear(ctx, cur, s.smear, width, height);
      else slip(ctx, cur, s.a, s.y, Math.min(s.h, height - s.y), width);
      cur = next;
    });

    if (params.stretch) {
      const { y, h } = blockBox(0, params.stretch.y, 1, params.stretch.h, width, height);
      if (h) {
        const ctx = cur.getContext('2d');
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(cur, 0, y + h - 1, width, 1, 0, y, width, h);
        ctx.restore();
      }
    }
    if (params.defocus?.x) {
      // Downsample each axis independently to keep the sideways drag on
      // canvases without filter support. Restore full size before fringing.
      const w = Math.max(1, Math.min(width, Math.round(0.75 / params.defocus.x)));
      const h = Math.max(1, Math.min(height, Math.round(0.75 / params.defocus.y)));
      const soft = scratchCanvas('defocus', w, h);
      const ctx = soft.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(cur, 0, 0, w, h);
      const dst = cur.getContext('2d');
      dst.save();
      dst.filter = `blur(${params.defocus.y * height * 0.65}px)`;
      dst.drawImage(soft, 0, 0, width, height);
      dst.restore();
    }

    // Colour fringe: red and blue pulled apart sideways, rebuilt additively.
    out.globalCompositeOperation = 'source-over';
    out.globalAlpha = 1;
    const analog = params.signal || params.carrierShift;
    if (analog) paintAnalogColor(cur.getContext('2d'), params, width, height);
    const fringe = analog ? 0 : Math.round((params.chroma || 0) * width);
    if (fringe > 0) {
      out.fillStyle = '#000';
      out.fillRect(0, 0, width, height);
      [['#f00', -fringe], ['#0f0', 0], ['#00f', fringe]].forEach(([mask, dx], i) => {
        const layer = scratchCanvas(`c${i}`, width, height);
        const lctx = layer.getContext('2d');
        lctx.globalCompositeOperation = 'source-over';
        lctx.fillStyle = '#000';
        lctx.fillRect(0, 0, width, height);
        lctx.drawImage(cur, dx, 0);
        lctx.globalCompositeOperation = 'multiply';
        lctx.fillStyle = mask;
        lctx.fillRect(0, 0, width, height);
        lctx.globalCompositeOperation = 'source-over';
        out.globalCompositeOperation = 'lighter';
        out.drawImage(layer, 0, 0);
      });
      out.globalCompositeOperation = 'source-over';
    } else {
      out.drawImage(cur, 0, 0);
    }

    // Brightness and saturation, in the render's order (before the bar, lines and snow).
    const bright = params.bright ?? 1;
    const sat = params.sat ?? 1;
    if (bright > 1) {
      // Adding the picture to itself at (b - 1) scales it by b.
      const lit = scratchCanvas('lit', width, height);
      lit.getContext('2d').drawImage(canvas, 0, 0);
      out.globalCompositeOperation = 'lighter';
      out.globalAlpha = Math.min(1, bright - 1);
      out.drawImage(lit, 0, 0);
    } else if (bright < 1) {
      out.globalAlpha = 1 - bright;
      out.fillStyle = '#000';
      out.fillRect(0, 0, width, height);
    }
    if (sat < 1) {
      out.globalCompositeOperation = 'saturation';
      out.globalAlpha = 1 - sat;
      out.fillStyle = '#808080';
      out.fillRect(0, 0, width, height);
    }
    out.globalCompositeOperation = 'source-over';
    out.globalAlpha = 1;
    for (const b of params.blocks || []) {
      const box = blockBox(b.x, b.y, b.w, b.h, width, height);
      out.globalAlpha = b.alpha;
      out.fillStyle = `#${b.color}`;
      out.fillRect(box.x, box.y, box.w, box.h);
    }
    const addQuadraticStops = (ramp, hex) => {
      // Quadratic (1 - t)^2 falloff matching ffmpeg glowFilter's pow(max(0, 1 - d), 2).
      const rgb = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(',');
      for (const t of [0, 0.25, 0.5, 0.75, 1]) ramp.addColorStop(t, `rgba(${rgb},${(1 - t) ** 2})`);
    };
    for (const glow of edgeGlows(params.glows)) {
      out.save();
      out.globalCompositeOperation = glow.blend === 'screen' ? 'screen' : 'source-over';
      out.globalAlpha = glow.alpha;
      if (glow.shape === 'radial') {
        const cx = glow.x * width;
        const cy = glow.y * height;
        const rx = Math.max(1, glow.rx * width);
        const ry = Math.max(1, glow.ry * height);
        out.translate(cx, cy);
        out.scale(rx, ry);
        const ramp = out.createRadialGradient(0, 0, 0, 0, 0, 1);
        addQuadraticStops(ramp, glow.color);
        out.fillStyle = ramp;
        out.fillRect(-1.5, -1.5, 3, 3);
      } else {
        const reach = glow.size * (glow.side === 'left' || glow.side === 'right' ? width : height);
        const [x0, y0, x1, y1] = glow.side === 'left' ? [0, 0, reach, 0] : glow.side === 'right' ? [width, 0, width - reach, 0]
          : glow.side === 'top' ? [0, 0, 0, reach] : [0, height, 0, height - reach];
        const ramp = out.createLinearGradient(x0, y0, x1, y1);
        if (glow.blend === 'screen') {
          addQuadraticStops(ramp, glow.color);
        } else {
          ramp.addColorStop(0, `#${glow.color}`);
          ramp.addColorStop(1, `#${glow.color}00`);
        }
        out.fillStyle = ramp;
        out.fillRect(0, 0, width, height);
      }
      out.restore();
    }
    out.globalAlpha = 1;
    for (const bar of [...(params.bar ? [params.bar] : []), ...(params.bars || [])]) {
      out.fillStyle = `rgba(255,255,255,${bar.alpha})`;
      out.fillRect(0, Math.round(bar.y * height), width, Math.max(2, Math.round(bar.h * height)));
    }
    if (params.lines) {
      const gap = Math.max(2, Math.round(height / 270));
      out.fillStyle = `rgba(0,0,0,${params.lines})`;
      for (let y = 0; y < height; y += gap) out.fillRect(0, y, width, Math.max(1, Math.floor(gap / 2)));
    }
    if (params.noise) {
      const pattern = out.createPattern(snow(), 'repeat');
      if (pattern) {
        out.save();
        out.globalCompositeOperation = 'overlay';
        out.globalAlpha = Math.min(1, params.noise);
        // Each frame shifts the grain, as the render's temporal noise does.
        out.translate((frame * 97) % 256, (frame * 61) % 256);
        out.fillStyle = pattern;
        out.fillRect(-256, -256, width + 256, height + 256);
        // Past 1 the snow drowns the picture: a dead channel's static.
        if (params.noise > 1) {
          out.globalCompositeOperation = 'source-over';
          out.globalAlpha = Math.min(1, params.noise - 1);
          out.fillRect(-256, -256, width + 256, height + 256);
        }
        out.restore();
      }
    }
    if (sat > 1) {
      const saturated = scratchCanvas('saturated', width, height);
      const target = saturated.getContext('2d');
      target.filter = `saturate(${sat})`;
      target.drawImage(canvas, 0, 0);
      target.filter = 'none';
      out.drawImage(saturated, 0, 0);
    }
    return true;
  };
  return paint;
}

/** Inline the same painter into the sandboxed document host, without a network import. */
export function musicVideoGlitchRuntime() {
  return `globalThis.__portosMusicVideoGlitch = (${createMusicVideoGlitchPainter.toString()})({ boxFor: ${effectBox.toString()}, tune: ${paintSignalTuning.toString()}, blockBox: (() => { const even = n => Math.round(n / 2) * 2; return ${blockBox.toString()}; })(), crtRasterBox: ${crtRasterBox.toString()}, edgeGlows: ${edgeGlows.toString()} });`;
}
