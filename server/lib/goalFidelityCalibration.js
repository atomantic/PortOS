/**
 * Goal-fidelity false-positive REPORT contract — pure.
 *
 * `goalFidelity.js` owns the verdict, `goalFidelityFollowUp.js` owns what happens when the verdict
 * found a problem. This module owns the vocabulary and prompt block for the case where the follow-up
 * investigator concluded **the goal WAS met — the detector was wrong**. The report only stamps the
 * judged run as overturned (`services/goalFidelityCalibration.js`); it queues nothing (#21612).
 *
 * NEARLY CLOSURE-FREE by design: the only import is the zero-import leaf `agentApiToken.js`. The
 * `curl` block takes its API base as an ARGUMENT rather than importing `networkExposure.js`, which
 * would drag seven modules (TLS cert metadata, Tailscale state) behind a constant.
 *
 * The vocabulary is enforced HERE only: `normalizeGoalFidelityContextGap` is the single gate, and
 * the report route takes a bounded string rather than this enum. A near-miss gap name folds to
 * `other` with the diagnosis intact instead of 400'ing an expensive report away, and importing this
 * module from `cosValidation.js` (statically reached by most server suites) would blow the
 * tree-wide import budget (`lib/importScoping.test.js`; server/AGENTS.md "Import scoping").
 */

import { agentApiAuthNote, agentApiCurl } from './agent/agentApiToken.js';
import { trimTo } from './textUtils.js';

/**
 * What the reviewer was missing, as a closed vocabulary.
 *
 * Closed rather than free text because the vocabulary IS the dedup key: the same blind spot in
 * different prose would file two tasks for one fix. Each value names a distinct place the context
 * assembly can fail.
 *
 * - `truncated-diff`          — change larger than `MAX_FIDELITY_DIFF_CHARS`; the reviewer judged a fragment.
 * - `truncated-objective`     — objective over `MAX_OBJECTIVE_CHARS`; a delivered requirement fell off the end.
 * - `objective-omits-context` — objective pointed OUT of itself (issue body, linked plan, prior decision)
 *                               and the reviewer never received it.
 * - `work-outside-diff`       — delivery real but invisible in the run-window diff (already on base,
 *                               sibling branch, generated or git-ignored artifact, pure deletion).
 * - `execution-step-misread`  — reviewer demanded process (claim, PR, merge) as code in the diff.
 * - `rubric-gap`              — the rubric misjudged a legitimate shape (supporting change read as
 *                               `unrequested`, real verification read as absent).
 * - `other`                   — none of the above; the investigator's prose carries the diagnosis.
 */
export const GOAL_FIDELITY_CONTEXT_GAPS = Object.freeze([
  'truncated-diff',
  'truncated-objective',
  'objective-omits-context',
  'work-outside-diff',
  'execution-step-misread',
  'rubric-gap',
  'other',
]);

/** The gap a report gets when it named none, or named one we do not know. */
export const DEFAULT_GOAL_FIDELITY_CONTEXT_GAP = 'other';

/** One reported gap, validated. Anything unknown becomes `other` rather than being dropped. */
export function normalizeGoalFidelityContextGap(value) {
  return GOAL_FIDELITY_CONTEXT_GAPS.includes(value) ? value : DEFAULT_GOAL_FIDELITY_CONTEXT_GAP;
}

/**
 * Bound on the investigator's free text. This is the EFFECTIVE limit, deliberately below the
 * report schema's caps so an over-long field is trimmed, not 400'd.
 */
export const GOAL_FIDELITY_CALIBRATION_FREE_TEXT_CHARS = 4_000;

/**
 * Is this value still the `<…>` placeholder the report block handed the agent?
 *
 * An agent that runs the block's `curl` unchanged sends the template literals, which would read as
 * a real diagnosis. Shape-matched rather than compared to the template strings so rewording the
 * block cannot silently stop detecting it.
 */
const isPlaceholder = (text) => /^<[^>]*>$/.test(String(text ?? '').trim());

/** One reported free-text field, or `''` when it is absent or still the template. */
export const reportedField = (text) => {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  return !trimmed || isPlaceholder(trimmed) ? '' : trimTo(trimmed, GOAL_FIDELITY_CALIBRATION_FREE_TEXT_CHARS);
};

/**
 * False only for the wholly-unfilled template (no recognized gap AND no usable detail or evidence);
 * a named gap alone still points at a file, so partial reports queue.
 */
export function goalFidelityReportIsSubstantive({ gap, detail, evidence } = {}) {
  return GOAL_FIDELITY_CONTEXT_GAPS.includes(gap)
    || Boolean(reportedField(detail))
    || Boolean(reportedField(evidence));
}

/**
 * The path the prompt tells an agent to POST to — absolute, since the agent
 * types it into a `curl`.
 *
 * The route declares its path relative to the `/api/cos` mount, so they cannot be one literal;
 * the block test and the route test both pin this string.
 */
export const GOAL_FIDELITY_FALSE_POSITIVE_PATH = '/api/cos/goal-fidelity/false-positive';

/**
 * The block appended to a follow-up task telling the investigator how to report
 * an overturned finding.
 *
 * Lives beside the vocabulary it names so the enum agents pick from and the one the server
 * normalizes against cannot drift. `apiBase` is an ARGUMENT because resolving it is I/O
 * (`localApiBaseUrl`) owned by the caller.
 */
export function buildGoalFidelityFalsePositiveReportBlock({ apiBase, findingFingerprint, taskId } = {}) {
  const payload = JSON.stringify({
    gap: `<one of: ${GOAL_FIDELITY_CONTEXT_GAPS.join(' | ')}>`,
    detail: '<what the reviewer could not see, in one or two sentences>',
    evidence: '<file:line, commit, or PR that shows the objective WAS delivered>',
    ...(findingFingerprint ? { fingerprint: findingFingerprint } : {}),
    ...(taskId ? { taskId } : {}),
  });
  return [
    '## First: is the finding actually right?',
    'Check the objective against what shipped BEFORE changing anything. A goal-fidelity verdict is one local model\'s reading of a diff it saw without the repository, and it is wrong often enough that "reconcile it" is the wrong first move. If the objective was in fact delivered, do NOT ship a reconciliation — there is nothing to reconcile, and a change made to satisfy a false finding is a regression.',
    '',
    'Report the overturned finding instead, so the blind spot that produced it gets fixed rather than re-encountered:',
    '',
    '```bash',
    agentApiCurl({ apiBase, path: GOAL_FIDELITY_FALSE_POSITIVE_PATH, payload }),
    '```',
    '',
    agentApiAuthNote(),
    '',
    '`gap` is what the REVIEWER could not see, not what you did about it, so pick the one that names the missing context. The report marks the finding overturned on the run; it queues no task. After reporting, complete any tracked issue resolution required by the investigation before finishing. Say in your summary that the finding was overturned and that you reported it, and ship nothing else.',
  ].join('\n');
}
