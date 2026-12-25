/**
 * POST adaptive difficulty + progressive-ladder resolution.
 *
 * Resolves effective drill settings and previews using progression histories
 * and aggregate performance derived from scored sessions.
 */
import { adaptDrillConfig, ADAPTIVE_SPECS, ADAPTIVE_DEFAULTS } from '../../lib/post/postAdaptive.js';
import { APPLIED_NUMERACY_DRILL_TYPE } from '../../lib/post/postAppliedNumeracy.js';
import { isMathLadderType } from '../../lib/post/postMathLadder.js';
import { resolveMultiplicationLevel, MASTERY_DEFAULTS } from '../../lib/post/postMultiplicationLadder.js';
import { POWERS_MASTERY_DEFAULTS, resolvePowersLevel } from '../../lib/post/postPowersLadder.js';
import { cognitiveLadder, cognitiveLevelConfig, resolveCognitiveProgression } from '../../lib/post/postProgression.js';
import { getPostConfig } from './postConfig.js';
import { MATH_MODULE } from './postDrillGenerators.js';
import {
  getAppliedNumeracyProgress,
  getMathLadderProgress,
  getMultiplicationProgress,
  getPowersProgress,
  getMultiplicationLevelStats,
  getPowersLevelStats,
  getCognitiveLevelStats,
} from './postProgress.js';
import { getPostStats } from './meatspacePostStats.js';
import { loadPostHistory } from './postSessionHistory.js';

const PREVIEW_MATH_TYPES = [...Object.keys(ADAPTIVE_SPECS), APPLIED_NUMERACY_DRILL_TYPE];

/**
 * Build the recent performance signal for one math drill type from a stats
 * snapshot, reading combined scored+training evidence (`evidenceByDrill*`) so
 * live adaptation and previews always agree.
 */
export function buildAdaptiveSignalFromStats(stats, type) {
  const key = `${MATH_MODULE}:${type}`;
  const accuracy = stats?.evidenceByDrillAccuracy?.[key];
  const samples = stats?.evidenceByDrillCount?.[key] || 0;
  const completion = stats?.evidenceByDrillCompletion?.[key];
  return {
    score: accuracy == null ? null : Math.round(accuracy * 100),
    samples,
    completion: completion == null ? null : completion,
  };
}

/**
 * Read the recent performance signal for one math drill type from scored
 * sessions and training evidence. Returns { score, samples, completion } where
 * `score` is the avg ACCURACY (0-100, answered-only) — not the blended session
 * score — so a fast-but-sloppy run and a slow-but-accurate run produce
 * different adaptive directions (issue #2094).
 */
export async function getAdaptiveSignal(type) {
  const stats = await getPostStats(ADAPTIVE_DEFAULTS.windowDays);
  return buildAdaptiveSignalFromStats(stats, type);
}

/**
 * Resolve the effective drill config for generation.
 *
 * - Progressive math & cognitive ladders ON (default): difficulty comes from
 *   stateless mastery-gated history (`multiplication`, `powers`,
 *   `applied-numeracy`, `doubling-chain`, `serial-subtraction`, `estimation`,
 *   and laddered cognitive drills). Returns a `progression` explainer.
 * - Adaptive toggle ON (when progressive is off for a math drill): math drill
 *   params are nudged from recent performance within clamped bounds. Returns
 *   an `adaptive` explainer.
 * - Otherwise (default when progressive is off): the caller's manual config
 *   passes through unchanged.
 *
 * @returns {{ config: object, adaptive: object|null, progression?: object|null }}
 */
