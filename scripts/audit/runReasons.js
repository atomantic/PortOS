/**
 * Map the free text and codes on a run record to fixed labels. Run records hold private task, app and repository
 * names, so every function here returns a string defined in code, never one copied from the record.
 */
import { ERROR_PATTERNS } from '../../server/lib/agent/agentErrorPatterns.js';

// Categories the server assigns outside `ERROR_PATTERNS`.
const ERROR_CATEGORIES = new Set([
  ...ERROR_PATTERNS.map(pattern => pattern.category),
  'actionable', 'api-error', 'close-handler-error', 'connection', 'content-refusal', 'disk', 'error', 'exception',
  'failure', 'fatal', 'file-descriptors', 'forge-unreachable', 'github-inbox-account-unavailable',
  'github-inbox-outside-content', 'hook-error', 'interrupted', 'issue-trailer-missing', 'max-retries', 'no-changes',
  'not-found', 'permission', 'plan-question', 'pr-disposition', 'pr-missing', 'processes', 'runner-error',
  'runner-isolated', 'startup-failure', 'stitch-evaluation-interrupted', 'stitch-evaluation-preparation-unavailable',
  'timeout', 'unknown', 'unparseable-response', 'user-terminated', 'worktree-failed',
  // A run's own blocked or incomplete report, and the reasons output hooks reject one for.
  'task-blocked', 'task-incomplete', 'stage-produced-no-output', 'private-security-evidence-outside-snapshot',
  'private-security-report-missing-or-invalid',
]);

const CLAIM_DISPOSITIONS = new Set([
  'ci-recovered', 'delivered', 'not-planned', 'operator-blocked', 'operator-closed', 'queue-exhausted',
]);

const CLAIM_REASONS = new Set([
  'block-authority-unverified', 'checkout-has-undelivered-work', 'checkout-unavailable', 'claim-queue-actionable',
  'claim-queue-incomplete', 'claim-queue-ownership-unverified', 'closure-authority-unverified',
  'closure-reason-unverified', 'closure-unavailable', 'default-branch-unavailable', 'issue-not-closed-or-mismatched',
  'main-health-ci-run-unverified', 'main-health-ci-tier-unverified', 'main-health-closure-unverified',
  'main-health-incident-unverified', 'main-health-run-unverified', 'merged-delivery-unavailable',
  'merged-delivery-unverified', 'repository-binding-unverified', 'repository-mismatch', 'task-binding-unverified',
  'tracker-unavailable', 'tracker-unsupported',
]);

// First match wins. The server's own reason sentences come first: a report appended to one must not relabel it.
const REASON_CAUSES = [
  ['delivery checks did not pass', /^delivery checks did not pass/],
  ['no-action report not verified', /^the reported no-action-needed result was not verified/],
  ['run stopped while holding claim branches', /stopped unexpectedly while it held this task's claim branches/],
  ['shared checkout not verified clean', /could not verify that the assigned shared checkout is clean/],
  ['commit count unavailable', /^run-window git commit count unavailable/],
  ['runtime verification not established', /^runtime verification completion was not established/],
  ['local suite did not finish',
    /\bsuite\b[^.]{0,60}\b(?:did not|didn't|never|not) (?:finish|complete)|\bsuite\b[^.]{0,40}\btim(?:ed|es|ing) out|\b(?:required|full|local)\b[^.]{0,40}\btests?\b[^.]{0,30}\btimed out/],
  ['permission refused',
    /\bpermission\b[^.]{0,40}\b(?:denied|refused|prompt)|\b(?:denied|refused)\b[^.]{0,30}\bpermission|\bnot permitted to\b/],
  ['no hosted runner',
    /\bno (?:hosted |github(?:-hosted)? )?runners?\b|\b(?:never|not) (?:been )?acquired?\b[^.]{0,30}\brunners?\b|\bqueued\b[^.]{0,30}\brunners?\b|\b(?:hosted|github-hosted) runners?\b[^.]{0,60}\b(?:unavailable|not (?:available|assigned|acquired)|never|queued)/],
  ['needs the owner',
    /\b(?:needs?|requires?|awaiting|waiting (?:on|for))\b[^.]{0,40}\b(?:owner|operator|human|user)\b|\b(?:owner|operator|human)\b[^.]{0,30}\b(?:decision|approval|must)\b|\bneeds-input\b/],
  ['waiting for another issue',
    /\b(?:blocked (?:on|by)|waiting (?:on|for)|depends on)\b[^.]{0,30}(?:#\d+|\b(?:another|sibling|prerequisite|unmerged)\b)/],
];

/** Known cause of a run's reason text, `other` for anything else, or `none` when the record gives no reason. */
export function reasonCause(text) {
  if (typeof text !== 'string' || !text.trim()) return 'none';
  const lower = text.trim().toLowerCase();
  return REASON_CAUSES.find(([, pattern]) => pattern.test(lower))?.[0] ?? 'other';
}

export function errorCategory(value) {
  if (!value) return 'none';
  return ERROR_CATEGORIES.has(value) ? value : 'other';
}

export function claimCheck(check) {
  if (!check) return 'none';
  if (check.status === 'verified') {
    return `verified: ${CLAIM_DISPOSITIONS.has(check.disposition) ? check.disposition : 'other'}`;
  }
  if (check.status === 'unverified') return `unverified: ${CLAIM_REASONS.has(check.reason) ? check.reason : 'other'}`;
  return 'other';
}
