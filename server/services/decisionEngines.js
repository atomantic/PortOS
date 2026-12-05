/**
 * The one scoring seam under the classifier rung: a closed-set question goes to
 * an adopted embedding head, to Jev, to Laya-MLX, or to one and then the next.
 *
 *     scoreClosedSet({ decisionKey, profile, premise, jev: { hypotheses, head }, laya: { question, choices }, embedding: { head }, minMargin, measureOnly })
 *       → { ok: true,  kind: 'decided',   index, margin, confidence, engine }
 *         { ok: true,  kind: 'abstained', margin, engine, leading? }
 *         { ok: false, kind: 'unavailable', code, measurable? }
 *
 * `index` is the position in the option list, which is the same position in
 * `jev.hypotheses` and `laya.choices`, and the same row of an embedding head.
 *
 * `leading` is the index of the option that led an abstention, and ONLY a
 * `measureOnly` run carries it: the agreement counters compare it with the chat
 * model's answer so the low margin bins fill (`lib/decisionAgreement.js`). An
 * acting run never sees a leader under its floor, so nothing can act on one.
 *
 * THE EMBEDDING HEAD IS ASKED ONLY WITH A HEAD. `embedding.head` is the adopted,
 * current head for this decision (`services/embeddingHeads.js`); with none the
 * engine is skipped and nothing is embedded. It makes one embedding call to a
 * provider on this machine and no model forward pass.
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
 * ONLY A READY ENGINE IS ASKED. `getDecisionClassifierAvailability` is the one
 * readiness read: the feature, the engine pin and each engine's state, from the
 * engines' own status reads. A state is kept for at most a minute and dropped
 * on that engine's status event and when a ready engine fails a scoring call,
 * so an install with no working engine starts no sidecar and no worker, and a
 * repair is seen on the next call. A status read never loads a model.
 *
 * Every runtime sits behind a deferred import so an install with no engine keeps
 * the sidecar lifecycle, the worker and the embedding head out of its static
 * import closure.
 */

import {
  DECISION_CLASSIFIERS_FEATURE_ID, decisionEngineState, reduceEmbeddingHeadStatus, reduceJevStatus, reduceLayaStatus,
} from '../lib/decisionClassifiers.js';
import {
  DECISION_ENGINE_ALL_IDS, DECISION_ENGINE_EMBEDDING_HEAD, DECISION_ENGINE_JEV, DECISION_ENGINE_LAYA, LAYA_DECISION_MIN_MARGIN,
  decisionClassifierAvailability, decisionEngineOrder, resolveDecisionEnginePin,
} from '../lib/decisionEngineSettings.js';
import { JEV_DEFAULT_MIN_MARGIN } from '../lib/jev.js';
import { LAYA_MAX_PREMISE_CHARS } from '../lib/layaMlx.js';
import { jevEvents } from './jevEvents.js';
import { layaMlxEvents } from './layaMlxEvents.js';

const unavailable = (code) => ({ ok: false, kind: 'unavailable', code });
// A tie has no leader. `leading` is passed only by a measuring run.
const abstained = (margin, engine, leading = -1) => ({ ok: true, kind: 'abstained', margin, engine, ...(leading >= 0 && margin > 0 ? { leading } : {}) });

/**
 * The failures that mean "this engine cannot take the question": not installed,
 * unsupported platform, failed to start, or the input does not fit. Every other
 * failure (a timeout, a malformed reply, an unusable trained head) is returned
 * as it is: retrying on a different model would hide a fault an operator has to see.
 */
const PASSES_TO_NEXT_ENGINE = new Set([
  'jev-not-installed', 'jev-start-failed', 'jev-unavailable', 'jev-premise-too-large',
  'laya-unsupported', 'laya-not-ready', 'laya-busy', 'laya-start-failed', 'laya-unavailable', 'laya-context-too-long',
  'embedding-head-not-ready', 'embedding-head-unavailable', 'embedding-head-premise-too-large', 'embedding-head-model-changed',
  'embedding-head-no-provider', 'embedding-head-no-model', 'embedding-head-provider-not-local',
]);

/** No engine that may act on this decision is in the order: the pinned engine is one that is only measured on it. */
const MEASURE_ONLY_CODE = 'laya-measure-only';

/** The input does not fit the engine. The engine itself is fine, so its state is kept. */
const INPUT_DOES_NOT_FIT = new Set(['jev-premise-too-large', 'laya-context-too-long', 'embedding-head-premise-too-large']);

/**
 * What an engine that is not ready reports without being asked: the code its own
 * runtime gives for that state, so a caller reads one vocabulary. Every code here
 * passes the question to the next engine.
 */
