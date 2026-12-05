/**
 * Decision-classifier engine ids, each profile's engine order, the Laya margin floor and the `decisionClassifiers` engine-pin settings schema.
 *
 * Pure: no I/O, no settings read, no scorer. `services/decisionEngines.js` owns the scoring.
 *
 * LAYA-MLX ANSWERS FOR THE CHAT MODEL ONLY ON `fast` DECISIONS. On an `accurate`
 * decision it is measured and never acts, pinned or not. On the pinned
 * checkpoint it decided synthetic premises of the fixed decisions wrong at
 * margins up to 1.00, which no floor can catch. `decisionEngineOrder` is the one
 * place that rule lives.
 */

import { DECISION_CLASSIFIER_ENGINES, DECISION_CLASSIFIER_ENGINE_IDS } from './decisionClassifiers.js';
import { z } from './schema/index.js';

/** The engines are the ones `decisionClassifiers.js` registers. The names exist so a call site reads as the engine it means. */
export const DECISION_ENGINE_IDS = DECISION_CLASSIFIER_ENGINE_IDS;
export const DECISION_ENGINE_JEV = 'jev';
export const DECISION_ENGINE_LAYA = 'laya-mlx';

/** `auto` follows each decision's profile; an engine id makes that engine the only one tried. */
export const DECISION_ENGINE_AUTO = 'auto';
export const DECISION_ENGINE_PINS = Object.freeze([DECISION_ENGINE_AUTO, ...DECISION_ENGINE_IDS]);

/**
 * A decision's profile is the engine role it asks first: `accurate` (Jev) for long
 * or consequential text, `fast` (Laya-MLX) for short, high-volume text.
 */
export const DECISION_PROFILES = Object.freeze(DECISION_CLASSIFIER_ENGINES.map((engine) => engine.role));

/**
 * Laya's probabilities are a softmax over the options from a checkpoint that ships
 * uncalibrated and over-confident, so a margin that separates options on Jev
 * accepts far more here. No decision floor on Laya goes below this.
 */
export const LAYA_DECISION_MIN_MARGIN = 0.5;

/** The stored `decisionClassifiers` settings slice. */
export const decisionClassifierSettingsSchema = z.object({
  engine: z.enum(DECISION_ENGINE_PINS).optional(),
}).strict();

/** Body of `PUT /api/local-llm/decision-classifiers/engine`. */
export const decisionEnginePinRequestSchema = z.object({
  engine: z.enum(DECISION_ENGINE_PINS),
}).strict();

/** The engine pin in a stored slice. Absent or unrecognized reads as `auto`, never as a pin. */
export function resolveDecisionEnginePin(slice) {
  return DECISION_ENGINE_IDS.includes(slice?.engine) ? slice.engine : DECISION_ENGINE_AUTO;
}

/** Whether a verdict from this engine may stand in for the chat model's on a decision of this profile. */
const mayAct = (engine, profile) => engine !== DECISION_ENGINE_LAYA || profile === 'fast';

/**
 * The engines to try, in order, or null for an unknown profile. A pinned engine is the only engine tried.
 *
 * `measureOnly` is a run whose verdict is only compared with the chat model's and
 * changes no outcome: every engine may take part. Otherwise the verdict acts, and
 * an engine that may not act on this profile is left out. The order can then be
 * empty: a Laya pin on an `accurate` decision.
 */
export function decisionEngineOrder(profile, pin = DECISION_ENGINE_AUTO, { measureOnly = false } = {}) {
  if (!DECISION_PROFILES.includes(profile)) return null;
  const first = DECISION_CLASSIFIER_ENGINES.find((engine) => engine.role === profile).id;
  const order = DECISION_ENGINE_IDS.includes(pin) ? [pin] : [first, ...DECISION_ENGINE_IDS.filter((id) => id !== first)];
  return measureOnly ? order : order.filter((engine) => mayAct(engine, profile));
}
