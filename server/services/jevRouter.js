/**
 * The classifier rung of the untrusted-content ladder.
 *
 *     screenUntrustedContent()      ← phase 1, Prompt Guard. UNCHANGED.
 *       ↓ safe
 *     runJevDecision()              ← HERE. Null-ish on abstain/unavailable/off.
 *       ↓ no answer
 *     runUntrustedContentAnalysis() ← phase 2's chat completion, unchanged.
 *
 * "jev" in these names means the classifier rung, not one model: the engine that
 * answers is an adopted embedding head, Jev or Laya-MLX, chosen by
 * `decisionEngines.js`, and every result and counter row says which.
 *
 * This module owns three things and nothing else: whether the rung may be consulted
 * for a given policy, what one consultation returns, and the counters the
 * install needs to decide whether the answers are trustworthy. It never
 * screens (the ladder above it does), never persists a premise itself (labelled
 * examples go to `decisionExamples.js`), and never decides what a caller does
 * with an abstention.
 *
 * Storage: `ephemeral-file` — `data/local-llm/jev-shadow.json` agreement counters,
 * machine-local, never federated, holding only ids, bounded skip reasons, timestamps
 * and integer counters. Written via `createCachedStore`'s serialized `mutate` because two
 * schedules fold into it; absent is the empty state, so no seed. Schema 3 keys the
 * counters by decision and engine, each with ten margin bins. Older files are upgraded
 * on read, as 1 → 2 was: a schema 1 file is read as Jev's counters, a schema 1 or 2
 * row gets empty bins, and the next record rewrites the file as schema 3, so no
 * migration either.
 */

import { notifyJevChanged } from './jevEvents.js';
import { join } from 'path';
import { DECISION_CLASSIFIERS_FEATURE_ID } from '../lib/decisionClassifiers.js';
import { emptyAgreementBins, readAgreementBins, suggestMinMargin } from '../lib/decisionAgreement.js';
import { DECISION_ENGINE_ALL_IDS, DECISION_ENGINE_JEV, DECISION_ENGINE_LAYA, LAYA_DECISION_MIN_MARGIN } from '../lib/decisionEngineSettings.js';
import { createCachedStore, PATHS } from '../lib/fileUtils.js';
import {
  JEV_DECISIONS, getJevDecision, getJevTemplateDecision, jevHypotheses, jevLayaWording, jevMinMarginFor,
  jevTemplateHypotheses, jevTemplateLayaWording,
} from '../lib/jevDecisions.js';

/** A fixed or template decision: both fold into the same agreement counters. */
const countedDecision = (id) => getJevDecision(id) || getJevTemplateDecision(id);

const SHADOW_SCHEMA_VERSION = 3;
const emptyShadow = () => ({ schemaVersion: SHADOW_SCHEMA_VERSION, decisions: {}, updatedAt: null });

/**
 * Serialized read-modify-write over the counters file: the email-triage and notification-triage
 * schedules both fold into it, and interleaved load+save would discard increments, the
 * operator's only evidence before flipping a source to `prefer`. Built on first use
 * because `PATHS.data` is re-rooted by suites.
 */
let store = null;
const shadowStore = () => (store ??= createCachedStore(
  join(PATHS.data, 'local-llm', 'jev-shadow.json'),
  emptyShadow(),
  { context: 'jev decision agreement counters' },
));

/** Test seam, mirroring `resetModelManifestCache` on the sibling store. */
export const resetJevShadowCache = () => store?.invalidateCache();
export const withLiveRestore = restore => shadowStore().withLiveRestore(restore);

const COUNTER_KEYS = ['observed', 'decided', 'abstained', 'unavailable', 'compared', 'agreed'];
const emptyTotals = () => Object.fromEntries(COUNTER_KEYS.map((key) => [key, 0]));
const emptyCounters = () => ({ ...emptyTotals(), bins: emptyAgreementBins() });
const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const readCounters = (raw) => ({
  ...Object.fromEntries(COUNTER_KEYS.map((key) => [key, Number.isInteger(raw?.[key]) && raw[key] > 0 ? raw[key] : 0])),
  bins: readAgreementBins(raw?.bins),
});

/**
 * The stored counters as `{ [decisionId]: { [engine]: counters } }`.
 *
 * Schema 1 predates Laya and kept one counter set per decision, all of it Jev's.
 * Schema 2 predates the margin bins, which read as empty. Anything else,
 * including a newer schema, restarts the counters: they are regenerable telemetry.
 */