const NOT_READY_CODES = {
  [DECISION_ENGINE_JEV]: { 'not-installed': 'jev-not-installed', 'needs-repair': 'jev-start-failed', installing: 'jev-not-installed', unsupported: 'jev-unavailable' },
  [DECISION_ENGINE_LAYA]: { 'not-installed': 'laya-not-ready', 'needs-repair': 'laya-not-ready', installing: 'laya-busy', unsupported: 'laya-unsupported' },
  [DECISION_ENGINE_EMBEDDING_HEAD]: {
    'not-installed': 'embedding-head-not-ready', 'needs-repair': 'embedding-head-not-ready', installing: 'embedding-head-not-ready',
    unsupported: 'embedding-head-provider-not-local',
  },
};

const WORDING_MISSING = { [DECISION_ENGINE_JEV]: 'jev-wording-missing', [DECISION_ENGINE_LAYA]: 'laya-wording-missing' };

const isOptionList = (value) => Array.isArray(value) && value.length >= 2 && value.every((entry) => typeof entry === 'string' && entry);
const hasJevWording = (jev) => isOptionList(jev?.hypotheses);
const hasLayaWording = (laya) => typeof laya?.question === 'string' && laya.question.trim() !== '' && isOptionList(laya?.choices);
const hasEmbeddingHead = (embedding) => isOptionList(embedding?.head?.options);

/** The operator's engine pin. An unreadable settings file reads as `auto`: the ladder above already refuses it. */
async function readEnginePin() {
  const { readSettingsStrict } = await import('./settings.js');
  const state = await readSettingsStrict();
  return resolveDecisionEnginePin(state.corrupt ? null : state.settings?.decisionClassifiers);
}

// One engine's status read failing must not hide the other engine.
const STATUS_UNREADABLE = Object.freeze({
  supported: null, ready: false, setupState: 'unknown',
  issue: Object.freeze({ code: 'status-unavailable', message: 'Status could not be read.', action: null }),
});

// `reuseProbe`: a Jev runtime that failed its package probe within the last minute is not probed again.
const STATUS_READS = {
  [DECISION_ENGINE_JEV]: async () => reduceJevStatus(await (await import('./jev.js')).getJevStatus({ reuseProbe: true })),
  [DECISION_ENGINE_LAYA]: async () => reduceLayaStatus(await (await import('./layaMlx.js')).getLayaStatus()),
  [DECISION_ENGINE_EMBEDDING_HEAD]: async () => reduceEmbeddingHeadStatus(await (await import('./embeddingHeads.js')).getEmbeddingHeadStatus()),
};

const ENGINE_STATE_TTL_MS = 60_000;
const newEngineEntry = () => ({ generation: 0, state: null, checkedAt: 0, reading: null });
const engineEntries = new Map(DECISION_ENGINE_ALL_IDS.map((engine) => [engine, newEngineEntry()]));

/** Drop one engine's remembered state. A read already under way then reports its result without storing it. */
function forgetEngineState(engine) {
  const entry = engineEntries.get(engine);
  entry.generation += 1;
  entry.state = null;
  entry.reading = null;
}

// Each engine announces here when an install or repair ends and when its runtime loads or unloads.
jevEvents.on('status', () => forgetEngineState(DECISION_ENGINE_JEV));
layaMlxEvents.on('updated', () => forgetEngineState(DECISION_ENGINE_LAYA));
// A head adopted, discarded or trained.
jevEvents.on('heads', () => forgetEngineState(DECISION_ENGINE_EMBEDDING_HEAD));

/** Test seam: forget every engine's state, as a status event from each would. */
export const resetDecisionEngineStates = () => DECISION_ENGINE_ALL_IDS.forEach(forgetEngineState);

/**
 * One engine's reduced status (`{ supported, ready, setupState, issue }`), read now, and remembered as its
 * availability state. Reads status only: it never installs, loads a model or scores. A read that fails
 * is reported as unreadable instead of thrown.
 */
export async function readDecisionEngineStatus(engine) {
  const entry = engineEntries.get(engine);
  const { generation } = entry;
  const status = await STATUS_READS[engine]().catch((error) => {
    console.error(`❌ Decision classifier ${engine} status read failed: ${error?.message || error}`);
    return STATUS_UNREADABLE;
  });
  if (entry.generation === generation) Object.assign(entry, { state: decisionEngineState(status), checkedAt: Date.now() });
  return status;
}

