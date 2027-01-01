/**
 * Progressive mastery-gated ladders for the numeric-knob math drills
 * (`doubling-chain`, `serial-subtraction`, `estimation`) across their full
 * `ADAPTIVE_SPECS` bounds. Pure and side-effect-free.
 */

import { ADAPTIVE_SPECS } from './postAdaptive.js';
import { createProgression, PROGRESSION_MASTERY_DEFAULTS } from './postProgression.js';

export const MATH_LADDER_TYPES = ['doubling-chain', 'serial-subtraction', 'estimation'];

export const MATH_LADDER_MASTERY_DEFAULTS = {
  ...PROGRESSION_MASTERY_DEFAULTS,
  // One completion-qualified drill per sample (mirrors ADAPTIVE_DEFAULTS.minSamples
  // and COGNITIVE_MASTERY_DEFAULTS.minSamples).
  minSamples: 3,
  targetAccuracy: 0.9,
  minCompletion: 0.75,
  windowDays: 30,
  responseMsCap: 120000,
  recentRunRecovery: true,
};

function buildLadderValues(spec) {
  const values = [];
  if (spec.harderIsHigher) {
    for (let v = spec.min; v < spec.max; v += spec.step) values.push(v);
    values.push(spec.max);
  } else {
    for (let v = spec.max; v > spec.min; v -= spec.step) values.push(v);
    values.push(spec.min);
  }
  return values;
}

// Composite Serial Subtraction rungs across ADAPTIVE_SPECS['serial-subtraction']
// step bounds [5..20], pairing progressive step counts with varied subtrahends
// and safe startRange floors (startRange[0] >= steps * subtrahend) so chains
// never drop below zero.
const SERIAL_SUBTRACTION_RUNGS = [
  { steps: 5, subtrahend: 3, startRange: [50, 100] },
  { steps: 7, subtrahend: 4, startRange: [60, 120] },
  { steps: 9, subtrahend: 6, startRange: [100, 180] },
  { steps: 11, subtrahend: 7, startRange: [100, 200] },
  { steps: 13, subtrahend: 8, startRange: [120, 240] },
  { steps: 15, subtrahend: 9, startRange: [150, 280] },
  { steps: 17, subtrahend: 13, startRange: [240, 380] },
  { steps: 19, subtrahend: 17, startRange: [340, 500] },
  { steps: 20, subtrahend: 19, startRange: [400, 600] },
];

function describeMathRung(type, descriptor) {
  if (type === 'estimation') return `±${descriptor}% tolerance`;
  if (type === 'serial-subtraction') return `${descriptor.steps} steps (-${descriptor.subtrahend})`;
  return `${descriptor} steps`;
}

function cloneRungConfig(ladder, idx) {
  const descriptor = ladder.levels[idx];
  if (ladder.type === 'serial-subtraction') {
    return {
      steps: descriptor.steps,
      subtrahend: descriptor.subtrahend,
      startRange: [...descriptor.startRange],
    };
  }
  return { [ladder.field]: descriptor };
}

export const MATH_LADDERS = Object.fromEntries(
  MATH_LADDER_TYPES.map((type) => {
    const spec = ADAPTIVE_SPECS[type];
    const isSerialSubtraction = type === 'serial-subtraction';
    const levels = isSerialSubtraction ? SERIAL_SUBTRACTION_RUNGS : buildLadderValues(spec);
    const values = isSerialSubtraction ? levels.map((rung) => rung.steps) : levels;
    const progression = createProgression({
      levels,
      describeLevel: (level) => describeMathRung(type, levels[level]),
      mastery: MATH_LADDER_MASTERY_DEFAULTS,
    });
    return [type, { type, field: spec.field, min: spec.min, max: spec.max, levels, values, progression }];
  }),
);

export function isMathLadderType(type) {
  return Object.hasOwn(MATH_LADDERS, type);
}

export function mathLadderLevelConfig(type, level) {
  const ladder = MATH_LADDERS[type];
  if (!ladder) return {};
  const idx = ladder.progression.clampLevel(level);
  return cloneRungConfig(ladder, idx);
}

/**
 * Map a persisted task config back to its rung index: prefer an explicit
 * stamped `level`, else match the exact rung knobs, and finally fall back to
 * the nearest in-bounds rung so legacy default configs still attribute cleanly.
 * Out-of-bounds values return null.
 */
export function mathLadderLevelForConfig(type, config) {
  const ladder = MATH_LADDERS[type];
  if (!ladder || !config) return null;
  if (Number.isInteger(config.level) && config.level >= 0 && config.level <= ladder.progression.maxLevel) {
    return config.level;
  }
  const value = config[ladder.field];
  if (!Number.isFinite(value)) return null;
  if (type === 'serial-subtraction' && Number.isFinite(config.subtrahend)) {
    const exactPairIdx = ladder.levels.findIndex(
      (rung) => rung.steps === value && rung.subtrahend === config.subtrahend,
    );
    if (exactPairIdx >= 0) return exactPairIdx;
  }
  const idx = ladder.values.indexOf(value);
  if (idx >= 0) return idx;
  if (value < ladder.min || value > ladder.max) return null;
  let bestIdx = 0;
  let bestDist = Math.abs(ladder.values[0] - value);
  for (let i = 1; i < ladder.values.length; i++) {
    const dist = Math.abs(ladder.values[i] - value);
    // Strict `<` breaks equidistant ties conservatively toward the easier rung.
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Resolve the current rung for a numeric-knob math drill from per-rung stats.
 * Returns null for unsupported drill types.
 */
export function resolveMathLadderLevel(type, levelStats = {}, opts = {}, floorLevel = 0) {
  const ladder = MATH_LADDERS[type];
  if (!ladder) return null;
  const res = ladder.progression.resolveLevel(levelStats, opts, floorLevel);
  const value = ladder.values[res.level];
  return {
    ...res,
    type,
    field: ladder.field,
    value,
    config: cloneRungConfig(ladder, res.level),
    levels: res.levels.map(({ descriptor: _descriptor, ...rung }) => ({
      ...rung,
      value: ladder.values[rung.level],
      config: cloneRungConfig(ladder, rung.level),
    })),
  };
}