function countersByEngine(stored) {
  if (!isRecord(stored?.decisions)) return {};
  if (stored.schemaVersion === 1) {
    return Object.fromEntries(Object.entries(stored.decisions).map(([id, raw]) => [id, { [DECISION_ENGINE_JEV]: readCounters(raw) }]));
  }
  if (stored.schemaVersion !== 2 && stored.schemaVersion !== SHADOW_SCHEMA_VERSION) return {};
  return Object.fromEntries(Object.entries(stored.decisions).map(([id, engines]) => [
    id,
    Object.fromEntries(DECISION_ENGINE_ALL_IDS.filter((engine) => isRecord(engines?.[engine])).map((engine) => [engine, readCounters(engines[engine])])),
  ]));
}

/**
 * The feature toggle alone. It ships on and is ONE of three conditions: it says nothing
 * about whether an engine is installed or ready, so nothing may read it as permission to
 * score. Deferred import: `instanceFeatures.js` reaches the Eidoverse, settings and
 * user-action graph (`server/lib/importScoping.test.js`).
 */
export async function isJevFeatureEnabled() {
  const { isInstanceFeatureEnabled } = await import('./instanceFeatures.js');
  return isInstanceFeatureEnabled(DECISION_CLASSIFIERS_FEATURE_ID).catch(() => false);
}

/**
 * Whether the rung may be consulted for this policy, and how. `disabled` means no scoring,
 * only a skip tally; `shadow` is the UI label for the legacy stored `off`.
 *
 * Three things must hold for anything but `disabled`: the per-source `jevMode` is open, the
 * feature is on, and an engine the engine pin allows is ready. The last is what keeps an
 * install with no working engine from recording an `unavailable` row for every item. It
 * holds when the only ready engine is one that is merely measured on a decision (Laya-MLX
 * on an `accurate` one): a shadow run still compares it with the chat model, and
 * `scoreClosedSet` keeps it from answering.
 *
 * `only` is exempt from the engine check. It is the operator's zero-quota posture: with no
 * ready engine the source must keep skipping, and be counted as unavailable, instead of
 * handing its items to the chat model. `scoreClosedSet` asks no engine that is not ready,
 * so that skip starts nothing.
 *
 * The toggle is read before the engines so an install that turned the feature off reads
 * no engine status.
 */
export async function resolveJevMode(policy, decisionIds = []) {
  const skip = async reason => {
    await recordJevSkip(decisionIds, reason);
    return 'disabled';
  };
  if (policy?.jevMode === 'disabled') return skip('integration-off');
  if (!await isJevFeatureEnabled()) return skip('feature-off');
  if (policy?.jevMode === 'only') return 'only';
  const { getDecisionClassifierAvailability } = await import('./decisionEngines.js');
  if (!(await getDecisionClassifierAvailability()).active) return skip('engine-unavailable');
  return policy?.jevMode === 'prefer' ? 'prefer' : 'shadow';
}

/**
 * Ask the classifier rung to resolve one closed-set decision. Returns one of:
 *   { ok: true,  kind: 'decided',     value, margin, confidence, engine }
 *   { ok: true,  kind: 'abstained',   abstained: true, margin, engine, leading? }
 *   { ok: false, kind: 'unavailable', code, measurable? }
 * A caller MUST NOT treat `abstained` or `ok: false` as permission to take the leading
 * option: both mean "ask the chat model, or do nothing". `kind` is the counter bucket
 * and `engine` is the model that answered.
 *
 * `measureOnly: true` is for a run whose verdict is only compared with the chat model's.
 * A caller that acts on the verdict MUST leave it false: Laya-MLX is then asked only on
 * `fast` decisions. `measurable` on an unavailable result says a `measureOnly` run could
 * still be answered.
 *
 * `leading` is the option that led an abstention, for the agreement bins. Only a
 * `measureOnly` run carries it, so a caller that can act on the result never holds a
 * below-floor leader.
 */
