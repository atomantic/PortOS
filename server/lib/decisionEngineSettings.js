/**
 * Decision-classifier engine ids, each profile's engine order, the availability rule, the Laya margin floor, own-text decision modes and the `decisionClassifiers` settings schema.
 *
 * Pure: no I/O, no settings read, no scorer. `services/decisionEngines.js` owns the scoring and the status reads.
 *
 * LAYA-MLX ANSWERS FOR THE CHAT MODEL ONLY ON `fast` DECISIONS. On an `accurate`
 * decision it is measured and never acts, pinned or not. On the pinned
 * checkpoint it decided synthetic premises of the fixed decisions wrong at
 * margins up to 1.00, which no floor can catch. `decisionEngineOrder` is the one
 * place that rule lives.
 */

import { DECISION_CLASSIFIER_ENGINES, DECISION_CLASSIFIER_ENGINE_IDS } from './decisionClassifiers.js';
import { z } from './schema/index.js';

/** The names exist so a call site reads as the engine it means. */
export const DECISION_ENGINE_JEV = 'jev';
export const DECISION_ENGINE_LAYA = 'laya-mlx';
export const DECISION_ENGINE_EMBEDDING_HEAD = 'embedding-head';

/**
 * Every engine `decisionClassifiers.js` registers: each has an availability state and agreement counters.
 */
export const DECISION_ENGINE_ALL_IDS = DECISION_CLASSIFIER_ENGINE_IDS;

/**
 * The zero-shot engines: each answers one profile first, a pin can name it, and the
 * wording evaluation scores it. The embedding head is none of these: it answers only
 * a decision it was trained on, so a pin to it would silence every other decision.
 */
export const DECISION_ENGINE_IDS = Object.freeze(DECISION_ENGINE_ALL_IDS.filter((id) => id !== DECISION_ENGINE_EMBEDDING_HEAD));

/** `auto` follows each decision's profile; an engine id makes that engine the only one tried. */
export const DECISION_ENGINE_AUTO = 'auto';
export const DECISION_ENGINE_PINS = Object.freeze([DECISION_ENGINE_AUTO, ...DECISION_ENGINE_IDS]);

/**
 * A decision's profile is the engine role it asks first: `accurate` (Jev) for long
 * or consequential text, `fast` (Laya-MLX) for short, high-volume text.
 */
export const DECISION_PROFILES = Object.freeze(DECISION_CLASSIFIER_ENGINES.filter((engine) => DECISION_ENGINE_IDS.includes(engine.id)).map((engine) => engine.role));

/**
 * Laya's probabilities are a softmax over the options from a checkpoint that ships
 * uncalibrated and over-confident, so a margin that separates options on Jev
 * accepts far more here. No decision floor on Laya goes below this.
 */
export const LAYA_DECISION_MIN_MARGIN = 0.5;

/**
 * How a decision with no ingress channel (`source: null`) is used beside the chat
 * call or the rule that already answers it. Such a decision has no per-source
 * `jevMode`; this is its counterpart.
 *   disabled — no engine is asked.
 *   shadow   — the existing answer stands; the classifier is compared and counted.
 *   prefer   — a classifier verdict may change the outcome, in the way its caller
 *              documents; an abstention or an engine that cannot run changes nothing.
 */
export const OWN_TEXT_DECISION_MODES = Object.freeze(['disabled', 'shadow', 'prefer']);
export const OWN_TEXT_DECISION_DEFAULT_MODE = 'shadow';

/** The decisions whose mode the operator sets. */
export const OWN_TEXT_MODE_DECISION_IDS = Object.freeze(['brain-destination', 'importer-content-type', 'memory-worth-extracting', 'agent-failure-class', 'post-item-validity']);

/** The stored modes, and the `decisionModes` field of `PUT /api/local-llm/jev/policy`. */
export const ownTextDecisionModesSchema = z.object(Object.fromEntries(
  OWN_TEXT_MODE_DECISION_IDS.map((id) => [id, z.enum(OWN_TEXT_DECISION_MODES).optional()]),
)).strict();

/** The stored `decisionClassifiers` settings slice. */
export const decisionClassifierSettingsSchema = z.object({
  engine: z.enum(DECISION_ENGINE_PINS).optional(),
  modes: ownTextDecisionModesSchema.optional(),
  collectExamples: z.boolean().optional(),
}).strict();

/**
 * Whether comparisons and corrections are kept as labelled examples (`services/decisionExamples.js`). On unless the
 * operator turned it off; the feature toggle is checked beside it, not here.
 */
export const resolveCollectExamples = (slice) => slice?.collectExamples !== false;

/** A decision's stored mode. Absent or unrecognized reads as shadow, never as permission to answer. */
export function resolveOwnTextDecisionMode(slice, decisionId) {
  const stored = OWN_TEXT_MODE_DECISION_IDS.includes(decisionId) ? slice?.modes?.[decisionId] : undefined;
  return OWN_TEXT_DECISION_MODES.includes(stored) ? stored : OWN_TEXT_DECISION_DEFAULT_MODE;
}

/** Body of `PUT /api/local-llm/decision-classifiers/engine`. */
export const decisionEnginePinRequestSchema = z.object({
  engine: z.enum(DECISION_ENGINE_PINS),
}).strict();

/** The engine pin in a stored slice. Absent or unrecognized reads as `auto`, never as a pin. */
export function resolveDecisionEnginePin(slice) {
  return DECISION_ENGINE_IDS.includes(slice?.engine) ? slice.engine : DECISION_ENGINE_AUTO;
}

