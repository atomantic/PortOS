/** Adjustable in-shot tape weave, RF interference and luminance-based color treatments shared by the editors and renderers. */

export const TUNING_AXES = ['vertical', 'horizontal'];
export const TUNING_ZONES = ['frame', 'band'];
export const DAMAGE_RANGES = {
  dropouts: [0, 100], streakLength: [1, 30], thickness: [1, 8], brightness: [0, 100],
  slip: [-45, 45], strips: [1, 16], rowHold: [0, 100], sourceRow: [0, 100],
  cellWidth: [0, 25], cellHeight: [0, 25], cadence: [1, 12], recovery: [0, 100],
};
export const DAMAGE_DEFAULTS = {
  dropouts: 0, streakLength: 6, thickness: 1, brightness: 85,
  slip: 0, strips: 1, rowHold: 0, sourceRow: 50,
  cellWidth: 0, cellHeight: 0, cadence: 1, recovery: 0,
};
export const TUNING_RANGES = {
  ...DAMAGE_RANGES,
  amount: [0, 100], position: [0, 100], width: [1, 100], travel: [-100, 100],
  waves: [0.25, 12], speed: [-8, 8], phase: [0, 360], carrier: [0, 100], density: [8, 120],
  mix: [0, 100], contrast: [50, 200], saturation: [0, 200], fringe: [-100, 100], lines: [0, 100],
};

const vertical = {
  axis: 'vertical', position: 50, width: 88, travel: 0, amount: 8,
  waves: 2, speed: 1.25, phase: 30, carrier: 65, density: 42,
  zone: 'frame', color: '#1558ff', mix: 24, contrast: 108, saturation: 88, fringe: 4, lines: 16,
};
const grade = {
  ...vertical, width: 62, amount: 0, carrier: 0, lines: 0, fringe: 0,
  mix: 94, saturation: 100, contrast: 118,
};

const tape = {
  ...grade, axis: 'horizontal', zone: 'band', width: 28, mix: 0, contrast: 100, color: '#103aa8',
};

export const SIGNAL_PRESETS = [
  { id: 'vertical', label: 'Vertical weave', tuning: vertical },
  { id: 'bend', label: 'Tracking bend', tuning: {
    ...vertical, axis: 'horizontal', amount: 52, position: 74, travel: -48, width: 44, waves: 1.25,
    speed: -0.75, carrier: 0, mix: 0, contrast: 100, saturation: 100, fringe: 0, lines: 0,
  } },
  { id: 'cobalt', label: 'Cobalt', tuning: { ...grade, color: '#0647ac' } },
  { id: 'green', label: 'Green', tuning: { ...grade, color: '#429469' } },
  { id: 'crossed', label: 'Crossed signal', tuning: {
    ...vertical, axis: 'horizontal', width: 32, amount: 23, position: 78, travel: -56,
    waves: 1.75, speed: 2.25, carrier: 45, zone: 'band', mix: 80, color: '#00dbff', fringe: -63, lines: 32,
  } },
  { id: 'dropouts', label: 'Tape dropouts', tuning: {
    ...tape, position: 88, travel: -76, width: 14, dropouts: 38, mix: 42, streakLength: 5,
  } },
  { id: 'slices', label: 'Split strips', tuning: {
    ...tape, width: 64, slip: 12, strips: 5, cadence: 2, recovery: 60,
  } },
  { id: 'row', label: 'Held scanline', tuning: { ...tape, width: 18, rowHold: 100, sourceRow: 59 } },
  { id: 'blocks', label: 'Source blocks', tuning: {
    ...tape, width: 80, cellWidth: 3, cellHeight: 12, cadence: 3, slip: 6, strips: 6, recovery: 45,
  } },
];

export const isWholeShotSignal = glitch => glitch?.style === 'signal-tune' && glitch.wholeShot === true;

// Most in-shot effects one shot holds. Here so a caller of the limit does not load every transition painter.
export const MUSIC_VIDEO_SHOT_GLITCH_LIMIT = 8;

// Legacy takes, partial edits and imported camera defaults can reach the painter without a form.
export function normalizeSignalTuning(input) {
  const result = { ...vertical };
  if (!input) return result;
  if (TUNING_AXES.includes(input.axis)) result.axis = input.axis;
  if (TUNING_ZONES.includes(input.zone)) result.zone = input.zone;
  if (typeof input.color === 'string' && /^#[0-9a-f]{6}$/i.test(input.color)) result.color = input.color;
  for (const [key, [min, max]] of Object.entries(TUNING_RANGES)) {
    if (Number.isFinite(input[key])) result[key] = Math.min(max, Math.max(min, input[key]));
  }
  return result;
}

export const signalStylePatch = style => style === 'signal-tune'
  ? { style, wholeShot: true }
  : { style, wholeShot: undefined, tuning: undefined };

/** Convert the operator's percentages to frame-independent coefficients, including a black → ink → white palette. */
export function signalTreatment(g, frameCount) {
  const t = normalizeSignalTuning(g.tuning);
  const weight = Number.isFinite(g.strength) ? Math.min(1, Math.max(0, g.strength)) : 1;
  const [r, green, b] = [1, 3, 5].map(i => parseInt(t.color.slice(i, i + 2), 16));
  // Film and Music Video tag their limited-range output BT.709. Match the canvas to that matrix.
  const gray = 0.2126 * r + 0.7152 * green + 0.0722 * b;
  const frames = Number.isFinite(g.span) ? Math.max(1, g.span - 1) : frameCount - 1;
  const damage = { ...DAMAGE_DEFAULTS, ...t };
  const active = damage.dropouts || damage.slip || damage.rowHold || damage.cellWidth || damage.cellHeight;
  return {
    damage: active ? {
      dropout: damage.dropouts / 100, length: damage.streakLength / 100, thickness: damage.thickness,
      light: damage.brightness / 100, slip: damage.slip / 100, strips: Math.round(damage.strips),
      hold: damage.rowHold / 100, source: damage.sourceRow / 100,
      cellX: damage.cellWidth / 100, cellY: damage.cellHeight / 100, cadence: Math.round(damage.cadence),
      release: damage.recovery / 100, frames: Math.max(1, frames), weight,
    } : undefined,
    age: g.tick ?? g.index,
    vertical: t.axis === 'vertical', bandOnly: t.zone === 'band',
    center: t.position / 100, width: t.width / 100, step: t.travel / (100 * Math.max(1, frames)),
    shift: t.amount * weight * 0.0035, waves: t.waves, phase: t.phase / 360,
    advance: t.speed / (g.fps || 24), carrier: t.carrier * weight / 100, density: t.density,
    mix: t.mix * weight / 100, gain: 1 + (t.contrast / 100 - 1) * weight,
    sat: 1 + (t.saturation / 100 - 1) * weight, fringe: t.fringe * weight * 0.00065, lines: t.lines * weight / 100,
    inkY: gray / 255 - 0.6, inkU: (b - gray) / 2.1124, inkV: (r - gray) / 1.7927,
  };
}