export async function runJevDecision({ decisionId, premise, policyMinMargin = null, measureOnly = false } = {}) {
  const decision = getJevDecision(decisionId);
  if (!decision) return unavailable('jev-request-invalid');
  if (typeof premise !== 'string' || !premise.trim()) return unavailable('jev-request-invalid');
  // Deferred so an install with no engine keeps both runtimes, the `PORTS`
  // table and the model contracts out of its static import closure.
  const { scoreClosedSet } = await import('./decisionEngines.js');
  // An adopted project-specific head's slug, or null (stock zero-shot classifier). The
  // sidecar resolves it inside the heads directory; never treated as a path. It
  // applies only when Jev answers.
  const { getAdoptedJevHeadSlug } = await import('./jevHeads.js');
  // The adopted embedding head for this decision, current with the configured embeddings model, or null: with none,
  // that engine is skipped and nothing is embedded.
  const { getAdoptedEmbeddingHead } = await import('./embeddingHeads.js');
  const scored = await scoreClosedSet({
    decisionKey: decisionId,
    profile: decision.profile,
    premise,
    jev: { hypotheses: jevHypotheses(decisionId), head: await getAdoptedJevHeadSlug(decisionId) },
    laya: jevLayaWording(decisionId),
    embedding: { head: await getAdoptedEmbeddingHead(decisionId) },
    // The base floor gates the scoring; the per-option floor applies below.
    minMargin: jevMinMarginFor(decisionId, { policyMinMargin }),
    measureOnly,
  });
  if (!scored.ok) return unavailable(scored.code, scored.measurable);
  const { engine, margin } = scored;
  if (scored.kind === 'abstained') return abstention(scored, measureOnly ? decision.options[scored.leading]?.value : undefined);
  const value = decision.options[scored.index]?.value ?? null;
  if (value === null) return unavailable('jev-response-invalid');
  // Asymmetric floor: `delete` and `inspect-trusted-change` need a far wider separation
  // since they discard something or release a task. It holds on either engine.
  if (margin < jevMinMarginFor(decisionId, { optionValue: value, policyMinMargin })) {
    return abstention(scored, measureOnly ? value : undefined);
  }
  return { ok: true, kind: 'decided', value, margin, confidence: scored.confidence, engine };
}

const unavailable = (code, measurable = false) => ({ ok: false, kind: 'unavailable', code, ...(measurable ? { measurable: true } : {}) });
const abstention = ({ margin, engine }, leading) => ({
  ok: true, kind: 'abstained', abstained: true, margin, engine, ...(leading === undefined ? {} : { leading }),
});

/**
 * `runJevDecision` for a template decision (`JEV_TEMPLATE_DECISIONS`): the caller
 * offers `options` (`[{ id, text }]`) and the fixed wording is filled with each
 * text, plus the decision's none option. The result has the same shape; `value`
 * is the winning option's `id`, or `'none'`.
 *
 * The descriptor's `profile` sets the engine order. Laya-MLX reads the option
 * texts verbatim as choices, so it is asked only when they fit its bounds.
 *
 * No adopted head is consulted: heads are trained on one fixed option set, and
 * a template's options change with every request. The policy margin can only
 * raise the template's own floor, exactly as for fixed decisions.
 */
export async function runJevTemplateDecision({ templateId, options, premise, policyMinMargin = null, measureOnly = false } = {}) {
  const decision = getJevTemplateDecision(templateId);
  if (!decision || !Array.isArray(options)) return unavailable('jev-request-invalid');
  if (typeof premise !== 'string' || !premise.trim()) return unavailable('jev-request-invalid');
  if (options.some(option => typeof option?.id !== 'string' || !option.id || option.id === 'none')) return unavailable('jev-request-invalid');
  if (new Set(options.map(option => option.id)).size !== options.length) return unavailable('jev-request-invalid');
  const texts = options.map(option => option.text);
  const hypotheses = jevTemplateHypotheses(templateId, texts);
  if (!hypotheses) return unavailable('jev-request-invalid');
  const minMargin = Math.max(decision.minMargin, Number.isFinite(policyMinMargin) ? policyMinMargin : 0);
  const { scoreClosedSet } = await import('./decisionEngines.js');
  const scored = await scoreClosedSet({
    decisionKey: templateId,
    profile: decision.profile,
    premise,
    jev: { hypotheses, head: null },
    laya: jevTemplateLayaWording(templateId, texts),
    minMargin,
    measureOnly,
  });
  if (!scored.ok) return unavailable(scored.code, scored.measurable);
  const { margin } = scored;
  // The none option is scored last on both engines.
  const valueAt = (index) => (index === options.length ? 'none' : options[index]?.id);
  if (scored.kind === 'abstained') return abstention(scored, measureOnly && scored.leading !== undefined ? valueAt(scored.leading) : undefined);
  const value = valueAt(scored.index) ?? null;
  // The floor is held here as well as by the engine: a verdict under it is never a decision.
  if (margin < minMargin) return abstention(scored, measureOnly && value !== null ? value : undefined);
  if (value === null) return unavailable('jev-response-invalid');
  return { ok: true, kind: 'decided', value, margin, confidence: scored.confidence, engine: scored.engine };
}

