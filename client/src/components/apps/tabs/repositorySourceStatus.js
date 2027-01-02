import {
  primaryRepositorySource,
  repositoryForkDiverged,
  repositoryForkNeedsSync,
  repositoryForkPushable,
  repositoryUpdateNeedsForkSync,
} from '../../../lib/managedAppSources';

export function describeRepositorySourceStatus(source) {
  if (!source?.present) return { tone: 'error', label: 'Checkout missing' };
  if (!source.remoteFresh) return { tone: 'unknown', label: 'Remote check unavailable' };
  if (source.origin?.hasOrigin && source.origin.isUpstream == null) {
    return { tone: 'unknown', label: 'Upstream check unavailable' };
  }
  if (source.origin?.isFork && source.forkVsUpstream?.available === false
    && (source.id !== 'primary' || repositoryForkPushable(source))) {
    return { tone: 'unknown', label: 'Upstream check unavailable' };
  }
  if (repositoryForkPushable(source) && source.forkVsUpstream?.state === 'diverged') {
    return { tone: 'error', label: 'Fork diverged' };
  }
  if (source.localVsOrigin?.state === 'diverged') {
    return { tone: 'error', label: 'Checkout diverged' };
  }
  // A fork PortOS may fast-forward is actionable drift; one it can only read is
  // context, not a call to action, so it must not colour the badge as if a
  // button here would clear it.
  const forkBehind = repositoryForkNeedsSync(source) ? source.forkVsUpstream.behind : 0;
  const localBehind = source.localVsOrigin?.behind || 0;
  if (forkBehind > 0 && localBehind > 0) {
    return { tone: 'attention', label: 'Fork and checkout behind' };
  }
  if (forkBehind > 0) {
    return { tone: 'attention', label: `Fork ${forkBehind} behind` };
  }
  if (localBehind > 0) {
    return { tone: 'attention', label: `Checkout ${localBehind} behind` };
  }
  if (source.forkSyncable && source.runtimeBranchVsFork?.behind > 0) {
    const { target, source: forkBranch, behind } = source.runtimeBranchVsFork;
    return { tone: 'attention', label: `${target} is ${behind} behind ${forkBranch}` };
  }
  if ((source.localVsOrigin?.ahead || 0) > 0) {
    return { tone: 'attention', label: `Checkout ${source.localVsOrigin.ahead} ahead` };
  }
  if (source.origin?.hasOrigin && source.origin.isUpstream === false) {
    return { tone: 'attention', label: 'Custom origin' };
  }
  return { tone: 'current', label: 'Current' };
}

function describeUpdateSummary(status, { remoteStale, upstreamUnknown, sources, needsRecovery }) {
  if (!status) return '';
  if (sources.some(source => source.localVsOrigin?.state === 'diverged')) {
    return 'Local and remote history have diverged. Reconcile the commits before updating the app.';
  }
  if (needsRecovery) return 'Resolve the local checkout changes before updating the app.';
  if (status.updateAvailable) return 'One managed update will bring the source stack forward.';
  if (remoteStale) return 'Remote freshness is unknown; a managed update can retry the source checkouts.';
  if (upstreamUnknown) return 'Origin is current; the canonical upstream check is retried on the next refresh.';
  return sources.length > 1 ? 'All checkouts are current.' : 'The checkout is current.';
}

export function deriveRepositoryUpdateState(status, hasLocalChanges) {
  const sources = status?.sources || [];
  const primary = primaryRepositorySource(sources);
  const companions = sources.filter((source) => source !== primary);
  const forkDiverged = repositoryForkDiverged(primary);
  const forkNeedsSync = repositoryUpdateNeedsForkSync(primary);
  const runtimeBranch = primary?.runtimeBranchVsFork;
  const remoteStale = sources.some((source) => !source.remoteFresh);
  const upstreamUnknown = sources.some((source) => (
    (source.origin?.hasOrigin && source.origin.isUpstream == null)
    || (source.origin?.isFork && (source !== primary || repositoryForkPushable(source)) && source.forkVsUpstream?.available === false)
  ));
  const remoteUnknown = remoteStale || upstreamUnknown;
  const canUpdate = sources.every((source) => source.present) && status?.updatePullsAll;
  const needsRecovery = (hasLocalChanges && !primary?.submodulesOnly)
    || sources.some(source => (source.clean === false && !source.submodulesOnly) || source.localVsOrigin?.state === 'diverged');
  const shouldOfferUpdate = status?.updateAvailable || remoteUnknown;
  const primaryLabel = forkNeedsSync
    ? 'Sync fork & update app'
    : primary?.origin?.isFork ? 'Update app from fork' : 'Update app';

  return {
    primary,
    companions,
    forkDiverged,
    forkNeedsSync,
    runtimeBranch,
    showCurrent: !status?.updateAvailable && !remoteUnknown && !needsRecovery,
    canUpdate,
    needsRecovery,
    shouldOfferUpdate,
    primaryLabel,
    updateSummary: describeUpdateSummary(status, { remoteStale, upstreamUnknown, sources, needsRecovery }),
  };
}