/** One engine's availability state, from memory when it is under a minute old. Concurrent callers share one read. */
function engineState(engine) {
  const entry = engineEntries.get(engine);
  if (entry.state && Date.now() - entry.checkedAt < ENGINE_STATE_TTL_MS) return Promise.resolve(entry.state);
  if (!entry.reading) {
    const reading = readDecisionEngineStatus(engine).then(decisionEngineState).finally(() => {
      if (entry.reading === reading) entry.reading = null;
    });
    entry.reading = reading;
  }
  return entry.reading;
}

/**
 * Whether a classifier can answer, and which condition is missing when it cannot: the feature is on, an engine
 * that may answer is installed, and that engine is ready (`decisionClassifierAvailability` holds the rule).
 *
 * The feature flag alone is never readiness. A burst of calls costs at most one status read per engine per minute.
 */
export async function getDecisionClassifierAvailability() {
  const { isInstanceFeatureEnabled } = await import('./instanceFeatures.js');
  const [enabled, pin, states] = await Promise.all([
    isInstanceFeatureEnabled(DECISION_CLASSIFIERS_FEATURE_ID).catch(() => false),
    readEnginePin(),
    Promise.all(DECISION_ENGINE_ALL_IDS.map(engineState)),
  ]);
  return decisionClassifierAvailability({ enabled, pin, engines: Object.fromEntries(DECISION_ENGINE_ALL_IDS.map((engine, index) => [engine, states[index]])) });
}

async function askJev({ premise, jev, minMargin, measureOnly }) {
  const { decide } = await import('./jev.js');
  const floor = Number.isFinite(minMargin) ? minMargin : JEV_DEFAULT_MIN_MARGIN;
  // Jev names no leader when it abstains, so a measuring run asks with no floor and holds the floor here.
  const scored = await decide({ premise, options: jev.hypotheses, head: jev.head ?? null, minMargin: measureOnly ? 0 : floor });
  if (!scored.ok) return unavailable(scored.code);
  if (scored.abstained) return abstained(scored.margin, DECISION_ENGINE_JEV);
  const index = jev.hypotheses.indexOf(scored.choice);
  // A winner outside the option list is a contract break (`normalizeJevScores` rejects it), not a verdict.
  if (index === -1) return unavailable('jev-response-invalid');
  if (scored.margin < floor) return abstained(scored.margin, DECISION_ENGINE_JEV, index);
  return { ok: true, kind: 'decided', index, margin: scored.margin, confidence: scored.confidence, engine: DECISION_ENGINE_JEV };
}

async function askLaya({ premise, laya, minMargin, measureOnly }) {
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
  // Scores come back in option order, so the leader's position is the option index.
  if (answer.abstained) return abstained(answer.margin, DECISION_ENGINE_LAYA, measureOnly ? leaderIndex(answer.scores) : -1);
  const index = answer.scores.findIndex((row) => row.option === answer.choice);
  if (index === -1) return unavailable('laya-response-invalid');
  return { ok: true, kind: 'decided', index, margin: answer.margin, confidence: answer.scores[index].probability, engine: DECISION_ENGINE_LAYA };
}

const leaderIndex = (scores) => scores.reduce((best, row, index) => (row.probability > scores[best].probability ? index : best), 0);

/**
 * One embedding call to the local provider, then the head's own arithmetic. The provider is resolved again here, so a
 * provider moved off this machine since the head was read is refused before anything is sent, and a head that no longer
 * matches the configured model is not applied.
 */
async function askEmbeddingHead({ premise, embedding, minMargin, measureOnly }) {
  const [{ EMBEDDING_HEAD_MAX_PREMISE_CHARS, embeddingHeadStaleReason, scoreEmbeddingHead }, { embedDecisionText, resolveDecisionEmbeddings }] = await Promise.all([
    import('../lib/embeddingHead.js'), import('./decisionEmbeddings.js'),
  ]);
  if (premise.length > EMBEDDING_HEAD_MAX_PREMISE_CHARS) return unavailable('embedding-head-premise-too-large');
  const resolved = await resolveDecisionEmbeddings();
  if (!resolved.ok) return unavailable(resolved.code);
  const { head } = embedding;
  if (embeddingHeadStaleReason(head, resolved)) return unavailable('embedding-head-model-changed');
  const embedded = await embedDecisionText(premise, resolved);
  if (!embedded.ok) return unavailable(embedded.code);
  if (embedded.vector.length !== head.embedding.dimensions) return unavailable('embedding-head-model-changed');
  const probabilities = scoreEmbeddingHead(head, embedded.vector);
  const [top, runnerUp] = [...probabilities].sort((a, b) => b - a);
  const index = probabilities.indexOf(top);
  const margin = top - runnerUp;
  const floor = Number.isFinite(minMargin) ? minMargin : JEV_DEFAULT_MIN_MARGIN;
  if (margin < floor) return abstained(margin, DECISION_ENGINE_EMBEDDING_HEAD, measureOnly ? index : -1);
  return { ok: true, kind: 'decided', index, margin, confidence: probabilities[index], engine: DECISION_ENGINE_EMBEDDING_HEAD };
}

