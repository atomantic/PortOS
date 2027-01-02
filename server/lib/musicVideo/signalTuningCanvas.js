/** Paint animated band displacement, wavy RF interference and a three-point grade on an editor or document canvas. */

// This function is also embedded verbatim by musicVideoGlitchRuntime. Keep it closed over no imports.
export function paintSignalTuning(ctx, width, height, t) {
  const image = ctx.getImageData(0, 0, width, height);
  const dst = image.data;
  const src = dst.slice();
  const tau = Math.PI * 2;
  const wave = turns => Math.sin(tau * turns);
  const time = t.phase + t.advance * t.age;
  const center = t.center + t.step * t.age;
  const fx = t.damage;
  const tick = fx ? Math.floor(t.age / fx.cadence) : 0;
  const recovery = fx?.release ? Math.min(1, (1 - t.age / fx.frames) / fx.release) : 1;
  const snapped = (pixel, extent, cell, offset) => {
    if (!cell) return pixel;
    const size = Math.max(1, Math.round(extent * cell));
    return Math.min(extent - 1, Math.floor(pixel / size) * size + Math.floor(size * offset));
  };
  const along = t.vertical ? width : height;
  const across = t.vertical ? height : width;
  // Compute the costly sines once per row/column. The RF carrier ripples across the band,
  // with fine luma at the third harmonic of its color interference.
  const rows = Array.from({ length: across }, (_, i) => {
    const v = i / across;
    const skew = 0.47 * wave(9 * v + time) + 0.18 * wave(27 * v - 1.7 * time);
    return { skew, sin: wave(skew), cos: Math.cos(tau * skew) };
  });
  const bands = Array.from({ length: along }, (_, i) => {
    const u = i / along;
    const d = (u - center) / t.width;
    const band = Math.max(0, Math.min(1, 3 - 6 * Math.abs(d)));
    const bend = t.shift * band * (wave(t.waves * d - time) + 0.045 * wave(11 * t.waves * d + 1.35 * time));
    const phi = t.density * u - time;
    return {
      shift: Math.round(-across * bend), carrier: t.carrier * band,
      sin: wave(phi), cos: Math.cos(tau * phi), split: Math.round(width * t.fringe * band),
      zone: t.bandOnly ? band : 1,
      damage: fx && Math.abs(d) < 0.5 ? fx.weight * recovery : 0,
      sign: fx && Math.floor((d + 0.5) * fx.strips) % 2 ? -1 : 1,
    };
  });
  const level = i => 0.2126 * src[i] + 0.7152 * src[i + 1] + 0.0722 * src[i + 2];
  for (let y = 0; y < height; y++) {
    const line = 1 - t.lines * 0.31 * (1 + Math.cos(tau * Math.min(229, Math.floor(height / 3)) * y / height));
    for (let x = 0; x < width; x++) {
      const a = bands[t.vertical ? x : y];
      const b = rows[t.vertical ? y : x];
      const warp = Math.round(-along * 0.009 * a.carrier * b.skew);
      let sx = (width + x + (t.vertical ? warp : a.shift)) % width;
      let sy = (height + y + (t.vertical ? a.shift : warp)) % height;
      let streak = 0;
      if (a.damage) {
        const sign = tick % 2 && fx.strips > 1 ? -a.sign : a.sign;
        const shift = Math.round(across * fx.slip * sign * a.damage);
        sx = (width + sx - (t.vertical ? 0 : shift)) % width;
        sy = (height + sy - (t.vertical ? shift : 0)) % height;
        sx = snapped(sx, width, fx.cellX * a.damage, (tick * 7 % 13) / 13);
        sy = snapped(sy, height, fx.cellY * a.damage, (tick * 5 % 11) / 11);
        sy = Math.round(sy + ((height - 1) * fx.source - sy) * fx.hold * a.damage);
        if (fx.dropout) {
          // Hash a scanline and a staggered cell, independent of playback order.
          const row = Math.floor(y / Math.max(1, Math.round(fx.thickness * height / 1080)));
          const cell = Math.floor(x / width / fx.length + (row * 17 % 31) / 31);
          const hash = ((row * 73 + cell * 217 + tick * 197) % 997) ** 2 % 991;
          if (hash < fx.dropout * 160) streak = a.damage;
        }
      }
      const sample = 4 * (sy * width + sx);
      const lum = Math.min(1, Math.max(0, (level(sample) / 255 - 0.5) * (1 + (t.gain - 1) * a.zone) + 0.5));
      const mix = t.mix * a.zone;
      const ink = mix * Math.min(lum / 0.6, (1 - lum) / 0.4);
      const scale = (1 + (t.sat - 1) * a.zone) * (1 - mix);
      const phase = a.sin * b.cos + a.cos * b.sin;
      const ripple = a.carrier * phase;
      const adjusted = (lum + t.inkY * ink) * line * (1 - 0.27 * ripple * (3 - 4 * phase * phase));
      const sourceLight = Math.min(255, Math.max(0, 255 * adjusted));
      const light = streak ? sourceLight + (255 * fx.light - sourceLight) * streak : sourceLight;
      const blue = sample + 4 * Math.max(-sx, Math.min(width - sx - 1, a.split));
      const red = sample + 4 * Math.max(-sx, Math.min(width - sx - 1, -a.split));
      const cb = Math.min(112, Math.max(-112, (src[blue + 2] - level(blue)) / 2.1124 * scale + t.inkU * ink + 21 * ripple));
      const cr = Math.min(112, Math.max(-112, (src[red] - level(red)) / 1.7927 * scale + t.inkV * ink - 14 * ripple));
      const i = 4 * (y * width + x);
      dst[i] = light + (1 - streak) * 1.7927 * cr;
      dst[i + 1] = light - (1 - streak) * (0.2132 * cb + 0.5329 * cr);
      dst[i + 2] = light + (1 - streak) * 2.1124 * cb;
    }
  }
  ctx.putImageData(image, 0, 0);
}
