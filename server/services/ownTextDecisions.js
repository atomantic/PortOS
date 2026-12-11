/**
 * The classifier rung for registered decisions over the operator's own text, beside the chat call that already answers them.
 *
 * These decisions (`source: null` in `lib/jevDecisions.js`) have no ingress
 * channel: the premise is a note the operator captured or a manuscript they
 * pasted. So there is no per-source policy and no Prompt Guard screen, and a
 * verdict is never an authorization: a caller uses it as a second opinion or
 * as a pre-selected control the operator can change.
 *
 * One premise is not only the operator's text: the memory extraction gate also
 * sends an agent's report of its run, which can quote text from outside the
 * install. It stays unscreened for the same reason, stated where it is asked
 * (`memory/memoryClassifier.js`): that verdict can only avoid a chat call.
 * The tail of a failed agent run can quote outside text too, and its verdict
 * can change whether the task is retried, so its caller screens it with Prompt
 * Guard before it reaches this rung (`agent/agentFailureClass.js`).
 *
 * The premise goes to the engine and, with the chat model's answer beside it,
 * to the machine-local example store (`services/decisionExamples.js`). Nothing
 * here logs it or returns it, and the counters record a decision id, an engine
 * id and integers.
 *
 * `jevRouter.js` and `settings.js` are deferred so the Brain and Importer
 * services keep the engine runtimes out of their static import closure.
 */

import { decisionObservation } from '../lib/decisionAgreement.js';
import { resolveOwnTextDecisionMode } from '../lib/decisionEngineSettings.js';

const NO_ANSWER = Object.freeze({ ok: false, kind: 'unavailable', code: 'jev-unavailable' });

/**
 * Whether the rung may be consulted for this decision: `disabled`, `shadow` or
 * `prefer`. The decision's stored mode must be open, the feature on and an
 * engine ready to be asked; `resolveJevMode` holds the last two for every
 * integration. An unreadable settings file, or any failure to resolve, reads
 * as `disabled`.
 */
export function resolveOwnTextMode(decisionId) {
  return readOwnTextMode(decisionId).catch(() => 'disabled');
}

async function readOwnTextMode(decisionId) {
  const { isJevFeatureEnabled, resolveJevMode, recordJevSkip } = await import('./jevRouter.js');
  // The feature first: when it is off, no settings read is paid for.
  if (!await isJevFeatureEnabled()) {
    await recordJevSkip(decisionId, 'feature-off');
    return 'disabled';
  }
  const { readSettingsStrict } = await import('./settings.js');
  const state = await readSettingsStrict();
  if (state.corrupt) return 'disabled';
  const configured = resolveOwnTextDecisionMode(state.settings?.decisionClassifiers, decisionId);
  const mode = await resolveJevMode({ jevMode: configured === 'shadow' ? 'off' : configured }, decisionId);
  return mode === 'prefer' || mode === 'shadow' ? mode : 'disabled';
}

/**
 * One consultation, with `runJevDecision`'s result shape. Never rejects: a
 * failure is `ok: false`, which a caller MUST treat like an abstention, as no
 * answer.
 *
 * Leave `measureOnly` false when the verdict can change an outcome: Laya-MLX is
 * then not asked on an `accurate` decision.
 */
export function askOwnTextDecision({ decisionId, premise, measureOnly = false } = {}) {
  return import('./jevRouter.js')
    .then(({ runJevDecision }) => runJevDecision({ decisionId, premise, measureOnly }))
    .catch(() => NO_ANSWER);
}

/**
 * Count one consultation, compared with the chat model's answer when it gave
 * one (`chatValue`, else null). Measurement only, and it never rejects.
 *
 * `acting` is the result the caller already has from `askOwnTextDecision`, or
 * null when it asked nothing (shadow). A verdict or an abstention is counted as
 * it is. With no acting result, or one that was unavailable but `measurable`,
 * the decision is scored once as a measurement, so an engine that may not act
 * on it is still compared with the chat model.
 *
 * Resolves to the outcome it counted, for a caller that reports on it, without the
 * `leading` option a measuring abstention carries for the margin bins: a below-floor
 * leader is never handed to a caller.
 */
export async function measureOwnTextDecision({ decisionId, premise, acting = null, chatValue = null, labelled = true } = {}) {
  const [outcome] = await measureOwnTextDecisions({ decisionId, entries: [{ premise, acting, chatValue }], labelled });
  return outcome;
}

/**
 * `measureOwnTextDecision` for several premises of one decision, scored one
 * after another and counted in one write, for a caller that measures a batch
 * (a drill submission). Resolves to the outcomes in entry order, each without
 * the `leading` option a measuring abstention carries for the margin bins; never
 * rejects.
 *
 * Each `chatValue` is also kept with its premise as a labelled example
 * (`services/decisionExamples.js`), unless the caller passes `labelled: false`:
 * a value that is what a rule answers for every premise is compared, never
 * learned from.
 */
export async function measureOwnTextDecisions({ decisionId, entries = [], labelled = true } = {}) {
  const outcomes = [];
  for (const { premise, acting = null } of entries) {
    outcomes.push(acting && !acting.measurable
      ? acting
      : await askOwnTextDecision({ decisionId, premise, measureOnly: true }));
  }
  const rows = outcomes.map((outcome, index) => decisionObservation(decisionId, outcome, entries[index].chatValue ?? null));
  const examples = labelled
    ? entries.filter((entry) => entry.chatValue !== null && entry.chatValue !== undefined)
      .map(({ premise, chatValue }) => ({ decisionId, premise, label: chatValue }))
    : [];
  if (rows.length) {
    await import('./jevRouter.js')
      .then(({ recordJevObservations }) => recordJevObservations(rows, examples))
      // Only a module load can fail here: the recorder catches its own write errors.
      .catch((error) => console.error(`❌ Decision classifier measurement failed for ${decisionId}: ${error.message}`));
  }
  return outcomes.map(withoutLeader);
}

// A below-floor leader is counted, never handed to a caller.
function withoutLeader(outcome) {
  if (outcome.leading === undefined) return outcome;
  const { leading: _leading, ...counted } = outcome;
  return counted;
}
