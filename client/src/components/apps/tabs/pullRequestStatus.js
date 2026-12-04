// Forge-neutral PR/MR status summaries ({ label, tone, icon? }) shared by the
// per-app PRs / MRs tab and the cross-app Pull Requests page, so both read the
// same checks/review/mergeability verdict from one table.
import { CheckCircle2, RefreshCw, ShieldAlert } from '../../icons';

const PASSING_CHECKS = new Set(['SUCCESS', 'PASSED', 'NEUTRAL', 'SKIPPED', 'COMPLETED']);
const FAILING_CHECKS = new Set(['FAILURE', 'FAILED', 'ERROR', 'CANCELLED', 'CANCELED', 'TIMED_OUT', 'ACTION_REQUIRED']);

export function checkSummary(pullRequest) {
  const checks = Array.isArray(pullRequest.checks) ? pullRequest.checks : [];
  if (checks.some(check => FAILING_CHECKS.has(String(check.status || '').toUpperCase()))) {
    return { label: 'Checks failing', tone: 'error', icon: ShieldAlert };
  }
  if (!checks.length || checks.some(check => !PASSING_CHECKS.has(String(check.status || '').toUpperCase()))) {
    return { label: checks.length ? 'Checks pending' : 'Checks pending · none reported', tone: 'warning', icon: RefreshCw };
  }
  return { label: 'Checks passing', tone: 'success', icon: CheckCircle2 };
}

export function reviewSummary(pullRequest) {
  switch (String(pullRequest.reviewDecision || '').toUpperCase()) {
    case 'APPROVED':
      return { label: 'Approved', tone: 'success' };
    case 'CHANGES_REQUESTED':
      return { label: 'Changes requested', tone: 'error' };
    case 'REVIEW_REQUIRED':
      return { label: 'Review required', tone: 'warning' };
    default:
      return { label: 'Review pending', tone: 'muted' };
  }
}

export function mergeSummary(pullRequest) {
  const status = String(pullRequest.mergeStateStatus || pullRequest.mergeable || '').toUpperCase();
  if (['CLEAN', 'MERGEABLE', 'CAN_BE_MERGED'].includes(status)) {
    return { label: 'Mergeable', tone: 'success' };
  }
  if (['DIRTY', 'CONFLICTING', 'CANNOT_BE_MERGED'].includes(status)) {
    return { label: 'Conflicts', tone: 'error' };
  }
  if (['BLOCKED', 'CANNOT_BE_MERGED_RESTRICTED'].includes(status)) {
    return { label: 'Merge blocked', tone: 'warning' };
  }
  if (status === 'BEHIND') return { label: 'Behind base', tone: 'warning' };
  return { label: 'Mergeability pending', tone: 'muted' };
}
