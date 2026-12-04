/**
 * Goal-fidelity false-positive report — stamp the run, queue nothing.
 *
 * When the follow-up investigator (`goalFidelityFollowUp.js`) finds the objective WAS
 * delivered, it reports the finding as overturned. The report only marks the judged run(s)
 * `goalFidelity.overturned` so the agent card shows it and the finding is not investigated
 * twice (`overturnedInvestigatedFinding`). It never queues a task (#21612): a calibration
 * loop that edited the reviewer's rubric per overturned finding did not make it more
 * accurate. `lib/goalFidelityCalibration.js` owns the gap vocabulary and the report block.
 *
 * Nothing here can fail a run or request beyond its own result.
 */

import { getAgentsWithArchive } from './cos/cosAgentHistory.js';
import { updateAgent } from './cos/cosAgentLifecycle.js';
import { getAgentDir, loadAgentIndex, writeArchivedAgentMetadata } from './cos/cosAgentIndex.js';
import { isPlainObject } from '../lib/objects.js';
import {
  GOAL_FIDELITY_CONTEXT_GAPS,
  goalFidelityReportIsSubstantive,
  normalizeGoalFidelityContextGap,
} from '../lib/goalFidelityCalibration.js';

/**
 * Record an overturned goal-fidelity finding on the runs it judged.
 *
 * @param {Object} args
 * @param {string} args.gap - which context the reviewer was missing
 *   (`GOAL_FIDELITY_CONTEXT_GAPS`); an unrecognized value normalizes to `other`. The one
 *   refusal is no recognized gap AND no filled-in prose (the unrun template).
 * @param {string} [args.detail] - the investigator's diagnosis, free text.
 * @param {string} [args.evidence] - what proves the objective was delivered.
 * @param {string} [args.taskId] - the task whose runs were misjudged.
 * @returns {Promise<{stamped: boolean, gap: string, runs: number, failed?: number, reason?: string}>}
 */
export async function reportGoalFidelityFalsePositive({ gap, detail, evidence, taskId } = {}) {
  const resolvedGap = normalizeGoalFidelityContextGap(gap);
  // The report block hands the agent a `curl` full of `<…>` placeholders; running it
  // verbatim would stamp an `other` overturn whose diagnosis is the template. Refused
  // with an actionable reason rather than 400'd, since the caller is an agent.
  if (!goalFidelityReportIsSubstantive({ gap, detail, evidence })) {
    return report({
      stamped: false,
      gap: resolvedGap,
      runs: 0,
      reason: `the report was still the unfilled template — send a gap from ${GOAL_FIDELITY_CONTEXT_GAPS.join('/')}, and say in 'detail' what the reviewer could not see`,
    });
  }
  if (!taskId) {
    return report({ stamped: false, gap: resolvedGap, runs: 0, reason: 'the report named no task, so there is no run to mark' });
  }
  const { runs, failed, lookupFailed } = await stampOverturnedRuns(taskId, resolvedGap);
  if (runs) return report({ stamped: true, gap: resolvedGap, runs, ...(failed ? { failed } : {}) });
  const reason = lookupFailed
    ? `the runs of task ${taskId} could not be read, so nothing was marked`
    : failed
      ? `${failed} run(s) of task ${taskId} carry a finding but could not be marked`
      : `no retained run of task ${taskId} carries a fix-first or rethink verdict`;
  return report({ stamped: false, gap: resolvedGap, runs: 0, ...(failed ? { failed } : {}), reason });
}

/**
 * Mark every retained run (live or archived) for the reported task without rewriting the
 * reviewer's verdict. Best-effort per run: a stale record must not fail the report.
 * @returns {Promise<{runs: number, failed: number, lookupFailed: boolean}>}
 */
async function stampOverturnedRuns(taskId, gap) {
  let lookupFailed = false;
  const agents = await getAgentsWithArchive({ taskIds: [taskId] }).catch((err) => {
    console.error(`❌ goal-fidelity report: could not resolve runs for ${taskId}: ${err.message}`);
    lookupFailed = true;
    return [];
  });
  const matches = agents.filter(agent => ['fix-first', 'rethink'].includes(agent.result?.goalFidelity?.verdict));
  if (!matches.length) return { runs: 0, failed: 0, lookupFailed };
  const at = new Date().toISOString();
  const stamp = (agent) => {
    const result = isPlainObject(agent.result) ? agent.result : {};
    const goalFidelity = isPlainObject(result.goalFidelity) ? result.goalFidelity : {};
    return { ...result, goalFidelity: { ...goalFidelity, overturned: { gap, at } } };
  };
  const results = await Promise.all(matches.map(async (agent) => {
    // `updateAgent` returns null for a run that already left live state; it mirrors a
    // live update into the archive itself, so only the archive-only case writes here.
    const live = await updateAgent(agent.id, { result: stamp(agent) });
    if (live) return true;
    // Resolved only for an archive-only run, inside the per-run error boundary, so an
    // unreadable index cannot stop live runs from being stamped.
    const date = (await loadAgentIndex()).get(agent.id);
    if (!date) return false;
    await writeArchivedAgentMetadata(getAgentDir(agent.id, date), { ...agent, result: stamp(agent) });
    return true;
  }).map(p => p.catch((err) => {
    console.error(`❌ goal-fidelity report: could not stamp a run of ${taskId}: ${err.message}`);
    return false;
  })));
  const runs = results.filter(Boolean).length;
  return { runs, failed: results.length - runs, lookupFailed };
}

/** Log what happened, then hand the result back unchanged. Counts only: the prose is untrusted. */
function report(result) {
  console.log(`${result.stamped ? '🎯' : '⚠️'} Goal-fidelity false-positive report (${result.gap}): ${result.stamped ? `${result.runs} run(s) marked overturned` : `not recorded (${result.reason})`}`);
  return result;
}