const ASK = { [DECISION_ENGINE_JEV]: askJev, [DECISION_ENGINE_LAYA]: askLaya, [DECISION_ENGINE_EMBEDDING_HEAD]: askEmbeddingHead };

/**
 * Score one closed-set question on the first engine in the decision's order that can run.
 *
 * `profile` sets the order (`accurate`: Jev then Laya; `fast`: Laya then Jev), an
 * adopted embedding head goes before both under `auto`, and the operator's engine
 * pin replaces the order with a single zero-shot engine. An engine with no wording
 * for this decision (for the embedding head: no `embedding.head`) is skipped, and
 * one that is not ready is not asked: it reports its not-ready code and the
 * question passes on. `jev.head` applies only when Jev answers. `minMargin` is the
 * decision's floor; Laya never goes below its own floor.
 *
 * `measureOnly` says the verdict will only be compared with the chat model's, and
 * an abstention then names its `leading` option for that comparison.
 * Without it the verdict acts, and an engine that may not act on this profile is
 * not asked. An unavailable result then carries `measurable: true` when such an
 * engine was left out, is ready, and a `measureOnly` run could reach it.
 *
 * A ready engine that fails the call is returned as unavailable, for the caller
 * to count, and its state is forgotten so the next read checks it again.
 *
 * Ungated on the feature: the callers own that check. A caller MUST treat
 * `abstained` and `ok: false` alike as "no answer".
 */
export async function scoreClosedSet({ decisionKey, profile, premise, jev = null, laya = null, embedding = null, minMargin, measureOnly = false } = {}) {
  if (typeof decisionKey !== 'string' || !decisionKey) return unavailable('jev-request-invalid');
  if (typeof premise !== 'string' || !premise.trim()) return unavailable('jev-request-invalid');
  const wording = {
    [DECISION_ENGINE_JEV]: hasJevWording(jev), [DECISION_ENGINE_LAYA]: hasLayaWording(laya), [DECISION_ENGINE_EMBEDDING_HEAD]: hasEmbeddingHead(embedding),
  };
  // `index` has to mean the same option on every engine.
  const optionCounts = new Set([
    wording[DECISION_ENGINE_JEV] && jev.hypotheses.length, wording[DECISION_ENGINE_LAYA] && laya.choices.length,
    wording[DECISION_ENGINE_EMBEDDING_HEAD] && embedding.head.options.length,
  ].filter(Boolean));
  if (optionCounts.size > 1) return unavailable('jev-request-invalid');
  const pin = await readEnginePin();
  const order = decisionEngineOrder(profile, pin, { measureOnly });
  if (!order) return unavailable('jev-request-invalid');
  // Engines a measuring run would ask that this acting run may not.
  const heldBack = [];
  if (!measureOnly) {
    for (const engine of decisionEngineOrder(profile, pin, { measureOnly: true })) {
      if (!order.includes(engine) && wording[engine] && await engineState(engine) === 'ready') heldBack.push(engine);
    }
  }
  const measurable = heldBack.length ? { measurable: true } : {};
  if (!order.length) return { ...unavailable(MEASURE_ONLY_CODE), ...measurable };
  const engines = order.filter((engine) => wording[engine]);
  // A decision with no head is not missing wording: the first zero-shot engine names what is.
  if (!engines.length) return { ...unavailable(WORDING_MISSING[order.find((engine) => Object.hasOwn(WORDING_MISSING, engine))]), ...measurable };
  let firstRefusal = null;
  for (const engine of engines) {
    const state = await engineState(engine);
    const result = state === 'ready' ? await ASK[engine]({ premise, jev, laya, embedding, minMargin, measureOnly }) : unavailable(NOT_READY_CODES[engine][state]);
    if (state === 'ready' && !result.ok && !INPUT_DOES_NOT_FIT.has(result.code)) forgetEngineState(engine);
    if (result.ok || !PASSES_TO_NEXT_ENGINE.has(result.code)) return result;
    // The preferred engine's reason is the one an operator can act on.
    firstRefusal ??= result;
  }
  return { ...firstRefusal, ...measurable };
}
