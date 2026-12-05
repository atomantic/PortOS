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
 * answers is Jev or Laya-MLX, chosen by `decisionEngines.js`, and every result and
 * counter row says which.
 *
 * This module owns three things and nothing else: whether the rung may be consulted
 * for a given policy, what one consultation returns, and the counters the
 * install needs to decide whether the answers are trustworthy. It never
 * screens (the ladder above it does), never persists a premise, and never
 * decides what a caller does with an abstention.
 *
 * Storage: `ephemeral-file` — `data/local-llm/jev-shadow.json` agreement counters,
 * machine-local, never federated, holding only decision ids, engine ids and integer
 * counters. Written via `createCachedStore`'s serialized `mutate` because two
 * schedules fold into it; absent is the empty state, so no seed. Schema 2 keys the
 * counters by decision and engine; a schema 1 file is read as Jev's counters and
 * rewritten by the next record, so no migration either.
 */

import { notifyJevChanged } from './jevEvents.js';
import { join } from 'path';
import { DECISION_CLASSIFIERS_FEATURE_ID } from '../lib/decisionClassifiers.js';
import { DECISION_ENGINE_IDS, DECISION_ENGINE_JEV } from '../lib/decisionEngineSettings.js';
import { createCachedStore, PATHS } from '../lib/fileUtils.js';
import {
  JEV_DECISIONS, getJevDecision, getJevTemplateDecision, jevHypotheses, jevLayaWording, jevMinMarginFor,
  jevTemplateHypotheses, jevTemplateLayaWording,
} from '../lib/jevDecisions.js';

/** A fixed or template decision: both fold into the same agreement counters. */
const countedDecision = (id) => getJevDecision(id) || getJevTemplateDecision(id);

const SHADOW_SCHEMA_VERSION = 2;
const emptyShadow = () => ({ schemaVersion: SHADOW_SCHEMA_VERSION, decisions: {}, updatedAt: null });

/**
 * Serialized read-modify-write over the counters file: the email-triage and issue-watcher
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
const emptyCounters = () => Object.fromEntries(COUNTER_KEYS.map((key) => [key, 0]));
const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const readCounters = (raw) => Object.fromEntries(COUNTER_KEYS.map((key) => [key, Number.isInteger(raw?.[key]) && raw[key] > 0 ? raw[key] : 0]));

/**
 * The stored counters as `{ [decisionId]: { [engine]: counters } }`.
 *
 * Schema 1 predates Laya and kept one counter set per decision, all of it Jev's.
 * Anything else, including a newer schema, restarts the counters: they are
 * regenerable telemetry.
 */
