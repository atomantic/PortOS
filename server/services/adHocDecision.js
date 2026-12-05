/**
 * The generic decide call: one closed-set question about one text, for the operator, a PortOS-spawned agent and
 * the semantic tool registry (`POST /api/local-llm/decide`, the `portos.decide` tool).
 *
 *     decideAdHoc({ premise, question, options, profile?, minMargin?, untrusted })   the caller's own question
 *     decideAdHoc({ premise, decisionId, minMargin?, untrusted })                    a registered decision
 *       → { ok: true,  kind: 'decided',   choice, index, margin, confidence, engine }
 *         { ok: true,  kind: 'abstained', choice: null, index: null, margin, confidence: null, engine }
 *         { ok: false, kind: 'unavailable', code }
 *
 * ADVISORY ONLY. The answer is a proposal from a small local classifier over options the caller wrote. It is
 * never an authorization, a safety verdict or a check before a destructive action, and no caller may branch a
 * permission on it. `abstained` and `ok: false` both mean "no answer": the caller decides itself and never
 * takes the leading option.
 *
 * WHO ANSWERS. The request's profile and the operator's engine pin choose, through `scoreClosedSet`, and the
 * call acts on the verdict, so Laya-MLX answers only `fast`. The refusal when nothing can answer comes from
 * the one availability read and names the missing condition: the feature is off, no engine that may answer
 * the profile is installed, or that engine is not ready. An `accurate` request on a machine with only
 * Laya-MLX is refused, never handed to Laya-MLX.
 *
 * UNTRUSTED TEXT. With `untrusted`, the premise crosses the abuse guard before any engine sees it, and a
 * flagged or unscreenable premise is refused unscored. The question and options are the caller's own wording
 * and are not screened: a question about injection would trip the guard it is asking about.
 *
 * A REGISTERED DECISION. `decisionId` asks one of the decisions that have an operator-set mode of their own
 * through the same router its integration uses (`runJevDecision`): its reviewed wording, option set, profile,
 * adopted head and per-option floors. `choice` is then the decision's option value. The operator's stored mode
 * for that decision holds here too: the call returns a verdict the caller will use, which is what `prefer`
 * allows, so in `shadow` or `disabled` it is refused and no engine is asked. This call never widens what a mode
 * permits. It never narrows the integration's screen either: a decision that marks `screenPremise` in the
 * registry, because its premise can carry text from outside the install, is screened even with
 * `untrusted: false`.
 *
 * NOTHING IS KEPT. The call is never folded into the agreement counters: no chat answer exists to compare an
 * ad-hoc question with, and a caller's premise is not the text a registered decision is measured on. It emits
 * no event and logs nothing, so neither the premise nor the options leave the request.
 */

import {
  AD_HOC_DECISION_BLOCKED, AD_HOC_DECISION_ID, AD_HOC_DECISION_MODE_CLOSED, AD_HOC_DECISION_SCREEN_UNAVAILABLE,
  AD_HOC_DECISION_WORDING_TOO_LONG,
} from '../lib/adHocDecision.js';
import { CLASSIFIERS_NOT_INSTALLED, DECISION_ENGINE_JEV } from '../lib/decisionEngineSettings.js';
import { getJevDecision, getJevTemplateDecision, jevTemplateHypotheses, jevTemplateLayaWording } from '../lib/jevDecisions.js';

const refused = (code) => ({ ok: false, kind: 'unavailable', code });
const abstained = ({ margin, engine }) => ({ ok: true, kind: 'abstained', choice: null, index: null, margin, confidence: null, engine });

/** The one availability read: the engine that would answer `profile`, or the refusal naming the missing condition. */
async function answeringEngine(profile) {
  // Deferred: the engine seam reaches both runtimes, and the route module sits in every local-LLM route suite.
  const { getDecisionClassifierAvailability } = await import('./decisionEngines.js');
  const answering = (await getDecisionClassifierAvailability()).profiles[profile];
  return answering?.available ? { answering } : { refusal: refused(answering?.code ?? CLASSIFIERS_NOT_INSTALLED) };
}

