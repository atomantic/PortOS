/**
 * Stage keys and settlement rules for the persisted agent completion cleanup receipt.
 */

export const COMPLETION_RECEIPT_VERSION = 1;

export const COMPLETION_STAGE = Object.freeze({
  AUDIT_TASK: 'auditTask',
  SENTINEL: 'sentinel',
  UPSTREAM_CLAIM: 'upstreamClaim',
  JIRA: 'jira',
  NOTIFICATION: 'notification',
  PIPELINE: 'pipeline',
  CREATIVE: 'creative',
  WORKTREE: 'worktree',
  REPORT: 'report',
});

export const CHECKOUT_CAPTURE_PENDING = 'checkout-capture-pending';

/** A stage held for its checkout runs again on replay. Older versions also wrote the retirement hold. */
export function isRepositoryHold(reason) {
  return reason === CHECKOUT_CAPTURE_PENDING || reason === 'checkout-retirement-pending';
}

export function completionCleanupSettled(status) {
  return ['completed', 'failed', 'abandoned', 'unresolved'].includes(status);
}

/** The branches a run worked on, claimed or its own. */
export const deliveredBranches = ({ claimBranches, worktreeBranch } = {}) =>
  [...new Set([...(claimBranches || []), worktreeBranch].filter(Boolean))];