function countersByEngine(stored) {
  if (!isRecord(stored?.decisions)) return {};
  if (stored.schemaVersion === 1) {
    return Object.fromEntries(Object.entries(stored.decisions).map(([id, raw]) => [id, { [DECISION_ENGINE_JEV]: readCounters(raw) }]));
  }
  if (stored.schemaVersion !== SHADOW_SCHEMA_VERSION) return {};
  return Object.fromEntries(Object.entries(stored.decisions).map(([id, engines]) => [
    id,
    Object.fromEntries(DECISION_ENGINE_IDS.filter((engine) => isRecord(engines?.[engine])).map((engine) => [engine, readCounters(engines[engine])])),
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
 * no counter row and no event; `shadow` is the UI label for the legacy stored `off`.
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
export async function resolveJevMode(policy) {
  if (policy?.jevMode === 'disabled') return 'disabled';
  if (!await isJevFeatureEnabled()) return 'disabled';
  if (policy?.jevMode === 'only') return 'only';
  const { getDecisionClassifierAvailability } = await import('./decisionEngines.js');
  if (!(await getDecisionClassifierAvailability()).active) return 'disabled';
  return policy?.jevMode === 'prefer' ? 'prefer' : 'shadow';
}

/**
 * Ask the classifier rung to resolve one closed-set decision. Returns one of:
 *   { ok: true,  kind: 'decided',     value, margin, confidence, engine }
 *   { ok: true,  kind: 'abstained',   abstained: true, margin, engine }
 *   { ok: false, kind: 'unavailable', code, measurable? }
 * A caller MUST NOT treat `abstained` or `ok: false` as permission to take the leading
 * option: both mean "ask the chat model, or do nothing". `kind` is the counter bucket
 * and `engine` is the model that answered.
 *
 * `measureOnly: true` is for a run whose verdict is only compared with the chat model's.
 * A caller that acts on the verdict MUST leave it false: Laya-MLX is then asked only on
 * `fast` decisions. `measurable` on an unavailable result says a `measureOnly` run could
 * still be answered.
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
  const scored = await scoreClosedSet({
    decisionKey: decisionId,
    profile: decision.profile,
    premise,
    jev: { hypotheses: jevHypotheses(decisionId), head: await getAdoptedJevHeadSlug(decisionId) },
    laya: jevLayaWording(decisionId),
    // The base floor gates the scoring; the per-option floor applies below.
    minMargin: jevMinMarginFor(decisionId, { policyMinMargin }),
    measureOnly,
  });
  if (!scored.ok) return unavailable(scored.code, scored.measurable);
  const { engine, margin } = scored;
  if (scored.kind === 'abstained') return { ok: true, kind: 'abstained', abstained: true, margin, engine };
  const value = decision.options[scored.index]?.value ?? null;
  if (value === null) return unavailable('jev-response-invalid');
  // Asymmetric floor: `delete` and `inspect-trusted-change` need a far wider separation
  // since they discard something or release a task. It holds on either engine.
  if (margin < jevMinMarginFor(decisionId, { optionValue: value, policyMinMargin })) {
    return { ok: true, kind: 'abstained', abstained: true, margin, engine };
  }
  return { ok: true, kind: 'decided', value, margin, confidence: scored.confidence, engine };
}

const unavailable = (code, measurable = false) => ({ ok: false, kind: 'unavailable', code, ...(measurable ? { measurable: true } : {}) });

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
  const { engine, margin } = scored;
  // The floor is held here as well as by the engine: a verdict under it is never a decision.
  if (scored.kind === 'abstained' || margin < minMargin) return { ok: true, kind: 'abstained', abstained: true, margin, engine };
  // The none option is scored last on both engines.
  const value = scored.index === options.length ? 'none' : options[scored.index]?.id ?? null;
  if (value === null) return unavailable('jev-response-invalid');
  return { ok: true, kind: 'decided', value, margin, confidence: scored.confidence, engine };
}

/**
 * Fold observations into the per-decision, per-engine counters. COUNTS ONLY: decision id,
 * engine, bucket and whether it matched the chat model, never a premise, body, comment,
 * diff or margin, so the file is safe to publish. Never rejects: measurement must not
 * fail a succeeded analysis.
 *
 * `engine` on a row is the engine that answered. An `unavailable` row has none, since no
 * engine answered, and is counted under Jev like every row that names no engine.
 */
export async function recordJevObservations(observations) {
  const rows = (Array.isArray(observations) ? observations : [observations])
    .filter((row) => row && countedDecision(row.decisionId));
  if (!rows.length) return null;
  return shadowStore().mutate((current) => {
    const decisions = countersByEngine(current);
    for (const row of rows) {
      const engine = DECISION_ENGINE_IDS.includes(row.engine) ? row.engine : DECISION_ENGINE_JEV;
      const counters = { ...emptyCounters(), ...decisions[row.decisionId]?.[engine] };
      counters.observed += 1;
      if (row.kind === 'decided' || row.kind === 'abstained' || row.kind === 'unavailable') counters[row.kind] += 1;
      // `agreed` needs BOTH to have answered; a classifier-resolved `prefer` run never woke the chat model.
      if (typeof row.agreed === 'boolean') {
        counters.compared += 1;
        if (row.agreed) counters.agreed += 1;
      }
      decisions[row.decisionId] = { ...decisions[row.decisionId], [engine]: counters };
    }
    return { schemaVersion: SHADOW_SCHEMA_VERSION, decisions, updatedAt: new Date().toISOString() };
  }).then((result) => {
    notifyJevChanged('stats');
    return result;
  }).catch((error) => {
    console.error(`❌ jev: could not record decision agreement counters: ${error.message}`);
    return null;
  });
}

const rate = (numerator, denominator) => (denominator > 0 ? numerator / denominator : null);
const withRates = (counters) => ({
  ...counters,
  agreementRate: rate(counters.agreed, counters.compared),
  abstentionRate: rate(counters.abstained, counters.observed),
});

/**
 * Agreement and abstention rates per decision, with the same figures per engine under
 * `engines`. The decision row's own numbers are the totals across engines. A rate with no
 * evidence is `null` (no data, not "0% agreement"). `profile` says which engines may answer
 * the decision: on an `accurate` one Laya-MLX's row is a measurement only.
 */
export async function readJevDecisionStats() {
  const stored = await shadowStore().load().catch(() => null);
  const decisions = countersByEngine(stored);
  return {
    updatedAt: stored?.updatedAt || null,
    registry: JEV_DECISIONS,
    decisions: Object.entries(decisions).filter(([id]) => countedDecision(id)).map(([id, engines]) => {
      const totals = emptyCounters();
      for (const counters of Object.values(engines)) {
        for (const key of COUNTER_KEYS) totals[key] += counters[key];
      }
      return {
        decisionId: id,
        label: countedDecision(id).label,
        profile: countedDecision(id).profile ?? null,
        ...withRates(totals),
        engines: Object.fromEntries(Object.entries(engines).map(([engine, counters]) => [engine, withRates(counters)])),
      };
    }),
  };
}