/** The abuse-guard screen for text the caller marked as from outside. Null when the text may be scored. */
async function screenRefusal(premise, untrusted) {
  if (!untrusted) return null;
  const { screenForAdHocDecision } = await import('./untrustedContent.js');
  const screened = await screenForAdHocDecision({ content: premise });
  return screened.ok ? null : refused(screened.blocked ? AD_HOC_DECISION_BLOCKED : AD_HOC_DECISION_SCREEN_UNAVAILABLE);
}

/** `input` is already parsed by `adHocDecisionRequestSchema` or `adHocDecisionToolInputSchema`. */
export function decideAdHoc(input) {
  return input.decisionId ? decideRegistered(input) : decideOwnQuestion(input);
}

async function decideOwnQuestion({ premise, question, options, minMargin, profile = 'accurate', untrusted }) {
  const { answering, refusal } = await answeringEngine(profile);
  if (refusal) return refusal;

  // Jev scores one reviewed sentence per option, filled with the caller's question and option. Laya-MLX reads
  // them as given. A question too long for the sentence leaves the request to Laya-MLX alone.
  const hypotheses = jevTemplateHypotheses(AD_HOC_DECISION_ID, options, { question });
  if (!hypotheses && answering.engine === DECISION_ENGINE_JEV) return refused(AD_HOC_DECISION_WORDING_TOO_LONG);

  const blocked = await screenRefusal(premise, untrusted);
  if (blocked) return blocked;

  // The caller's margin can only raise the template's floor, as an operator's can for a registered decision.
  const floor = Math.max(getJevTemplateDecision(AD_HOC_DECISION_ID).minMargin, minMargin ?? 0);
  const { scoreClosedSet } = await import('./decisionEngines.js');
  const scored = await scoreClosedSet({
    decisionKey: AD_HOC_DECISION_ID,
    profile,
    premise,
    jev: hypotheses ? { hypotheses, head: null } : null,
    laya: jevTemplateLayaWording(AD_HOC_DECISION_ID, options, { question }),
    minMargin: floor,
  });
  if (!scored.ok) return refused(scored.code);
  // The floor is held here as well as by the engine: a verdict under it is never a decision.
  if (scored.kind === 'abstained' || scored.margin < floor) return abstained(scored);
  return { ok: true, kind: 'decided', choice: options[scored.index], index: scored.index, margin: scored.margin, confidence: scored.confidence, engine: scored.engine };
}

async function decideRegistered({ premise, decisionId, minMargin, untrusted }) {
  const decision = getJevDecision(decisionId);
  const { refusal } = await answeringEngine(decision.profile);
  if (refusal) return refusal;

  // The stored mode, with the feature and the engines read again by the rung every own-text integration uses.
  // Anything but `prefer` (shadow, disabled, unreadable settings) means the classifier does not answer this decision.
  const { resolveOwnTextMode } = await import('./ownTextDecisions.js');
  if (await resolveOwnTextMode(decisionId) !== 'prefer') return refused(AD_HOC_DECISION_MODE_CLOSED);

  // A decision whose integration screens its premise is screened here whatever the caller says about the text.
  const blocked = await screenRefusal(premise, untrusted || decision.screenPremise === true);
  if (blocked) return blocked;

  // The caller acts on the verdict, so this is never a measure-only run: Laya-MLX is not asked on an accurate
  // decision. `policyMinMargin` can only raise the decision's own floors.
  const { runJevDecision } = await import('./jevRouter.js');
  const verdict = await runJevDecision({ decisionId, premise, policyMinMargin: minMargin ?? null });
  if (!verdict.ok) return refused(verdict.code);
  if (verdict.kind !== 'decided') return abstained(verdict);
  const index = decision.options.findIndex((option) => option.value === verdict.value);
  return { ok: true, kind: 'decided', choice: verdict.value, index, margin: verdict.margin, confidence: verdict.confidence, engine: verdict.engine };
}