const SKIP_REASONS = ['feature-off', 'integration-off', 'no-chat-answer', 'input-over-limit', 'engine-unavailable'];

// Optional schema-3 metadata lives outside the engine map. A skip creates no
// engine, observation or agreement denominator. Legacy timestamps are unknown.
function readActivity(stored) {
  if (stored?.schemaVersion !== SHADOW_SCHEMA_VERSION || !isRecord(stored.activity)) return {};
  return Object.fromEntries(Object.entries(stored.activity).filter(([id]) => countedDecision(id)).map(([id, row]) => {
    const lastAskedAt = typeof row?.lastAskedAt === 'string' && Number.isFinite(Date.parse(row.lastAskedAt))
      ? new Date(row.lastAskedAt).toISOString() : null;
    const notAsked = Object.fromEntries(SKIP_REASONS.flatMap(reason => {
      const count = row?.notAsked?.[reason];
      return Number.isSafeInteger(count) && count > 0 ? [[reason, count]] : [];
    }));
    const detail = row?.lastChatSkip === 'classifier-unassigned' ? { lastChatSkip: row.lastChatSkip } : {};
    return [id, { lastAskedAt, notAsked, ...detail }];
  }));
}

/** One write per batch, counting repeated decision ids once per skipped item. */
export function recordJevSkip(decisionId, reason, detail) {
  if (!SKIP_REASONS.includes(reason)) return null;
  const ids = [decisionId].flat().filter(id => typeof id === 'string' && countedDecision(id));
  if (!ids.length) return null;
  return updateCounters(({ activity }) => {
    for (const id of ids) {
      const { notAsked } = activity[id] ??= { lastAskedAt: null, notAsked: {} };
      notAsked[reason] = (notAsked[reason] ?? 0) + 1;
      if (reason === 'no-chat-answer') {
        if (detail === 'classifier-unassigned') activity[id].lastChatSkip = detail;
        else delete activity[id].lastChatSkip;
      }
    }
  });
}

function updateCounters(update) {
  return shadowStore().mutate((current) => {
    const next = { schemaVersion: SHADOW_SCHEMA_VERSION, decisions: countersByEngine(current),
      activity: readActivity(current), updatedAt: new Date().toISOString() };
    update(next);
    return next;
  }).then((result) => {
    notifyJevChanged('stats');
    return result;
  }).catch((error) => {
    console.error(`❌ jev: could not record decision agreement counters: ${error.message}`);
    return null;
  });
}

/**
 * Fold observations into the per-decision, per-engine counters. COUNTS ONLY: decision id,
 * engine, bucket and whether it matched the chat model, never a premise, body, comment,
 * diff or margin, so the file is safe to publish. Never rejects: measurement must not
 * fail a succeeded analysis.
 *
 * `examples` (`[{ decisionId, premise, label }]`) are the chat model's labels beside these
 * observations. They go to `services/decisionExamples.js`, never into the counters: the
 * recording starts once the counters are written and is not awaited here, so it cannot
 * delay the caller's answer.
 *
 * A row is `decisionObservation`'s shape (`lib/decisionAgreement.js`). `engine` on a row
 * is the engine that answered. An `unavailable` row has none, since no engine answered,
 * and is counted under Jev like every row that names no engine. A compared row's `bin`
 * is the margin bin it counts in; `compared` and `agreed` count verdicts only, the bins
 * every comparison.
 */
