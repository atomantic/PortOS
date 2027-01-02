/**
 * Pure classification, filtering, search, and sorting helpers for cross-app git checkouts.
 */

import { deriveGitCheckoutFlags } from '../tabs/git/gitCheckoutActions.js';
import { deriveRepositoryUpdateState, describeRepositorySourceStatus } from '../tabs/repositorySourceStatus.js';

export const CHECKOUT_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'attention', label: 'Needs attention' },
  { id: 'dirty', label: 'Dirty' },
  { id: 'updates', label: 'Updates' },
  { id: 'ahead', label: 'Ahead' },
  { id: 'clean', label: 'Clean' },
];

const SEVERITY_ERROR = 0;
const SEVERITY_DIRTY = 1;
const SEVERITY_UPDATES = 2;
const SEVERITY_AHEAD = 3;
const SEVERITY_CLEAN = 4;

const TONE_MAP = {
  current: 'success',
  attention: 'warning',
  error: 'error',
  unknown: 'muted',
};

export function summarizeCheckout(data) {
  const gitInfo = data?.gitInfo || null;
  const branches = Array.isArray(data?.branches) ? data.branches : [];
  const files = Array.isArray(gitInfo?.status?.files) ? gitInfo.status.files : [];
  const updateState = deriveRepositoryUpdateState(data?.repositorySources, files.length > 0);
  const sourceStatus = updateState.primary ? describeRepositorySourceStatus(updateState.primary) : null;
  const flags = deriveGitCheckoutFlags(gitInfo, branches);

  const pendingOps = Array.isArray(gitInfo?.pendingOperations) ? gitInfo.pendingOperations : [];
  const isDirty = gitInfo?.status?.clean === false;
  const isDiverged = sourceStatus?.label === 'Checkout diverged' || sourceStatus?.label === 'Fork diverged';
  const hasUpdate = Boolean(data?.repositorySources?.updateAvailable);
  const isAhead = flags.aheadOfOrigin || flags.hasPushableBranches;
  const isOffDefault = Boolean(gitInfo?.branch && gitInfo?.baseBranch && gitInfo.branch !== gitInfo.baseBranch);
  const companionIssues = updateState.companions.filter((source) => (
    !source.present
    || source.clean === false
    || (source.localVsOrigin?.behind || 0) > 0
    || source.localVsOrigin?.state === 'diverged'
    || source.forkVsUpstream?.state === 'diverged'
  ));
  const needsAttention = Boolean(
    pendingOps.length > 0
    || isDiverged
    || isDirty
    || hasUpdate
    || updateState.needsRecovery
    || isOffDefault
    || isAhead
    || companionIssues.length > 0
    || sourceStatus?.tone === 'error'
    || sourceStatus?.tone === 'attention'
    || data?.repositorySourcesError
    || data?.branchesError,
  );
  const isCleanCurrent = !needsAttention && flags.isClean && flags.onDefaultBranch;

  let severity = SEVERITY_CLEAN;
  if (pendingOps.length > 0 || isDiverged || sourceStatus?.tone === 'error') {
    severity = SEVERITY_ERROR;
  } else if (isDirty || updateState.needsRecovery) {
    severity = SEVERITY_DIRTY;
  } else if (hasUpdate || sourceStatus?.tone === 'attention' || companionIssues.length > 0) {
    severity = SEVERITY_UPDATES;
  } else if (isOffDefault || isAhead || data?.repositorySourcesError || data?.branchesError) {
    severity = SEVERITY_AHEAD;
  }

  let badgeLabel = sourceStatus?.label || (isCleanCurrent ? 'Current' : 'Status unknown');
  let badgeTone = sourceStatus ? (TONE_MAP[sourceStatus.tone] || 'muted') : (isCleanCurrent ? 'success' : 'muted');
  if (pendingOps.length > 0) {
    const label = pendingOps[0];
    badgeLabel = `${label.charAt(0).toUpperCase()}${label.slice(1)} in progress`;
    badgeTone = 'error';
  } else if (isDiverged) {
    badgeTone = 'error';
  } else if (isDirty && !updateState.primary?.submodulesOnly && badgeTone === 'success') {
    badgeLabel = 'Local changes';
    badgeTone = 'warning';
  }

  return {
    updateState,
    sourceStatus,
    flags,
    pendingOps,
    files,
    isDirty,
    isDiverged,
    hasUpdate,
    isAhead,
    isOffDefault,
    companionIssues,
    needsAttention,
    isCleanCurrent,
    severity,
    badgeLabel,
    badgeTone,
  };
}

export function matchesCheckoutFilter(summary, filterId) {
  switch (filterId) {
    case 'attention': return summary.needsAttention;
    case 'dirty': return summary.isDirty;
    case 'updates': return summary.hasUpdate || summary.sourceStatus?.label?.includes('behind');
    case 'ahead': return summary.isAhead;
    case 'clean': return summary.isCleanCurrent;
    default: return true;
  }
}

export function matchesCheckoutQuery(app, data, summary, normalizedQuery) {
  if (!normalizedQuery) return true;
  const primary = summary.updateState.primary;
  const haystack = [
    app?.name,
    data?.gitInfo?.branch,
    data?.gitInfo?.baseBranch,
    primary?.origin?.fullName,
    primary?.upstream?.fullName,
    summary.badgeLabel,
    summary.sourceStatus?.label,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(normalizedQuery);
}

export function sortCheckouts(items, sortMode = 'attention') {
  const copy = [...items];
  copy.sort((a, b) => {
    if (sortMode === 'attention' && a.summary.severity !== b.summary.severity) {
      return a.summary.severity - b.summary.severity;
    }
    return String(a.app?.name || '').localeCompare(String(b.app?.name || ''));
  });
  return copy;
}
