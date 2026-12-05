/**
 * A second reading, by the decision-classifier rung, of an agent failure the rule table left `unknown`.
 *
 * `analyzeAgentFailure` answers first, and a category it names is never changed.
 * Only its last-resort `unknown` is put to the `agent-failure-class` decision,
 * over the tail of the same window the rules read. Each class maps to handling
 * `resolveFailedTaskDecision` already has:
 *   transient   — the bounded retry `unknown` gets today. Nothing is changed.
 *   needs-human — `actionable`: the task is blocked and an investigation is filed.
 *   task-defect — `permanent`: the task is blocked with no retry and no investigation.
 *
 * The decision's stored mode says whether a verdict acts (`ownTextDecisions.js`):
 *   shadow (default) — the analysis is returned as the rules gave it, and the
 *                      classifier is counted against the retry it would have kept.
 *   prefer           — a decided class is applied. An abstention, a blocked tail,
 *                      an engine that cannot run or a missed deadline changes nothing.
 *
 * The tail can hold text the agent read from outside the install (a web page, an
 * issue body), so it passes the Prompt Guard screen before an engine reads it,
 * and a tail the guard blocks or cannot screen is not scored. It can also hold
 * secrets and personal data: it goes to the local guard and the local engine and
 * nowhere else. Nothing here logs, stores or returns it.
 *
 * It runs only inside an agent completion that is already being finalized.
 */

import { isPrivateSecurityTask } from '../../lib/privateSecurityPolicy.js';
import { emitLog } from '../cos/cosEvents.js';
import { askOwnTextDecision, measureOwnTextDecision, resolveOwnTextMode } from '../ownTextDecisions.js';
import { analyzeAgentFailure, failureAnalysisTail } from './agentErrorAnalysis.js';

export const AGENT_FAILURE_CLASS_DECISION_ID = 'agent-failure-class';

/** How much of the analysis window the classifier reads, counted from its end. */
export const FAILURE_CLASS_TAIL_CHARS = 4000;

/**
 * What the rules do with `unknown` today: the class every verdict is compared with. The same for every premise, so it
 * is measured against and never kept as a label (`labelled: false`).
 */
const RULE_FAILURE_CLASS = 'transient';

/**
 * Finalization waits this long for the screen and the verdict in `prefer`. Past
 * it the rules' answer stands; a cold engine keeps loading for the next failure.
 */
export const FAILURE_CLASS_DEADLINE_MS = 60_000;

/**
 * The fields each class adds to the `unknown` analysis, or null to leave it as
 * it is. The category stays `unknown`, so every taxonomy keyed on it is unchanged.
 */
export const FAILURE_CLASS_HANDLING = Object.freeze({
  transient: null,
  'needs-human': Object.freeze({
    actionable: true,
    suggestedFix: 'The decision classifier read this failure as waiting on a person. Review the agent output, do what it was waiting for, then retry the task.',
  }),
  'task-defect': Object.freeze({
    permanent: true,
    suggestedFix: 'The decision classifier read this failure as a task that cannot be done as written. Review the agent output and correct the task before retrying it.',
  }),
});

/** The analyzer's last resort: no rule, runner reason or provider signal named a cause. */
const isRuleResidue = (analysis) => analysis?.category === 'unknown' && analysis.origin === 'output-scan'
  && !analysis.actionable && !analysis.permanent;

const NO_ANSWER = Object.freeze({ ok: false, kind: 'unavailable', code: 'jev-unavailable' });

/** Whether the guard cleared the tail. A guard that is not installed, fails or flags it reads as not cleared. */
async function tailPassesScreen(premise) {
  const { runModelAbuseScan } = await import('../modelAbuseGuard.js');
  const screening = await runModelAbuseScan({ content: premise, timeoutMs: FAILURE_CLASS_DEADLINE_MS });
  return screening?.ok === true && screening.safe === true;
}

/** Shadow: screen, then score and count. Changes nothing and never rejects. */
async function measureFailureClass(premise) {
  if (!await tailPassesScreen(premise).catch(() => false)) return;
  await measureOwnTextDecision({ decisionId: AGENT_FAILURE_CLASS_DECISION_ID, premise, chatValue: RULE_FAILURE_CLASS, labelled: false });
}

/** Prefer: the acting verdict for a screened tail, or null when the tail was not cleared. Never rejects. */
async function askFailureClass(premise) {
  if (!await tailPassesScreen(premise).catch(() => false)) return null;
  const acting = await askOwnTextDecision({ decisionId: AGENT_FAILURE_CLASS_DECISION_ID, premise });
  // Not awaited: a count changes no outcome, and the callee owns its rejections.
  void measureOwnTextDecision({ decisionId: AGENT_FAILURE_CLASS_DECISION_ID, premise, acting, chatValue: RULE_FAILURE_CLASS, labelled: false });
  return acting;
}

/** `promise`'s result, or no answer once `ms` has passed. The work behind a late promise is left to finish. */
function withinDeadline(promise, ms) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(NO_ANSWER), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * `analyzeAgentFailure`, then the classifier on its `unknown` residue. Same
 * arguments (`options` is passed through as given) and the same analysis shape;
 * a rule-named failure, a private security assessment and a disabled decision
 * return the rules' analysis without any engine or guard being asked.
 *
 * A `prefer` verdict adds `failureClass` and the handling flags of
 * `FAILURE_CLASS_HANDLING`.
 */
export async function analyzeAgentFailureOnResidue(output, task, model, ...analyzerOptions) {
  const analysis = analyzeAgentFailure(output, task, model, ...analyzerOptions);
  // A private assessment's transcript stays in its local report.
  if (!isRuleResidue(analysis) || isPrivateSecurityTask(task)) return analysis;
  const mode = await resolveOwnTextMode(AGENT_FAILURE_CLASS_DECISION_ID);
  if (mode === 'disabled') return analysis;
  const premise = failureAnalysisTail(output, analyzerOptions[0], FAILURE_CLASS_TAIL_CHARS);
  if (!premise.trim()) return analysis;
  if (mode !== 'prefer') {
    // Not awaited: a shadow count must not hold up finalization behind a guard scan and a model load.
    void measureFailureClass(premise);
    return analysis;
  }
  const acting = await withinDeadline(askFailureClass(premise).catch(() => NO_ANSWER), FAILURE_CLASS_DEADLINE_MS);
  const handling = acting?.kind === 'decided' && Object.hasOwn(FAILURE_CLASS_HANDLING, acting.value)
    ? FAILURE_CLASS_HANDLING[acting.value] : null;
  if (!handling) return analysis;
  emitLog('info', `🧭 Task ${task?.id || 'unknown'}: unrecognized failure read as ${acting.value} by the decision classifier (${acting.engine}); the task is blocked instead of retried`, {
    taskId: task?.id, failureClass: acting.value, engine: acting.engine,
  });
  return { ...analysis, ...handling, failureClass: acting.value };
}