export async function recordJevObservations(observations, examples = []) {
  const rows = (Array.isArray(observations) ? observations : [observations])
    .filter((row) => row && countedDecision(row.decisionId));
  if (!rows.length) return null;
  const recorded = await updateCounters(({ decisions, activity, updatedAt }) => {
    for (const row of rows) {
      const entry = activity[row.decisionId] ??= { lastAskedAt: null, notAsked: {} };
      entry.lastAskedAt = updatedAt;
      const engine = DECISION_ENGINE_ALL_IDS.includes(row.engine) ? row.engine : DECISION_ENGINE_JEV;
      const stored = decisions[row.decisionId]?.[engine] ?? emptyCounters();
      const counters = { ...stored, bins: stored.bins.map((bin) => ({ ...bin })) };
      counters.observed += 1;
      if (row.kind === 'decided' || row.kind === 'abstained' || row.kind === 'unavailable') counters[row.kind] += 1;
      // `agreed` needs BOTH to have answered; a classifier-resolved `prefer` run never woke the chat model.
      if (typeof row.agreed === 'boolean') {
        if (row.kind === 'decided') {
          counters.compared += 1;
          if (row.agreed) counters.agreed += 1;
        }
        const bin = Number.isInteger(row.bin) ? counters.bins[row.bin] : undefined;
        if (bin) {
          bin.compared += 1;
          if (row.agreed) bin.agreed += 1;
        }
      }
      decisions[row.decisionId] = { ...decisions[row.decisionId], [engine]: counters };
    }
  });
  if (recorded && examples.length) {
    // Deferred: only a comparison with a label loads the example store. The write itself is not awaited.
    await import('./decisionExamples.js')
      .then(({ collectDecisionExamples }) => { void collectDecisionExamples(examples); })
      .catch((error) => console.error(`❌ jev: could not load the decision example store: ${error.message}`));
  }
  return recorded;
}

const rate = (numerator, denominator) => (denominator > 0 ? numerator / denominator : null);
const withRates = (counters) => ({
  ...counters,
  agreementRate: rate(counters.agreed, counters.compared),
  abstentionRate: rate(counters.abstained, counters.observed),
});

/**
 * The floor an engine holds a decision to before any operator setting: the decision's own
 * floor, and Laya-MLX's where that is higher. Per-option floors sit above it and stay.
 */
function shippedMinMargin(id, engine) {
  const floor = getJevDecision(id) ? jevMinMarginFor(id) : getJevTemplateDecision(id).minMargin;
  return engine === DECISION_ENGINE_LAYA ? Math.max(floor, LAYA_DECISION_MIN_MARGIN) : floor;
}

function withBinRates(id, engine, counters) {
  const minMargin = shippedMinMargin(id, engine);
  return {
    ...withRates(counters),
    bins: counters.bins.map((bin) => ({ ...bin, agreementRate: rate(bin.agreed, bin.compared) })),
    minMargin,
    suggestedMinMargin: suggestMinMargin(counters.bins, minMargin),
  };
}

/**
 * Agreement and abstention rates per decision, with the same figures per engine under
 * `engines`. The decision row's own numbers are the totals across engines. A rate with no
 * evidence is `null` (no data, not "0% agreement"). `profile` says which engines may answer
 * the decision: on an `accurate` one Laya-MLX's row is a measurement only.
 *
 * Each engine row also has its ten margin `bins` with their agreement rates, its shipped
 * `minMargin` and `suggestedMinMargin` (`suggestMinMargin`): never below the shipped floor,
 * and null until the bins hold enough evidence. A suggestion is information. Nothing here
 * changes a floor, and the bins are per engine because the two engines' margins are on
 * different scales.
 */
export async function readJevDecisionStats() {
  const stored = await shadowStore().load().catch(() => null);
  const decisions = countersByEngine(stored);
  const activity = readActivity(stored);
  for (const id of Object.keys(activity)) decisions[id] ??= {};
  return {
    updatedAt: stored?.updatedAt || null,
    registry: JEV_DECISIONS,
    decisions: Object.entries(decisions).filter(([id]) => countedDecision(id)).map(([id, engines]) => {
      const totals = emptyTotals();
      for (const counters of Object.values(engines)) {
        for (const key of COUNTER_KEYS) totals[key] += counters[key];
      }
      return {
        decisionId: id,
        ...(activity[id] ?? { lastAskedAt: null, notAsked: {} }),
        label: countedDecision(id).label,
        profile: countedDecision(id).profile ?? null,
        ...withRates(totals),
        engines: Object.fromEntries(Object.entries(engines).map(([engine, counters]) => [engine, withBinRates(id, engine, counters)])),
      };
    }),
  };
}
