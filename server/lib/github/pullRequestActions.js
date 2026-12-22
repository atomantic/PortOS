// Shared by the app PR list, GitHub inbox and notification automation rules.
export const PULL_REQUEST_ACTION_LABELS = Object.freeze({
  'do-review': 'Do:Review',
  'untrusted-review': 'Untrusted:Review',
  merge: 'Merge',
});

// The reason an automatic pull-request run stores (evidence.pullRequestAttempt.reason). Only the
// code is stored, never GitHub text. The inbox labels every one (client githubTriageLabels.js).
export const PULL_REQUEST_ATTEMPT_CODES = Object.freeze({
  ACTION_REFUSED: 'GITHUB_PR_ACTION_REFUSED', // general refusal; rows saved before the specific codes
  ACTION_FAILED: 'GITHUB_PR_ACTION_FAILED', // an error with no code of its own
  NO_TARGET: 'GITHUB_PR_NO_TARGET',
  TARGET_CHANGED: 'GITHUB_PR_TARGET_CHANGED',
  NOT_ACTIONABLE: 'GITHUB_PR_NOT_ACTIONABLE',
  RULE_CHANGED: 'GITHUB_PR_RULE_CHANGED',
  UNAVAILABLE: 'GITHUB_PR_UNAVAILABLE',
  NOT_READY: 'GITHUB_PR_NOT_READY',
  NOT_DEPENDABOT: 'GITHUB_PR_NOT_DEPENDABOT',
  CANNOT_MERGE: 'GITHUB_PR_CANNOT_MERGE',
  UNTRUSTED_AUTHOR: 'GITHUB_PR_UNTRUSTED_AUTHOR',
  MERGE_FAILED: 'GITHUB_PR_MERGE_FAILED',
  MERGE_UNCONFIRMED: 'GITHUB_PR_MERGE_UNCONFIRMED',
  NOT_OPEN: 'GITHUB_PR_NOT_OPEN',
  REVIEW_NOT_ALLOWED: 'GITHUB_PR_REVIEW_NOT_ALLOWED',
  OUTSIDE_DISCUSSION: 'GITHUB_PR_OUTSIDE_DISCUSSION',
  REVIEW_NOT_QUEUED: 'GITHUB_PR_REVIEW_NOT_QUEUED',
  NO_MANAGED_APP: 'GITHUB_PR_NO_MANAGED_APP',
});

export const PULL_REQUEST_RULE_KINDS = Object.freeze(['dependabot-pr', 'pull-request', 'own-pr', 'review-request']);
export const PULL_REQUEST_ACTIONS = Object.freeze(Object.keys(PULL_REQUEST_ACTION_LABELS));
export const isPullRequestAgentAction = action => action === 'do-review' || action === 'untrusted-review';
