/**
 * Decision-classifier engine ids, each profile's engine order, the Laya margin floor and the `decisionClassifiers` engine-pin settings schema.
 *
 * Pure: no I/O, no settings read, no scorer. `services/decisionEngines.js` owns the scoring.
 */

import { z } from './schema/index.js';

export const DECISION_ENGINE_JEV = 'jev';
export const DECISION_ENGINE_LAYA = 'laya-mlx';
export const DECISION_ENGINE_IDS = Object.freeze([DECISION_ENGINE_JEV, DECISION_ENGINE_LAYA]);

/** `auto` follows each decision's profile; an engine id makes that engine the only one tried. */
export const DECISION_ENGINE_AUTO = 'auto';
export const DECISION_ENGINE_PINS = Object.freeze([DECISION_ENGINE_AUTO, ...DECISION_ENGINE_IDS]);

/** `accurate` asks Jev first: long or consequential text. `fast` asks Laya first: short, high-volume text. */
export const DECISION_PROFILES = Object.freeze(['accurate', 'fast']);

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

/** The engines to try, in order, or null for an unknown profile. A pinned engine is the only engine tried. */
export function decisionEngineOrder(profile, pin = DECISION_ENGINE_AUTO) {
  if (!DECISION_PROFILES.includes(profile)) return null;
  if (DECISION_ENGINE_IDS.includes(pin)) return [pin];
  return profile === 'fast'
    ? [DECISION_ENGINE_LAYA, DECISION_ENGINE_JEV]
    : [DECISION_ENGINE_JEV, DECISION_ENGINE_LAYA];
}
