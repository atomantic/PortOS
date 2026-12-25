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

function describeMathRung(type, value) {
  if (type === 'estimation') return `±${value}% tolerance`;
  return `${value} steps`;
}

const MATH_LADDERS = Object.fromEntries(
  MATH_LADDER_TYPES.map((type) => {
    const spec = ADAPTIVE_SPECS[type];
    const values = buildLadderValues(spec);
    const progression = createProgression({
      levels: values,
      describeLevel: (level) => describeMathRung(type, values[level]),
      mastery: MATH_LADDER_MASTERY_DEFAULTS,
    });
    return [type, { type, field: spec.field, min: spec.min, max: spec.max, values, progression }];
  }),
);

export function isMathLadderType(type) {
  return Object.hasOwn(MATH_LADDERS, type);
}

export function mathLadderLevelConfig(type, level) {
  const ladder = MATH_LADDERS[type];
  if (!ladder) return {};
  const idx = ladder.progression.clampLevel(level);
  return { [ladder.field]: ladder.values[idx] };
}

/**
 * Map a persisted task config back to its rung index: prefer an explicit
 * stamped `level`, else match the exact knob value, and finally fall back to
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
    config: { [ladder.field]: value },
    levels: res.levels.map(({ descriptor, ...rung }) => ({
      ...rung,
      value: descriptor,
      config: { [ladder.field]: descriptor },
    })),
  };
}