/**
 * Whether a verdict from this engine may stand in for the chat model's on a decision of this profile. An adopted
 * embedding head acts as Jev does: it passed its decision's held-out gate, including the guarded-option veto.
 */
const mayAct = (engine, profile) => engine !== DECISION_ENGINE_LAYA || profile === 'fast';

/**
 * The engines to try, in order, or null for an unknown profile. A pinned engine is the only engine tried.
 *
 * Under `auto` the embedding head comes first on either profile: it is the cheapest
 * engine, and it is asked only for a decision with an adopted head, so for every
 * other decision the order is the profile's own.
 *
 * `measureOnly` is a run whose verdict is only compared with the chat model's and
 * changes no outcome: every engine may take part. Otherwise the verdict acts, and
 * an engine that may not act on this profile is left out. The order can then be
 * empty: a Laya pin on an `accurate` decision.
 */
export function decisionEngineOrder(profile, pin = DECISION_ENGINE_AUTO, { measureOnly = false } = {}) {
  if (!DECISION_PROFILES.includes(profile)) return null;
  const first = DECISION_CLASSIFIER_ENGINES.find((engine) => engine.role === profile).id;
  const order = DECISION_ENGINE_IDS.includes(pin)
    ? [pin]
    : [DECISION_ENGINE_EMBEDDING_HEAD, first, ...DECISION_ENGINE_IDS.filter((id) => id !== first)];
  return measureOnly ? order : order.filter((engine) => mayAct(engine, profile));
}

/**
 * Why a classifier cannot answer, one code per missing condition: the feature is off, no engine that may answer
 * is installed, or one is installed and is not ready (it needs repair or is still installing).
 */
export const CLASSIFIERS_DISABLED = 'classifiers-disabled';
export const CLASSIFIERS_NOT_INSTALLED = 'classifiers-not-installed';
export const CLASSIFIERS_NOT_READY = 'classifiers-not-ready';

const isReady = (state) => state === 'ready';
const isPending = (state) => state === 'needs-repair' || state === 'installing';

/**
 * Whether a decision of this profile gets an answer. `engine` is the one that would answer, or, when
 * `measureOnly`, the one that is only compared with the chat model. `code` names the missing condition.
 */
function profileAvailability(profile, { enabled, pin, engines }) {
  if (!enabled) return { available: false, measureOnly: false, engine: null, code: CLASSIFIERS_DISABLED };
  const acting = decisionEngineOrder(profile, pin);
  const answering = acting.find((engine) => isReady(engines[engine])) ?? null;
  if (answering) return { available: true, measureOnly: false, engine: answering, code: null };
  const measuring = decisionEngineOrder(profile, pin, { measureOnly: true }).find((engine) => isReady(engines[engine])) ?? null;
  return {
    available: false,
    measureOnly: measuring !== null,
    engine: measuring,
    code: acting.some((engine) => isPending(engines[engine])) ? CLASSIFIERS_NOT_READY : CLASSIFIERS_NOT_INSTALLED,
  };
}

/**
 * What the shipped integrations, all `accurate`, get from the engines while the feature is on. It ignores
 * `enabled`, so a page that already holds the feature toggle can pair the two without a second read.
 * `engines` are the ones the state names: the ready ones, the measuring one, or the one being installed or repaired.
 */
function engineSummary({ pin, engines }) {
  const considered = decisionEngineOrder('accurate', pin, { measureOnly: true });
  const inState = (state) => considered.filter((engine) => engines[engine] === state);
  const ready = inState('ready');
  if (decisionEngineOrder('accurate', pin).some((engine) => isReady(engines[engine]))) return { state: 'ready', engines: ready };
  if (ready.length) return { state: 'measure-only', engines: ready };
  for (const state of ['installing', 'needs-repair']) {
    const found = inState(state);
    if (found.length) return { state, engines: found.slice(0, 1) };
  }
  return { state: 'not-installed', engines: [] };
}

/**
 * The one availability rule: a classifier answers only when the feature is on, an engine that may answer is
 * installed, and that engine is ready.
 *
 * `engines` maps each engine id to its `decisionEngineState`. `active` says the classifier rung has something to
 * ask at all, an answer or a shadow measurement: with only Laya-MLX ready an `accurate` decision is `measureOnly`,
 * so it is still compared with the chat model and never answered. The engine pin narrows every answer to the
 * pinned engine, exactly as it narrows `decisionEngineOrder`.
 * @returns {{ enabled: boolean, pin: string, engines: Record<string, string>, active: boolean,
 *   profiles: Record<string, { available: boolean, measureOnly: boolean, engine: string|null, code: string|null }>,
 *   summary: { state: 'ready'|'measure-only'|'installing'|'needs-repair'|'not-installed', engines: string[] } }}
 */
export function decisionClassifierAvailability({ enabled, pin = DECISION_ENGINE_AUTO, engines }) {
  const input = { enabled: enabled === true, pin: DECISION_ENGINE_PINS.includes(pin) ? pin : DECISION_ENGINE_AUTO, engines };
  const profiles = Object.fromEntries(DECISION_PROFILES.map((profile) => [profile, profileAvailability(profile, input)]));
  return {
    ...input,
    active: Object.values(profiles).some((profile) => profile.available || profile.measureOnly),
    profiles,
    summary: engineSummary(input),
  };
}
