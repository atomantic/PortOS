/**
 * The generic decide call: one closed-set question about one text, for the operator, a PortOS-spawned agent and
 * the semantic tool registry (`POST /api/local-llm/decide`, the `portos.decide` tool).
 *
 *     decideAdHoc({ premise, question, options, minMargin?, profile, untrusted })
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
 * NOTHING IS KEPT. The call is never folded into the agreement counters (no chat answer exists to compare an
 * ad-hoc question with), emits no event and logs nothing, so neither the premise nor the options leave the
 * request.
 */

import {
  AD_HOC_DECISION_BLOCKED, AD_HOC_DECISION_ID, AD_HOC_DECISION_SCREEN_UNAVAILABLE, AD_HOC_DECISION_WORDING_TOO_LONG,
} from '../lib/adHocDecision.js';
import { CLASSIFIERS_NOT_INSTALLED, DECISION_ENGINE_JEV } from '../lib/decisionEngineSettings.js';
import { getJevTemplateDecision, jevTemplateHypotheses, jevTemplateLayaWording } from '../lib/jevDecisions.js';

const refused = (code) => ({ ok: false, kind: 'unavailable', code });

/** `input` is already parsed by `adHocDecisionRequestSchema` or `adHocDecisionToolInputSchema`. */
export async function decideAdHoc({ premise, question, options, minMargin, profile, untrusted }) {
  // Deferred: the engine seam reaches both runtimes, and the route module sits in every local-LLM route suite.
  const { getDecisionClassifierAvailability, scoreClosedSet } = await import('./decisionEngines.js');
  const answering = (await getDecisionClassifierAvailability()).profiles[profile];
  if (!answering?.available) return refused(answering?.code ?? CLASSIFIERS_NOT_INSTALLED);

  // Jev scores one reviewed sentence per option, filled with the caller's question and option. Laya-MLX reads
  // them as given. A question too long for the sentence leaves the request to Laya-MLX alone.
  const hypotheses = jevTemplateHypotheses(AD_HOC_DECISION_ID, options, { question });
  if (!hypotheses && answering.engine === DECISION_ENGINE_JEV) return refused(AD_HOC_DECISION_WORDING_TOO_LONG);

  if (untrusted) {
    const { screenForAdHocDecision } = await import('./untrustedContent.js');
    const screened = await screenForAdHocDecision({ content: premise });
    if (!screened.ok) return refused(screened.blocked ? AD_HOC_DECISION_BLOCKED : AD_HOC_DECISION_SCREEN_UNAVAILABLE);
  }

  // The caller's margin can only raise the template's floor, as an operator's can for a registered decision.
  const floor = Math.max(getJevTemplateDecision(AD_HOC_DECISION_ID).minMargin, minMargin ?? 0);
  const scored = await scoreClosedSet({
    decisionKey: AD_HOC_DECISION_ID,
    profile,
    premise,
    jev: hypotheses ? { hypotheses, head: null } : null,
    laya: jevTemplateLayaWording(AD_HOC_DECISION_ID, options, { question }),
    minMargin: floor,
  });
  if (!scored.ok) return refused(scored.code);
  const { engine, margin } = scored;
  // The floor is held here as well as by the engine: a verdict under it is never a decision.
  if (scored.kind === 'abstained' || margin < floor) {
    return { ok: true, kind: 'abstained', choice: null, index: null, margin, confidence: null, engine };
  }
  return { ok: true, kind: 'decided', choice: options[scored.index], index: scored.index, margin, confidence: scored.confidence, engine };
}
