/**
 * PortOS motion kit — deterministic motion and sound helpers for seekable HTML
 * compositions. Load it as a classic script (`<script src="portos-motion.js">`)
 * and read `globalThis.PortosMotion`.
 *
 * Every helper is a pure function of time, so `portosComposition.seek(t)` can
 * paint frame 812 without simulating frames 0–811 and a render is identical on
 * every run. No timers, no Math.random, no network, no carried state.
 *
 * Text: graphemes, typing and typedAt for seeded keystrokes; followWidth
 * for a spring-smoothed caret or input width; reveal, counter and scramble
 * for kinetic type. Walkthroughs: cursor for paths and presses, frameRect
 * for camera transforms and expandClip for a control-to-viewport reveal.
 */
(function install(root) {
  'use strict';

  const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));

  // Closed-form damped spring from 0 to 1, t seconds after it starts. Motion
  // with mass: it accelerates, overshoots a hair when underdamped, and settles.
  function spring(t, stiffness = 170, damping = 26) {
    if (t <= 0) return 0;
    const w0 = Math.sqrt(stiffness);
    const zeta = damping / (2 * w0);
    if (zeta < 1) {
      const wd = w0 * Math.sqrt(1 - zeta * zeta);
      return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
    }
    // Critically damped (overdamped values are treated as critical).
    return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
  }

  // [stiffness, damping] presets. Snappy for UI leading edges, default for
  // cards/containers/camera, heavy for big type and lockups (no overshoot),
  // playful for mascots and stickers (visible overshoot).
  const SPRINGS = Object.freeze({
    snappy: Object.freeze([320, 30]),
    default: Object.freeze([170, 26]),
    heavy: Object.freeze([120, 22]),
    playful: Object.freeze([220, 14]),
  });

  const preset = (name) => SPRINGS[name] || SPRINGS.default;

  // A value that changes target several times: one spring per change, each
  // starting at its own time, summed. Continuous motion with no restart pops.
  // keys: [[time, value], ...] sorted by time.
  function track(t, keys, stiffness = 170, damping = 26) {
    if (!keys.length) return 0;
    let value = keys[0][1];
    for (let i = 1; i < keys.length; i++) {
      value += (keys[i][1] - keys[i - 1][1]) * spring(t - keys[i][0], stiffness, damping);
    }
    return value;
  }

  // A tab indicator or selection bar that stretches while it travels: the
  // leading edge rides a stiffer spring than the trailing edge.
  function indicator(t, stops, width = 120) {
    const lead = track(t, stops, 320, 30);
    const trail = track(t, stops, 140, 22);
    return { left: Math.min(lead, trail), right: Math.max(lead, trail) + width };
  }

  // Opacity for content inside a morphing container: it enters just after the
  // morph starts and leaves just before the next one, so text never overlaps.
  function swapAlpha(t, tIn, tOut) {
    return Math.min(clamp((t - tIn - 0.08) / 0.12), clamp((tOut - 0.1 - t) / 0.1));
  }

  // Wrap time for seamless loops; negative time wraps too.
  const loopT = (t, duration) => ((t % duration) + duration) % duration;

  // The output frame a time belongs to. Shutter motion blur samples times on
  // both sides of each frame's centre, so per-frame flicker keyed to
  // floor(t * fps) would change mid-shutter; rounding holds it for the frame.
  const frameIdx = (t, fps) => Math.round(t * fps);

  // Seeded PRNG (mulberry32). Create one per element/scene with a fixed seed,
  // inside seek(t), so the same t always draws the same frame.
  function rng(seed) {
    let state = seed | 0;
    return () => {
      state = (state + 0x6d2b79f5) | 0;
      let v = Math.imul(state ^ (state >>> 15), 1 | state);
      v = (v + Math.imul(v ^ (v >>> 7), 61 | v)) ^ v;
      return ((v ^ (v >>> 14)) >>> 0) / 2 ** 32;
    };
  }

  // A beat grid for cutting picture and sound on the same clock.
  function beats(bpm = 120, { offsetSec = 0, beatsPerBar = 4 } = {}) {
    const beatSec = 60 / bpm;
    return Object.freeze({
      bpm,
      beatSec,
      barSec: beatSec * beatsPerBar,
      at: (beat) => offsetSec + beat * beatSec,
      bar: (bar) => offsetSec + bar * beatSec * beatsPerBar,
      index: (t) => Math.floor((t - offsetSec) / beatSec),
      phase: (t) => loopT(t - offsetSec, beatSec) / beatSec,
      list: (durationSec) => {
        const times = [];
        for (let time = offsetSec; time < durationSec; time += beatSec) times.push(Math.round(time * 1000) / 1000);
        return times;
      },
    });
  }

  // Index of the last entry of a sorted array that is <= t, or -1.
  function lastAtOrBefore(sorted, t) {
    let lo = 0;
    let hi = sorted.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found;
  }

  const segmenter = typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

  function graphemes(text) {
    return segmenter ? Array.from(segmenter.segment(text), ({ segment }) => segment) : Array.from(text);
  }

  function typing(text, { start, end, seed }) {
    if (end < start) throw new RangeError('typing end must be at or after start');
    const letters = graphemes(text);
    if (letters.length < 2) return { times: letters.length ? [start] : [] };

    const random = rng(seed);
    const times = [0];
    for (let i = 1; i < letters.length; i++) {
      const previous = letters[i - 1];
      let interval = 0.8 + random() * 0.4;
      if (previous === letters[i]) interval *= 0.65;
      else if (/[.,:;!?]/u.test(previous)) interval *= 2.5;
      else if (/\s/u.test(previous)) interval *= 1.7;
      times.push(times[i - 1] + interval);
    }
    const last = times.length - 1;
    return { times: times.map((time, i) => i === last ? end : start + (time / times[last]) * (end - start)) };
  }

  function typedAt(text, times, t) {
    const index = lastAtOrBefore(times, t);
    const typingNow = index >= 0 && t <= times[times.length - 1];
    return { text: graphemes(text).slice(0, index + 1).join(''), caretOn: typingNow || loopT(t, 0.53) < 0.265 };
  }

  function followWidth(t, times, prefixWidths, tau = 0.08) {
    if (prefixWidths.length !== times.length + 1) {
      throw new RangeError('followWidth needs one prefix width per key plus the initial width');
    }
    if (!(tau > 0)) throw new RangeError('followWidth tau must be positive');
    let width = prefixWidths[0];
    for (let i = 0; i < times.length && times[i] < t; i++) {
      const response = spring((t - times[i]) / tau, 1, 2);
      width += (prefixWidths[i + 1] - prefixWidths[i]) * response;
    }
    return width;
  }

  function cursor(t, path, clicks = []) {
    const xKeys = path.map(([time, x]) => [time, x]);
    const yKeys = path.map(([time, , y]) => [time, y]);
    const position = (time) => ({
      x: track(time, xKeys, ...SPRINGS.snappy),
      y: track(time, yKeys, ...SPRINGS.snappy),
    });
    const pressSec = 0.12;
    let pressed = false;
    let depth = 0;
    for (const click of clicks) {
      const arrival = position(click.t - pressSec);
      const action = position(click.t);
      if (!path.length || Math.max(
        Math.hypot(arrival.x - click.x, arrival.y - click.y),
        Math.hypot(action.x - click.x, action.y - click.y),
      ) > 6) {
        throw new Error(`cursor arrives late for click at ${click.t}s`);
      }
      const release = click.t + pressSec;
      if (t >= click.t && t < release) pressed = true;
      const response = t < release
        ? spring(t - click.t, ...SPRINGS.snappy) / spring(pressSec, ...SPRINGS.snappy)
        : 1 - spring(t - release, ...SPRINGS.snappy);
      depth = Math.max(depth, clamp(response));
    }
    return { ...position(t), pressed, pressScale: 1 - 0.1 * depth };
  }

  // Apply translate(x, y) scale(scale) with transform-origin at 0 0.
  function frameRect(rect, viewport, { padding = 48 } = {}) {
    const scale = Math.max(0, Math.min(
      (viewport.width - 2 * padding) / rect.width,
      (viewport.height - 2 * padding) / rect.height,
    ));
    return {
      scale,
      x: viewport.width / 2 - (rect.x + rect.width / 2) * scale,
      y: viewport.height / 2 - (rect.y + rect.height / 2) * scale,
    };
  }

  const progressAt = (t, start, duration) => t >= start + duration ? 1 : clamp((t - start) / duration);

  function reveal(t, count, { start, stagger = 0.06, duration = 0.5, order = 'forward', seed }) {
    const indices = Array.from({ length: count }, (_, i) => i);
    if (order === 'center') {
      const center = (count - 1) / 2;
      indices.sort((a, b) => Math.abs(a - center) - Math.abs(b - center));
    } else if (order === 'random') {
      const random = rng(seed);
      for (let i = indices.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [indices[i], indices[j]] = [indices[j], indices[i]];
      }
    }
    const values = new Array(indices.length);
    indices.forEach((index, rank) => { values[index] = progressAt(t, start + rank * stagger, duration); });
    return values;
  }

  // Fit one second of a spring's response into the caller's duration.
  function springProgress(t, start, duration, presetName) {
    const progress = progressAt(t, start, duration);
    const settings = preset(presetName);
    return progress === 1 ? 1 : clamp(spring(progress, ...settings) / spring(1, ...settings));
  }

  function counter(t, { from, to, start, duration, decimals = 0 }) {
    const progress = springProgress(t, start, duration, 'heavy');
    return (progress === 1 ? to : from + (to - from) * progress).toFixed(decimals);
  }

  function scramble(t, text, { start, duration, seed, glyphs = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' }) {
    if (t < start || t >= start + duration) return text;
    const letters = graphemes(text);
    const symbols = graphemes(glyphs);
    if (!symbols.length) return text;
    const settled = Math.floor(progressAt(t, start, duration) * letters.length);
    const random = rng((seed | 0) + frameIdx(t - start, 24));
    return letters.map((letter, i) => i < settled || /\s/u.test(letter)
      ? letter
      : symbols[Math.floor(random() * symbols.length)]).join('');
  }

  function expandClip(t, fromRect, viewport, { start, duration, radius = 0 }) {
    const remaining = 1 - springProgress(t, start, duration, 'default');
    const { x, y, width, height } = fromRect;
    const insets = [y, viewport.width - x - width, viewport.height - y - height, x];
    return `inset(${insets.map(value => `${value * remaining}px`).join(' ')} round ${radius * remaining}px)`;
  }

  // Loud-band aliases for the onset lists: "kick-ish", "snare-ish", "hat-ish".
  // Frequency-band heuristics, not stem separation.
  const HIT_BANDS = Object.freeze({ kick: 'low', snare: 'mid', hat: 'high', low: 'low', mid: 'mid', high: 'high' });

  // Pure lookups over a song's analysis JSON (the project's `audioAnalysis`),
  // so a scrubbed or re-rendered frame reads exactly the same values: nothing
  // here holds state or listens to audio. `data.features` may be null (analysis
  // predates the feature track); `ready` says so and env/hit then return 0.
  function song(data = {}) {
    const features = data && data.features;
    const envelopes = features && features.envelopes;
    const onsets = (features && features.onsets) || {};
    const fps = envelopes && envelopes.fps > 0 ? envelopes.fps : 0;
    const beatTimes = (data && data.beats) || [];
    const barTimes = (data && data.downbeats) || [];
    const sections = (data && data.sections) || [];

    // Envelope value at time t: linear between frames, 0 outside the covered span.
    function env(name, t) {
      const series = envelopes && envelopes[name];
      if (!series || !series.length || t < 0) return 0;
      const pos = t * fps;
      const i = Math.floor(pos);
      if (i >= series.length) return 0;
      const a = series[i];
      const b = i + 1 < series.length ? series[i + 1] : a;
      return a + (b - a) * (pos - i);
    }

    // Decaying pulse: each onset at or before t contributes 0.5 ** (age / halfLife).
    // Sums are capped at 12 half-lives back, where a pulse is below 0.03%.
    function hit(kind, t, halfLife = 0.12) {
      const times = onsets[HIT_BANDS[kind] || kind];
      if (!times || !times.length || !(halfLife > 0)) return 0;
      let total = 0;
      for (let i = lastAtOrBefore(times, t); i >= 0 && t - times[i] <= halfLife * 12; i--) {
        total += Math.pow(0.5, (t - times[i]) / halfLife);
      }
      return total;
    }

    // Index of the beat (or bar) that started most recently, -1 before the first.
    const beatAt = (t) => lastAtOrBefore(beatTimes, t);
    const barAt = (t) => lastAtOrBefore(barTimes, t);

    // 0..1 progress through the current beat. Before the first / after the last
    // beat the nearest interval is extended so the phase keeps cycling.
    function beatPhase(t) {
      const n = beatTimes.length;
      if (n === 0) return 0;
      const i = beatAt(t);
      if (i >= 0 && i < n - 1) return (t - beatTimes[i]) / (beatTimes[i + 1] - beatTimes[i]);
      const interval = n > 1 ? (i < 0 ? beatTimes[1] - beatTimes[0] : beatTimes[n - 1] - beatTimes[n - 2]) : (data.bpm ? 60 / data.bpm : 0);
      return interval > 0 ? loopT(t - beatTimes[i < 0 ? 0 : n - 1], interval) / interval : 0;
    }

    // The section containing t as { index, label, startSec, endSec, energy,
    // progress } (progress 0..1), or null between/outside sections.
    function sectionAt(t) {
      for (let index = 0; index < sections.length; index++) {
        const section = sections[index];
        if (t >= section.startSec && t < section.endSec) {
          return { ...section, index, progress: (t - section.startSec) / (section.endSec - section.startSec) };
        }
      }
      return null;
    }

    return Object.freeze({
      ready: !!envelopes,
      truncatedAtSec: (features && features.truncatedAtSec) ?? null,
      env, hit, beatAt, barAt, beatPhase, sectionAt,
    });
  }

  // Synthesized UI sound effects: [lengthSec, (localTime, noise) => sample].
  const VOICES = Object.freeze({
    click: [0.05, (t) => Math.sin(2 * Math.PI * 1800 * t) * Math.exp(-t * 90) * 0.5],
    tick: [0.03, (t) => Math.sin(2 * Math.PI * 3200 * t) * Math.exp(-t * 160) * 0.3],
    pop: [0.15, (t) => Math.sin(2 * Math.PI * (600 + 900 * t) * t) * Math.exp(-t * 30) * 0.4],
    thump: [0.5, (t) => Math.sin(2 * Math.PI * (90 - 60 * t) * t) * Math.exp(-t * 9) * 0.9],
    whoosh: [0.35, (t, noise) => noise() * Math.sin(Math.PI * Math.min(1, t / 0.35)) * 0.25],
    riser: [1, (t, noise) => (noise() * 0.15 + Math.sin(2 * Math.PI * (200 + 600 * t * t) * t) * 0.1) * t],
  });

  // Add cue sounds into a mono sample buffer in place.
  // cues: [{ t, type, gain? }] with type one of Object.keys(VOICES).
  function mixCues(samples, sampleRate, cues, gain = 1) {
    cues.forEach((cue, index) => {
      const voice = VOICES[cue.type];
      if (!voice) throw new Error(`Unknown sound cue type: ${cue.type}`);
      const [lengthSec, fn] = voice;
      const noiseRng = rng(0x5eed + index);
      const noise = () => noiseRng() * 2 - 1;
      const start = Math.floor(cue.t * sampleRate);
      const level = gain * (cue.gain ?? 1);
      const length = Math.floor(lengthSec * sampleRate);
      for (let i = 0; i < length && start + i < samples.length; i++) {
        if (start + i >= 0) samples[start + i] += fn(i / sampleRate, noise) * level;
      }
    });
    return samples;
  }

  // Soft-limit a buffer into [-1, 1] and return a plain array — the shape
  // `portosComposition.renderAudio` must return.
  function toPcm(samples, drive = 1) {
    const out = new Array(samples.length);
    for (let i = 0; i < samples.length; i++) out[i] = clamp(Math.tanh(samples[i] * drive), -1, 1);
    return out;
  }

  // One-call SFX track: render cue sounds onto a silent bed of the right length.
  function renderCues({ sampleRate, durationSec, cues, gain = 1 }) {
    const samples = new Float32Array(Math.round(sampleRate * durationSec));
    return toPcm(mixCues(samples, sampleRate, cues, gain));
  }

  function markPath(ctx, path) {
    ctx.moveTo(...path.start);
    for (const segment of path.segments) ctx.bezierCurveTo(...segment);
    if (path.closed) ctx.closePath();
  }

  function drawOn(ctx, mark, progress, style = {}) {
    let remaining = clamp(progress) * mark.length;
    ctx.save();
    try {
      ctx.strokeStyle = style.stroke || '#fff';
      ctx.lineWidth = style.lineWidth ?? 0.01;
      for (const path of mark.paths) {
        if (remaining <= 0) break;
        ctx.setLineDash(remaining >= path.length ? [] : [remaining, mark.length * 2]);
        ctx.lineDashOffset = 0;
        ctx.beginPath(); markPath(ctx, path); ctx.stroke();
        remaining -= path.length;
      }
    } finally { ctx.restore(); }
  }

  function plotter(ctx, mark, progress, style = {}) {
    drawOn(ctx, mark, progress, style);
    const count = mark.paths.reduce((total, path) => total + path.segments.length, 0);
    let remaining = Math.floor(clamp(progress) * count);
    ctx.save();
    try {
      const r = style.radius ?? 0.012;
      ctx.strokeStyle = style.handle || '#8396ad';
      ctx.fillStyle = style.anchor || '#ffae42';
      ctx.lineWidth = style.handleWidth ?? 0.003;
      for (const path of mark.paths) {
        let [x, y] = path.start;
        for (const [ax, ay, bx, by, ex, ey] of path.segments) {
          if (remaining-- <= 0) return;
          ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(x, y); ctx.moveTo(bx, by); ctx.lineTo(ex, ey); ctx.stroke();
          ctx.fillRect(x - r, y - r, 2*r, 2*r); ctx.fillRect(ex - r, ey - r, 2*r, 2*r);
          x = ex; y = ey;
        }
      }
    } finally { ctx.restore(); }
  }

  // Uniform arc-length samples keep corners and differing SVG command counts
  // from changing the correspondence as the interpolation parameter changes.
  function sampleContour(path, count) {
    const points = [path.start];
    const distances = [0];
    let length = 0, previous = path.start;
    for (const c of path.segments) {
      const [x, y] = previous;
      for (let step = 1; step <= 24; step++) {
        const t = step / 24, u = 1 - t;
        const point = [u**3*x + 3*u*u*t*c[0] + 3*u*t*t*c[2] + t**3*c[4],
          u**3*y + 3*u*u*t*c[1] + 3*u*t*t*c[3] + t**3*c[5]];
        length += Math.hypot(point[0] - previous[0], point[1] - previous[1]);
        previous = point; points.push(point); distances.push(length);
      }
    }
    let j = 1;
    return Array.from({ length: count }, (_, i) => {
      const at = length * i / (count - 1);
      while (j < points.length - 1 && distances[j] < at) j++;
      const f = (at - distances[j-1]) / (distances[j] - distances[j-1] || 1);
      return points[j-1].map((a, axis) => a + (points[j][axis] - a) * f);
    });
  }

  function morph(markA, markB, progress) {
    const t = clamp(progress);
    const paths = [];
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity, length = 0;
    for (let i = 0; i < Math.max(markA.paths.length, markB.paths.length); i++) {
      const a = markA.paths[i], b = markB.paths[i];
      const template = t === 1 ? b || a : a || b;
      const count = clamp(1 + 8 * Math.max(a?.segments.length || 0, b?.segments.length || 0), 17, 513);
      const from = a ? sampleContour(a, count) : Array(count).fill(b.start);
      const to = b ? sampleContour(b, count) : Array(count).fill(a.start);
      const path = { ...template, closed: t === 1 ? Boolean(b?.closed) : t === 0 ? Boolean(a?.closed) : Boolean(a?.closed && b?.closed), segments: [], length: 0 };
      let previous;
      for (let j = 0; j < count; j++) {
        const [x, y] = from[j].map((v, axis) => v + (to[j][axis] - v) * t);
        left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x); bottom = Math.max(bottom, y);
        if (previous) {
          const dx = x - previous[0], dy = y - previous[1];
          path.segments.push([previous[0] + dx/3, previous[1] + dy/3, x - dx/3, y - dy/3, x, y]);
          path.length += Math.hypot(dx, dy);
        } else path.start = [x, y];
        previous = [x, y];
      }
      length += path.length; paths.push(path);
    }
    return { paths, length, bounds: { x: left, y: top, width: right-left, height: bottom-top } };
  }

  function fillSweep(ctx, mark, progress, colors = ['#fff', '#53a7ff']) {
    const { x, y, width, height } = mark.bounds;
    const fraction = clamp(progress);
    if (!fraction || !width || !height) return;
    ctx.save();
    try {
      ctx.beginPath(); ctx.rect(x, y, width*fraction, height); ctx.clip();
      if (Array.isArray(colors)) {
        const gradient = ctx.createLinearGradient(x, y, x + width*fraction, y);
        colors.forEach((color, i) => gradient.addColorStop(i / Math.max(1, colors.length - 1), color));
        ctx.fillStyle = gradient;
      } else ctx.fillStyle = colors;
      let shape, rule;
      for (const path of mark.paths) {
        if (path.shape !== shape) {
          if (shape !== undefined) ctx.fill(rule);
          ctx.beginPath(); shape = path.shape; rule = path.fillRule;
        }
        markPath(ctx, path);
      }
      if (shape !== undefined) ctx.fill(rule);
    } finally { ctx.restore(); }
  }


  root.PortosMotion = Object.freeze({
    drawOn, plotter, morph, fillSweep,
    clamp, spring, SPRINGS, preset, track, indicator, swapAlpha, loopT, frameIdx, rng, beats,
    VOICES, mixCues, toPcm, renderCues, song,
    graphemes, typing, typedAt, followWidth, cursor, frameRect, reveal, counter, scramble, expandClip,
  });
})(globalThis);
