/**
 * The decision-classifier gate in front of the agent memory-extraction chat call: one skip check and one agreement measurement per completed agent run.
 *
 *     createMemoryExtractionGate({ agentId, description, output, summary })
 *       .skips()            → true only for a decided `skip` in `prefer` mode
 *       .measure(produced)  → compares the verdict with what extraction stored
 *
 * The mode, the scoring call and the counters are the shared own-text rung
 * (`services/ownTextDecisions.js`). This module adds what is particular to
 * extraction: the premise, the one verdict a run holds, and the log lines.
 *
 * WHAT THE GATE MAY DO. It can avoid one chat call, and nothing else. It never
 * stores, edits or deletes a memory, and no verdict of it authorizes anything.
 * Every non-answer (feature off, mode disabled, no ready engine, an abstention,
 * a fault, a task description too long to send whole) leaves extraction running
 * exactly as it did before the gate existed.
 *
 * THE COSTLY MISTAKE IS `skip`. A skipped extraction is never revisited, so a
 * wrong `skip` loses a memory for good, while a wrong `extract` costs one chat
 * call. `skip` therefore has to clear the wide per-option floor in
 * `lib/jevDecisions.js`, the mode ships as `shadow`, and acting on `skip` takes
 * the operator's `prefer`.
 *
 * WHOSE MEMORIES. This path forms the install's memories about its user from
 * finished Chief of Staff agent runs. A Persistent Mind forms its own memories
 * in `services/persistent/persistentMindContext.js` and never reaches the
 * extractor, so the gate cannot decline a memory on a mind's behalf.
 *
 * Both methods are lazy and neither rejects: a run whose extraction never
 * reaches the chat call reads no setting and asks no engine.
 */

import { askOwnTextDecision, measureOwnTextDecision, resolveOwnTextMode } from '../ownTextDecisions.js';

const DECISION_ID = 'memory-worth-extracting';

/**
 * The premise bound. It is Laya-MLX's premise cap, so either engine can be asked,
 * and Jev needs most of its request timeout to score a premise this long.
 */
export const MEMORY_GATE_PREMISE_MAX_CHARS = 12_000;

/** The task description's share of the premise. A longer description is not cut: the gate is not asked. */
export const MEMORY_GATE_DESCRIPTION_MAX_CHARS = 4_000;

/** The `skipped` reason on a classification and an extraction the gate avoided. */
export const MEMORY_GATE_SKIPPED = 'classifier-gate';

let loggedUnassigned = false;
const recordSkip = async (reason, detail) => {
  const { recordJevSkip } = await import('../jevRouter.js');
  await recordJevSkip(DECISION_ID, reason, detail);
};
const CLOSED = Object.freeze({ mode: 'disabled', premise: '' });

/** The last `max` UTF-16 units of `text`, never starting on the second half of a surrogate pair. */
function tailChars(text, max) {
  if (text.length <= max) return text;
  const tail = text.slice(-max);
  const first = tail.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? tail.slice(1) : tail;
}

/**
 * What the classifier reads: the task description, then the agent's own closing
 * report when the run left one, else the end of its output. Never the whole
 * transcript. Callers must not log it.
 *
 * The description comes first and whole. It is where a user states a standing
 * rule ("from now on, never ..."), and a report of the same run can read as
 * routine, so a premise without it would skip exactly the run that must be
 * extracted. Only the report is cut to fit, from its start. Returns null when
 * the gate must not be asked: the description is over its share, or there is no
 * report text.
 */
export function memoryGatePremise({ description = null, summary = null, output = '' } = {}) {
  const task = typeof description === 'string' ? description.trim() : '';
  if (task.length > MEMORY_GATE_DESCRIPTION_MAX_CHARS) return null;
  const closing = typeof summary === 'string' ? summary.trim() : '';
  const head = `${task ? `Task description:\n${task}\n\n` : ''}Agent report:\n`;
  const report = tailChars(closing || (typeof output === 'string' ? output : ''), MEMORY_GATE_PREMISE_MAX_CHARS - head.length).trim();
  return report ? `${head}${report}` : null;
}

/**
 * The gate for one completed agent run.
 *
 * `description` is the task's description. `summary` is the agent's closing
 * report, or a function that resolves it. It is read at most once, and only
 * when an engine is about to be asked.
 */
export function createMemoryExtractionGate({ agentId, description = null, output, summary = null } = {}) {
  let opening = null;
  let acting = null;

  // A report that cannot be read leaves the end of the output as the premise.
  const readSummary = async () => (typeof summary === 'function' ? summary() : summary);
  const open = () => (opening ??= (async () => {
    const mode = await resolveOwnTextMode(DECISION_ID);
    if (mode === 'disabled') return CLOSED;
    const premise = memoryGatePremise({ description, summary: await readSummary().catch(() => null), output });
    if (premise) return { mode, premise };
    if (typeof description === 'string' && description.trim().length > MEMORY_GATE_DESCRIPTION_MAX_CHARS) {
      await recordSkip('input-over-limit');
    }
    return CLOSED;
  })().catch(() => CLOSED));

  async function skips() {
    const { mode, premise } = await open();
    if (mode !== 'prefer') return false;
    acting = await askOwnTextDecision({ decisionId: DECISION_ID, premise });
    if (acting.kind !== 'decided' || acting.value !== 'skip') return false;
    // Counted and not compared: the chat model is never asked about this run.
    await measureOwnTextDecision({ decisionId: DECISION_ID, premise, acting });
    console.log(`🧠 Memory extraction skipped for agent ${agentId}: the decision classifier (${acting.engine}) found only a routine report`);
    return true;
  }

  async function noChatAnswer(reason) {
    // A prefer pass can already have asked the engine. Never score again
    // without a label, and never double count a closed gate.
    if (acting) {
      const { decisionObservation } = await import('../../lib/decisionAgreement.js');
      const { recordJevObservations } = await import('../jevRouter.js');
      await recordJevObservations(decisionObservation(DECISION_ID, acting));
      return;
    }
    if (opening && (await opening).mode === 'disabled') return;
    if (reason === 'classifier-unassigned' && !loggedUnassigned) {
      loggedUnassigned = true;
      console.log('🧠 Memory gate has no chat answer to compare because no memory classifier is assigned');
    }
    await recordSkip(reason === 'output-over-limit' ? 'input-over-limit' : 'no-chat-answer', reason);
  }

  async function measure(produced) {
    const { mode, premise } = await open();
    if (mode === 'disabled') return;
    const verdict = await measureOwnTextDecision({ decisionId: DECISION_ID, premise, acting, chatValue: produced ? 'extract' : 'skip' });
    // The one disagreement that would have lost a memory. The agreement rate
    // cannot show it: most runs store nothing, so `skip` agrees most of the time.
    if (produced && verdict?.kind === 'decided' && verdict.value === 'skip') {
      console.log(`🧠 Memory gate: the decision classifier (${verdict.engine}) read agent ${agentId}'s report as routine, and its extraction stored a memory`);
    }
  }

  return {
    /**
     * Whether the extraction chat call should not be made. Call it once,
     * directly before that call. A fault answers false: extract.
     */
    skips: () => skips().catch(() => false),
    noChatAnswer: reason => noChatAnswer(reason).catch(() => {}),

    /**
     * Compare the verdict with the extraction that ran. `produced` is whether
     * that extraction stored a memory, active or awaiting approval: stored
     * counts as the chat answer `extract`, nothing stored as `skip`.
     *
     * `shadow` asks the classifier only here, after the chat model answered. In
     * `prefer` the verdict `skips()` already has is reused.
     */
    measure: (produced) => measure(produced).catch(() => {}),
  };
}
