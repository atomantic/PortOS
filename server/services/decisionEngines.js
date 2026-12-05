/**
 * The one scoring seam under the classifier rung: a closed-set question goes to
 * Jev, to Laya-MLX, or to one and then the other.
 *
 *     scoreClosedSet({ decisionKey, profile, premise, jev: { hypotheses, head }, laya: { question, choices }, minMargin, measureOnly })
 *       → { ok: true,  kind: 'decided',   index, margin, confidence, engine }
 *         { ok: true,  kind: 'abstained', margin, engine }
 *         { ok: false, kind: 'unavailable', code, measurable? }
 *
 * `index` is the position in the option list, which is the same position in
 * `jev.hypotheses` and `laya.choices`.
 *
 * LAYA-MLX ACTS ONLY ON `fast` DECISIONS. A run whose verdict can change an
 * outcome asks only the engines that may act on the decision's profile; a
 * `measureOnly` run, whose verdict is only compared with the chat model's, may
 * ask either. `decisionEngineOrder` holds the rule and this module only follows
 * the order it returns.
 *
 * AN ABSTENTION NEVER CASCADES. An engine that could not separate the options
 * has answered: asking the other one until something clears a floor would turn
 * two abstentions into a verdict neither engine stands behind. Only an engine
 * that could not run at all passes the question on.
 *
 * Both runtimes sit behind deferred imports so an install that never opts in
 * keeps the sidecar lifecycle and the worker out of its static import closure.
 */

import {
  DECISION_ENGINE_JEV, DECISION_ENGINE_LAYA, LAYA_DECISION_MIN_MARGIN, decisionEngineOrder, resolveDecisionEnginePin,
} from '../lib/decisionEngineSettings.js';
import { LAYA_MAX_PREMISE_CHARS } from '../lib/layaMlx.js';

const unavailable = (code) => ({ ok: false, kind: 'unavailable', code });
const abstained = (margin, engine) => ({ ok: true, kind: 'abstained', margin, engine });

/**
 * The failures that mean "this engine cannot take the question": not installed,
 * unsupported platform, failed to start, or the input does not fit. Every other
 * failure (a timeout, a malformed reply, an unusable trained head) is returned
 * as it is: retrying on a different model would hide a fault an operator has to see.
 */
const PASSES_TO_NEXT_ENGINE = new Set([
  'jev-not-installed', 'jev-start-failed', 'jev-unavailable', 'jev-premise-too-large',
  'laya-unsupported', 'laya-not-ready', 'laya-busy', 'laya-start-failed', 'laya-unavailable', 'laya-context-too-long',
]);

/** No engine that may act on this decision is in the order: the pinned engine is one that is only measured on it. */
const MEASURE_ONLY_CODE = 'laya-measure-only';

const WORDING_MISSING = { [DECISION_ENGINE_JEV]: 'jev-wording-missing', [DECISION_ENGINE_LAYA]: 'laya-wording-missing' };

const isOptionList = (value) => Array.isArray(value) && value.length >= 2 && value.every((entry) => typeof entry === 'string' && entry);
const hasJevWording = (jev) => isOptionList(jev?.hypotheses);
const hasLayaWording = (laya) => typeof laya?.question === 'string' && laya.question.trim() !== '' && isOptionList(laya?.choices);

/** The operator's engine pin. An unreadable settings file reads as `auto`: the ladder above already refuses it. */
async function readEnginePin() {
  const { readSettingsStrict } = await import('./settings.js');
  const state = await readSettingsStrict();
  return resolveDecisionEnginePin(state.corrupt ? null : state.settings?.decisionClassifiers);
}

async function askJev({ premise, jev, minMargin }) {
  const { decide } = await import('./jev.js');
  const scored = await decide({ premise, options: jev.hypotheses, head: jev.head ?? null, minMargin });
  if (!scored.ok) return unavailable(scored.code);
  if (scored.abstained) return abstained(scored.margin, DECISION_ENGINE_JEV);
  const index = jev.hypotheses.indexOf(scored.choice);
  // A winner outside the option list is a contract break (`normalizeJevScores` rejects it), not a verdict.
  if (index === -1) return unavailable('jev-response-invalid');
  return { ok: true, kind: 'decided', index, margin: scored.margin, confidence: scored.confidence, engine: DECISION_ENGINE_JEV };
}