export async function resolveDrillConfig(type, requestedConfig = {}) {
  const config = await getPostConfig();

  // Maintenance-review rep (issue #2096): a review rep targets a SPECIFIC lower
  // rung on purpose, so bypass the progression override entirely and run the
  // explicit level/factors the review scheduler chose. Without this the ladder
  // would silently re-resolve the level up to the user's current rung, defeating
  // the whole point of re-verifying a mastered-but-inactive skill.
  if (requestedConfig?.review) {
    return { config: requestedConfig, adaptive: null, progression: null };
  }

  // Progressive multiplication ladder (default ON) — independent of the generic
  // Adaptive toggle. Selects the factor structure by speed-gated mastery so a
  // fresh user starts at single-digit × single-digit instead of a fixed hard
  // difficulty. `maxDigits` is stripped so generation uses `factors`.
  if (type === 'multiplication') {
    const mulCfg = config?.mentalMath?.drillTypes?.multiplication || {};
    if (mulCfg.progressive !== false) {
      const { stats, floorLevel } = await getMultiplicationLevelStats(MASTERY_DEFAULTS.windowDays);
      const progression = resolveMultiplicationLevel(stats, {}, floorLevel);
      const { maxDigits: _drop, ...rest } = requestedConfig || {};
      const effective = {
        ...rest,
        count: rest.count ?? mulCfg.count ?? 10,
        level: progression.level,
        factors: progression.factors,
      };
      return { config: effective, adaptive: null, progression };
    }
  }

  if (type === 'powers') {
    const powersCfg = config?.mentalMath?.drillTypes?.powers || {};
    if (powersCfg.progressive !== false) {
      const { stats, floorLevel } = await getPowersLevelStats(POWERS_MASTERY_DEFAULTS.windowDays);
      const progression = resolvePowersLevel(stats, {}, floorLevel);
      const { bases: _bases, maxExponent: _maxExponent, ...rest } = requestedConfig || {};
      return {
        config: {
          ...rest,
          count: rest.count ?? powersCfg.count ?? 8,
          level: progression.level,
          technique: progression.technique,
        },
        adaptive: null,
        progression,
      };
    }
  }

  if (type === APPLIED_NUMERACY_DRILL_TYPE) {
    const numeracyCfg = config?.mentalMath?.drillTypes?.[APPLIED_NUMERACY_DRILL_TYPE] || {};
    if (numeracyCfg.progressive !== false) {
      const progression = await getAppliedNumeracyProgress();
      const { difficulty: _drop, ...rest } = requestedConfig || {};
      return {
        config: {
          ...rest,
          count: rest.count ?? numeracyCfg.count ?? 5,
          difficulty: progression.difficulty,
        },
        adaptive: null,
        progression,
      };
    }
    return { config: requestedConfig, adaptive: null };
  }

  if (isMathLadderType(type)) {
    const drillCfg = config?.mentalMath?.drillTypes?.[type] || {};
    if (drillCfg.progressive !== false) {
      const progression = await getMathLadderProgress(type);
      const { [progression.field]: _drop, ...rest } = requestedConfig || {};
      return {
        config: {
          ...rest,
          ...progression.config,
          level: progression.level,
        },
        adaptive: null,
        progression,
      };
    }
  }

  // Progressive cognitive ladders (default ON) — per-skill difficulty rungs
  // (n-back n/stimulusMs, digit-span span/direction, schulte grid, mental-
  // rotation transformation/options, Stroop interference mix). Selects the
  // rung by exact-level completion + accuracy, with speed gates where latency
  // is part of the skill; when off, the caller's manual knobs
  // (incl. stimulusMs/showMs) pass through unchanged. reaction-time has no
  // ladder and always passes through (issue #2095).
  if (cognitiveLadder(type)) {
    const cogCfg = config?.cognitive?.drillTypes?.[type] || {};
    if (cogCfg.progressive !== false) {
      const { stats, floorLevel } = await getCognitiveLevelStats(type);
      const progression = resolveCognitiveProgression(type, stats, floorLevel);
      const effective = {
        ...requestedConfig,
        ...cognitiveLevelConfig(type, progression.level),
        level: progression.level,
      };
      return { config: effective, adaptive: null, progression };
    }
    return { config: requestedConfig, adaptive: null };
  }

  if (!config?.adaptive?.enabled || !ADAPTIVE_SPECS[type]) {
    return { config: requestedConfig, adaptive: null };
  }
  const signal = await getAdaptiveSignal(type);
  const result = adaptDrillConfig(type, requestedConfig, signal);
  return { config: result.config, adaptive: result };
}

/**
 * Build a transparent per-type preview of the effective difficulty for every
 * math drill, mirroring `resolveDrillConfig`'s exact branch order so the config
 * UI always matches what live generation will run.
 */
export async function getAdaptivePreview(history) {
  const [config, postHistory] = await Promise.all([
    getPostConfig(),
    history ?? loadPostHistory(),
  ]);
  const enabled = !!config?.adaptive?.enabled;
  const stats = await getPostStats(ADAPTIVE_DEFAULTS.windowDays, postHistory);
  const savedDrills = config?.mentalMath?.drillTypes || {};

  const drills = {};
  for (const type of PREVIEW_MATH_TYPES) {
    const drillCfg = savedDrills[type] || {};
    const progressive = drillCfg.progressive !== false;
    if (type === 'multiplication' && progressive) {
      drills[type] = { ladder: true, ...(await getMultiplicationProgress(postHistory)) };
      continue;
    }
    if (type === 'powers' && progressive) {
      drills[type] = { ladder: true, ...(await getPowersProgress(postHistory)) };
      continue;
    }
    if (type === APPLIED_NUMERACY_DRILL_TYPE) {
      if (progressive) {
        drills[type] = { ladder: true, ...(await getAppliedNumeracyProgress(postHistory)) };
      } else {
        drills[type] = adaptDrillConfig(type, drillCfg, buildAdaptiveSignalFromStats(stats, type));
      }
      continue;
    }
    if (isMathLadderType(type) && progressive) {
      drills[type] = { ladder: true, ...(await getMathLadderProgress(type, postHistory)) };
      continue;
    }
    const signal = buildAdaptiveSignalFromStats(stats, type);
    // Base off the user's saved config so the preview matches what a session
    // would actually use; adaptDrillConfig falls back to the spec base per field.
    drills[type] = adaptDrillConfig(type, drillCfg, signal);
  }

  return { enabled, windowDays: ADAPTIVE_DEFAULTS.windowDays, thresholds: { highScore: ADAPTIVE_DEFAULTS.highScore, lowScore: ADAPTIVE_DEFAULTS.lowScore, minSamples: ADAPTIVE_DEFAULTS.minSamples, minCompletion: ADAPTIVE_DEFAULTS.minCompletion }, drills };
}
