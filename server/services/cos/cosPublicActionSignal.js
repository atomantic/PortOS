/**
 * A measured-only second reading, by the decision-classifier rung, of whether a generated CoS task acts in public as the user.
 *
 * The approval gate holds a task whose type the safety-kind keyword signatures
 * (`taskLearning/safetyKind.js`) read as a public post, an outbound message or
 * public media publication. When they find none of those, the
 * `task-acts-in-public` decision is asked the same question about the task
 * type's own prompt, and the answer is counted against the keywords' `internal`.
 * The counters then say how often a classifier would have flagged a task the
 * keywords passed.
 *
 * NOTHING HERE CAN HOLD A TASK. `observePublicActionSignal` resolves to nothing,
 * the decision has no stored mode, and no caller receives a verdict: whether the
 * signal should ever hold a task is a later decision made from the counts.
 *
 * The premise is the task type's stored or shipped prompt, read before any run
 * data is added to it, so it is the operator's own text and needs no Prompt
 * Guard screen. It goes to the local engine and nowhere else.
 *
 * It runs only while a task is being generated, on the schedule or the Run Now
 * click that generated it.
 */

import { measureOwnTextDecision, resolveOwnTextMode } from '../ownTextDecisions.js';

export const PUBLIC_ACTION_DECISION_ID = 'task-acts-in-public';

/** The head of the prompt the classifier reads. A task prompt says what the task does before its procedure. */
export const PUBLIC_ACTION_PROMPT_CHARS = 8000;

/**
 * What the keyword signatures said by matching nothing: the value every verdict is compared with. The same for every
 * premise, so it is never kept as a label (`labelled: false`).
 */
const KEYWORD_ANSWER = 'internal';

/**
 * Count one generated task whose type the keyword signatures passed. `taskType`
 * is the schedule's type name (`metadata.analysisType`), `taskTypeKey` the
 * learning key the signatures read. Never rejects and resolves to nothing.
 */
export function observePublicActionSignal(input) {
  return measurePublicActionSignal(input).catch((error) => {
    console.error(`❌ Public-action signal could not be measured: ${error.message}`);
  });
}

async function measurePublicActionSignal({ taskTypeKey, taskType } = {}) {
  if (typeof taskType !== 'string' || !taskType) return;
  if (await resolveOwnTextMode(PUBLIC_ACTION_DECISION_ID) === 'disabled') return;
  const { getTaskPromptTemplate } = await import('../taskPromptService.js');
  const prompt = await getTaskPromptTemplate(taskType);
  if (typeof prompt !== 'string' || !prompt.trim()) return;
  const premise = `Task type: ${taskTypeKey || taskType}\n\n${prompt.slice(0, PUBLIC_ACTION_PROMPT_CHARS)}`;
  // Not awaited: the count changes nothing, and this is where a model may load. The callee owns its rejections.
  void measureOwnTextDecision({ decisionId: PUBLIC_ACTION_DECISION_ID, premise, chatValue: KEYWORD_ANSWER, labelled: false });
}