async function askLaya({ premise, laya, minMargin }) {
  // Refused before the worker is asked, so a long premise passes to the next engine without a round trip.
  if (premise.length > LAYA_MAX_PREMISE_CHARS) return unavailable('laya-context-too-long');
  const { scoreLayaQuestions } = await import('./layaMlx.js');
  const scored = await scoreLayaQuestions({
    premise,
    questions: [{
      id: 'decision',
      instructions: laya.question,
      options: laya.choices,
      minMargin: Math.max(Number.isFinite(minMargin) ? minMargin : 0, LAYA_DECISION_MIN_MARGIN),
    }],
  });
  if (!scored.ok) return unavailable(scored.code);
  const answer = scored.answers.decision;
  if (!answer.ok) return unavailable(answer.code);
  if (answer.abstained) return abstained(answer.margin, DECISION_ENGINE_LAYA);
  // Scores come back in option order, so the winner's position is the option index.
  const index = answer.scores.findIndex((row) => row.option === answer.choice);
  if (index === -1) return unavailable('laya-response-invalid');
  return { ok: true, kind: 'decided', index, margin: answer.margin, confidence: answer.scores[index].probability, engine: DECISION_ENGINE_LAYA };
}

/**
 * Score one closed-set question on the first engine in the decision's order that can run.
 *
 * `profile` sets the order (`accurate`: Jev then Laya; `fast`: Laya then Jev) and
 * the operator's engine pin replaces it with a single engine. An engine with no
 * wording for this decision is skipped. `jev.head` applies only when Jev answers.
 * `minMargin` is the decision's floor; Laya never goes below its own floor.
 *
 * `measureOnly` says the verdict will only be compared with the chat model's.
 * Without it the verdict acts, and an engine that may not act on this profile is
 * not asked. An unavailable result then carries `measurable: true` when such an
 * engine was left out and a `measureOnly` run could still reach it.
 *
 * A caller MUST treat `abstained` and `ok: false` alike as "no answer".
 */
export async function scoreClosedSet({ decisionKey, profile, premise, jev = null, laya = null, minMargin, measureOnly = false } = {}) {
  if (typeof decisionKey !== 'string' || !decisionKey) return unavailable('jev-request-invalid');
  if (typeof premise !== 'string' || !premise.trim()) return unavailable('jev-request-invalid');
  const wording = { [DECISION_ENGINE_JEV]: hasJevWording(jev), [DECISION_ENGINE_LAYA]: hasLayaWording(laya) };
  // `index` has to mean the same option on both engines.
  if (wording[DECISION_ENGINE_JEV] && wording[DECISION_ENGINE_LAYA] && jev.hypotheses.length !== laya.choices.length) {
    return unavailable('jev-request-invalid');
  }
  const pin = await readEnginePin();
  const order = decisionEngineOrder(profile, pin, { measureOnly });
  if (!order) return unavailable('jev-request-invalid');
  // Engines a measuring run would ask that this acting run may not.
  const heldBack = measureOnly ? [] : decisionEngineOrder(profile, pin, { measureOnly: true }).filter((engine) => !order.includes(engine) && wording[engine]);
  const measurable = heldBack.length ? { measurable: true } : {};
  if (!order.length) return { ...unavailable(MEASURE_ONLY_CODE), ...measurable };
  const engines = order.filter((engine) => wording[engine]);
  if (!engines.length) return { ...unavailable(WORDING_MISSING[order[0]]), ...measurable };
  let firstRefusal = null;
  for (const engine of engines) {
    const result = engine === DECISION_ENGINE_JEV
      ? await askJev({ premise, jev, minMargin })
      : await askLaya({ premise, laya, minMargin });
    if (result.ok || !PASSES_TO_NEXT_ENGINE.has(result.code)) return result;
    // The preferred engine's reason is the one an operator can act on.
    firstRefusal ??= result;
  }
  return { ...firstRefusal, ...measurable };
}

const ENGINE_READY = {
  [DECISION_ENGINE_JEV]: async () => (await (await import('./jev.js')).getJevStatus()).ready === true,
  [DECISION_ENGINE_LAYA]: async () => {
    const status = await (await import('./layaMlx.js')).getLayaStatus();
    return status.supported === true && status.ready === true && status.available !== false;
  },
};

/**
 * Whether some engine that may ACT on this profile is installed and ready: an engine that is
 * only measured on it does not count. Reads status only: it never installs, loads a model or
 * scores. A status read that fails counts as not ready.
 */
export async function isClosedSetEngineReady(profile) {
  const order = decisionEngineOrder(profile, await readEnginePin());
  if (!order) return false;
  for (const engine of order) {
    if (await ENGINE_READY[engine]().catch(() => false)) return true;
  }
  return false;
}
