import { REVIEW_UNAVAILABLE_REPORTING_NOTE } from '../../../lib/reviewerConfig.js';
import { shellQuote } from '../../../lib/shellQuote.js';
import { LOCAL_REVIEW_LIFECYCLE_SCRIPT, LOCAL_REVIEW_LIFECYCLE_GUIDE } from '../../../lib/localReviewBridge.js';

export function remoteReviewBaseRef(baseBranch) {
  if (typeof baseBranch !== 'string' || !baseBranch || baseBranch === '<base-branch>') return 'origin/HEAD';
  if (baseBranch.startsWith('origin/') || baseBranch.startsWith('refs/remotes/origin/')) return baseBranch;
  return `origin/${baseBranch}`;
}

export function localReviewBlockedMergeGuard(handoff = 'follow the enclosing completion handoff without claiming a merge') {
  return `**Required local-review merge gate:** Read \`${LOCAL_REVIEW_LIFECYCLE_GUIDE}\` and run \`node ${shellQuote(LOCAL_REVIEW_LIFECYCLE_SCRIPT)} check '' "$PR_URL"\`; require readable JSON. A recorded \`LOCAL_OVERALL_STATUS=review-blocked\` or unresolved accepted finding still blocks merge: leave it open and ${handoff}. ${REVIEW_UNAVAILABLE_REPORTING_NOTE} Otherwise require \`reusable:true\` with clean/partial receipt and saved phase state; legacyPublished:true reports unavailable historical evidence and continues hosted gates without fabricating local review. Mismatching/unreadable evidence blocks. Preserve the historical reviewed head; feedback or CI commits do not restart a completed local phase.`;
}
