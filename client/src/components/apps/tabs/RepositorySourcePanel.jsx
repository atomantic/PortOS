import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  GitBranch,
  GitFork,
  Loader2,
  RefreshCw,
  Server,
} from '../../icons';
import { getAppRepositorySources, syncAppRepositoryFork } from '../../../services/apiApps.js';
import {
  countText,
  describeForkUnsyncable,
  primaryRepositorySource,
  repositoryForkDiverged,
  repositoryForkNeedsSync,
  repositoryUpdateNeedsForkSync,
  repositoryForkPushable,
} from '../../../lib/managedAppSources';
import { parseRepoUrl, repoBrowseUrl } from '../../../lib/repoUrl';
import BrailleSpinner from '../../BrailleSpinner';
import Modal from '../../ui/Modal';
import toast from '../../ui/Toast';
import { eidoverseUpgradeInvestigation, isEidoverseSaveCheckFailure } from '../../../lib/eidoverseUpgradeInvestigation.js';
import QueueInvestigationButton from '../../ui/QueueInvestigationButton';
import AppOperationBanner from '../AppOperationBanner';
import ForgeScopeFix, { forgeScopeFailureFrom } from '../ForgeScopeFix';
import GitRecoveryAction from './GitRecoveryAction';
import { useAppOperation } from '../../../hooks/useAppOperation';

const PORTOS_APP_ID = 'portos-default';

const statusTone = {
  current: 'bg-port-success/15 text-port-success',
  attention: 'bg-port-warning/15 text-port-warning',
  error: 'bg-port-error/15 text-port-error',
  unknown: 'bg-gray-500/15 text-gray-400',
};

function sourceStatus(source) {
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
  if (source.localVsOrigin?.state === 'diverged') {
    return { tone: 'error', label: 'Checkout diverged' };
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

function RepositorySourceLink({ repository, children }) {
  const { host, fullName } = repository || {};
  const parsed = host && fullName ? parseRepoUrl(`https://${host}/${fullName}`) : null;
  // A displayed repository identity must match the destination exactly; raw
  // remotes may use SSH, include credentials, or point at unsupported hosts.
  if (!parsed || parsed.host !== host || `${parsed.owner}/${parsed.repo}` !== fullName) {
    return <span className="rounded bg-port-card px-2 py-1">{children}</span>;
  }
  return (
    <a
      href={repoBrowseUrl(parsed)}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 rounded bg-port-card px-2 py-1 text-port-accent underline underline-offset-2 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-port-accent"
    >
      {children}
      <ExternalLink size={12} aria-hidden="true" className="shrink-0" />
    </a>
  );
}

function RepositoryCard({ source }) {
  const status = sourceStatus(source);
  const isPrimary = source.id === 'primary';
  const originName = source.origin?.fullName || 'configured origin';
  const upstreamName = source.upstream?.fullName || 'canonical upstream';
  const local = source.localVsOrigin;
  const fork = source.forkVsUpstream;
  const showForkComparison = !isPrimary || repositoryForkPushable(source);
  const unsyncable = showForkComparison ? describeForkUnsyncable(source) : null;

  return (
    <section className="rounded-xl border border-port-border bg-port-bg/50 p-4" data-testid={`repository-source-${source.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            {isPrimary ? <GitBranch size={17} className="text-port-accent" /> : <Server size={17} className="text-cyan-400" />}
            <h4 className="font-medium text-white">{source.label}</h4>
          </div>
          <p className="mt-1 text-xs text-gray-500">
            {isPrimary ? 'Application checkout' : 'Independent companion checkout · not a submodule'}
          </p>
        </div>
        <span className={`rounded-full px-2 py-1 text-xs font-medium ${statusTone[status.tone]}`}>
          {status.label}
        </span>
      </div>

      {source.present ? (
        <div className="mt-4 space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-2 text-gray-400">
            <code className="rounded bg-port-card px-2 py-1 text-xs text-gray-200">
              {source.branch || 'detached'} @ {source.shortHead || 'unknown'}
            </code>
            <span className={source.clean === false ? 'text-port-warning' : 'text-gray-500'}>
              {source.submodulesOnly ? 'submodules need updating' : source.clean === true ? 'clean checkout' : source.clean === false ? 'local changes' : 'worktree unknown'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs text-gray-400" aria-label={`${source.label} repository topology`}>
            <span className="rounded bg-port-card px-2 py-1">local checkout</span>
            <span aria-hidden="true">→</span>
            <RepositorySourceLink repository={source.origin}>
              {originName}{source.origin?.isFork ? ' (fork)' : ''}
            </RepositorySourceLink>
            {source.origin?.isFork && (
              <>
                <span aria-hidden="true">→</span>
                <RepositorySourceLink repository={source.upstream}>{upstreamName} (upstream)</RepositorySourceLink>
              </>
            )}
          </div>

          {local && (local.ahead > 0 || local.behind > 0) && (
            <p className="text-xs text-gray-400">
              Local checkout is {countText(local.behind, 'commit')} behind and {countText(local.ahead, 'commit')} ahead of {originName}.
            </p>
          )}
          {showForkComparison && fork?.available && (fork.ahead > 0 || fork.behind > 0) && (
            <p className={`text-xs ${fork.state === 'diverged' ? 'text-port-error' : 'text-gray-400'}`}>
              Fork is {countText(fork.behind, 'commit')} behind and {countText(fork.ahead, 'commit')} ahead of {upstreamName}.
            </p>
          )}
          {unsyncable && <p className="text-xs text-gray-500">{unsyncable}</p>}
          {source.remoteError && (
            <p role="status" className="flex items-start gap-1.5 text-xs text-port-warning">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              {source.remoteError}; the displayed remote revision may be stale.
            </p>
          )}
          {source.upstreamError && (
            <p role="status" className="text-xs text-gray-400">
              {source.upstreamError}; it is checked again on the next refresh.
            </p>
          )}
          {showForkComparison && fork?.error && (
            <p role="status" className="flex items-start gap-1.5 text-xs text-port-warning">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              {fork.error}; fork freshness is unknown.
            </p>
          )}
        </div>
      ) : (
        <p className="mt-4 text-sm text-port-error">{source.remoteError || 'Checkout not found'}</p>
      )}
    </section>
  );
}

export default function RepositorySourcePanel({ appId, appName, onUpdated, refreshKey = 0, hasLocalChanges = false, canRecoverWorldSave = false }) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [syncingFork, setSyncingFork] = useState(false);
  const [updateRequested, setUpdateRequested] = useState(false);
  const [error, setError] = useState(null);
  const [scopeFailure, setScopeFailure] = useState(null);
  const [updateIntent, setUpdateIntent] = useState(null);
  const [updateAcknowledgments, setUpdateAcknowledgments] = useState({});
  const lastRefreshKey = useRef(refreshKey);
  // Monotonic generation counter: slow repository-source checks that settle
  // after a newer refresh, fork sync, appId switch, or unmount must not
  // overwrite fresher status/error state or clear newer loading flags.
  const loadGenRef = useRef(0);

  const load = useCallback(async ({ initial = false } = {}) => {
    const gen = ++loadGenRef.current;
    if (initial) setLoading(true);
    else setRefreshing(true);
    setError(null);
    let failure = null;
    const result = await getAppRepositorySources(appId, { silent: true }).catch((reason) => {
      failure = reason;
      return null;
    });
    if (gen !== loadGenRef.current) return null;
    if (failure) {
      setError(failure.message || 'Could not inspect the app repositories');
    } else if (result) {
      setStatus(result);
    }
    setLoading(false);
    setRefreshing(false);
    return result;
  }, [appId]);

  // Re-inspect the sources and release the "reload to update again" latch so
  // the card redraws the post-update state without a page reload.
  // PortOS itself restarts into a new client bundle, so it keeps the latch.
  const handleOperationComplete = useCallback(() => {
    if (appId !== PORTOS_APP_ID) setUpdateRequested(false);
    load();
    onUpdated?.();
  }, [appId, load, onUpdated]);
  const {
    steps: operationSteps,
    isOperating,
    operationType,
    error: operationError,
    errorCode: operationErrorCode,
    errorContext: operationErrorContext,
    completed: operationCompleted,
    restarting,
    startUpdate,
  } = useAppOperation({ appId, onComplete: handleOperationComplete });
  const showSaveRecovery = Boolean(operationError) && isEidoverseSaveCheckFailure(operationErrorCode, operationSteps);
  useEffect(() => {
    setUpdateRequested(false);
    setScopeFailure(null);
  }, [appId]);

  useEffect(() => {
    const failure = forgeScopeFailureFrom({ code: operationErrorCode, context: operationErrorContext, message: operationError });
    if (!failure) return;
    setScopeFailure(failure);
    // Fork sync refused before the checkout update began; an explicit retry is safe.
    setUpdateRequested(false);
  }, [operationErrorCode, operationErrorContext, operationError]);

  const updating = isOperating && operationType === 'update';
  const waitingForWork = appId === PORTOS_APP_ID && updating
    && operationSteps.some(step => step.step === 'waiting' && step.status === 'running');
  const operationBusy = isOperating || restarting;

  useEffect(() => {
    if (updating) setUpdateRequested(true);
  }, [updating]);

  useEffect(() => {
    load({ initial: true });
    return () => {
      loadGenRef.current += 1;
    };
  }, [load]);

  useEffect(() => {
    if (lastRefreshKey.current === refreshKey) return;
    lastRefreshKey.current = refreshKey;
    load();
  }, [load, refreshKey]);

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

  const updateSummary = useMemo(() => {
    if (!status) return '';
    if (status.updateAvailable) return 'One managed update will bring the source stack forward.';
    if (remoteStale) return 'Remote freshness is unknown; a managed update can retry the source checkouts.';
    if (upstreamUnknown) return 'Origin is current; the canonical upstream check is retried on the next refresh.';
    return sources.length > 1 ? 'All checkouts are current.' : 'The checkout is current.';
  }, [remoteStale, upstreamUnknown, status]);

  const handleSyncOnly = async () => {
    setSyncingFork(true);
    const result = await syncAppRepositoryFork(appId, { silent: true }).catch((reason) => {
      const scopeProblem = forgeScopeFailureFrom(reason);
      if (scopeProblem) setScopeFailure(scopeProblem);
      else toast.error(reason.message || 'Could not sync the app fork');
      return null;
    });
    if (result) {
      setScopeFailure(null);
      toast.success(result.alreadyUpToDate ? 'Fork is already current' : 'Fork synced from upstream');
      await load();
    }
    setSyncingFork(false);
  };

  const handleManagedUpdate = () => {
    if (needsRecovery) {
      setUpdateIntent(null);
      return;
    }
    const intent = updateIntent;
    setUpdateIntent(null);
    setScopeFailure(null);
    setUpdateRequested(true);
    const options = { syncFork: intent?.syncFork === true };
    setUpdateAcknowledgments(options);
    startUpdate(appId, appName, options);
  };

  // Retry a refused PortOS self-update with the acknowledgement its refusal
  // code named (server/services/updatePreflight.js). The refusal happened
  // before any operation actually started, so — unlike a real update
  // failure — it's safe to clear the "reload before trying again" latch and
  // let the user retry immediately (#5984).
  const handleAcknowledgeAndRetry = (ackOptions) => {
    setUpdateRequested(false);
    const options = { ...updateAcknowledgments, ...ackOptions };
    setUpdateAcknowledgments(options);
    startUpdate(appId, appName, options);
  };

  return (
    <div className="rounded-xl border border-port-accent/30 bg-port-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <GitFork size={19} className="text-port-accent" />
            <h3 className="font-semibold text-white">Repository sources</h3>
          </div>
          <p className="mt-1 max-w-3xl text-sm text-gray-400">
            PortOS distinguishes the local checkout, its origin fork, and canonical upstream before updating.
          </p>
        </div>
        <button
          onClick={() => load()}
          disabled={loading || refreshing || syncingFork || operationBusy || updateRequested}
          className="flex min-h-[40px] items-center gap-1.5 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
        >
          <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} />
          {refreshing ? 'Checking...' : 'Check sources'}
        </button>
      </div>

      {scopeFailure && (
        <div className="mt-4">
          <ForgeScopeFix
            appId={appId}
            failure={scopeFailure}
            onDismiss={() => setScopeFailure(null)}
            onRefreshed={() => {
              setScopeFailure(null);
              toast('Token updated — retry the original action');
            }}
          />
        </div>
      )}

      {(isOperating || restarting || operationError || operationCompleted) && (
        <div className="mt-4">
          <AppOperationBanner
            appName={appName}
            type={operationType || 'update'}
            steps={operationSteps}
            error={operationError}
            completed={operationCompleted}
            completedMessage={appId === PORTOS_APP_ID && operationType === 'update' ? 'Reload this page before starting another update.' : undefined}
            restarting={restarting}
          />
          {showSaveRecovery && (
            <div className="mt-2">
              <QueueInvestigationButton key={appId} task={eidoverseUpgradeInvestigation(appId)} className="min-h-[44px]" />
            </div>
          )}
          {/* Refusals PortOS's shared update preflight raises (server/services/updatePreflight.js)
              carry an explicit acknowledgement the user can opt into and retry with. */}
          {operationErrorCode === 'FORK_SYNC_REQUIRED' && (
            <button
              onClick={() => handleAcknowledgeAndRetry({ acknowledgeFork: true })}
              disabled={isOperating || syncingFork}
              className="mt-2 flex min-h-[40px] items-center gap-1.5 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
            >
              <Download size={15} />
              Update from fork as-is
            </button>
          )}
          {(operationErrorCode === 'UPDATE_INTERRUPTION_REQUIRED' || waitingForWork) && (
            <div role="alert">
              {waitingForWork && <p className="mt-2 text-sm text-port-warning">Updating restarts PortOS and Chrome. Active work may fail or lose unsaved progress. Save your work before continuing.</p>}
              <button
                onClick={() => handleAcknowledgeAndRetry({ acknowledgeInterruption: true })}
                disabled={(isOperating && !waitingForWork) || syncingFork}
                className="mt-2 min-h-[40px] rounded-lg bg-port-warning px-3 py-2 text-sm text-black disabled:opacity-50"
              >
                Update now and interrupt active work
              </button>
            </div>
          )}
          {operationErrorCode === 'PERSISTENT_MIND_IMAGES_IN_FLIGHT' && (
            <button
              onClick={() => handleAcknowledgeAndRetry({ acknowledgePersistentMindImageBackup: true })}
              disabled={isOperating || syncingFork}
              className="mt-2 flex min-h-[40px] items-center gap-1.5 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
            >
              <Download size={15} />
              Update anyway (back up first)
            </button>
          )}
        </div>
      )}

      {loading && !status ? (
        <div className="py-8 text-center"><BrailleSpinner text="Checking repository sources" /></div>
      ) : error && !status ? (
        <div className="mt-4 rounded-lg border border-port-error/30 bg-port-error/10 p-3 text-sm text-port-error" role="alert">
          {error}
        </div>
      ) : status ? (
        <>
          {error && (
            <div className="mt-4 rounded-lg border border-port-warning/30 bg-port-warning/10 p-3 text-sm text-port-warning" role="alert">
              {error}; showing the last source check.
            </div>
          )}
          <div className="mt-4 grid grid-cols-1 gap-3 xl:grid-cols-2">
            {primary && <RepositoryCard source={primary} />}
            {companions.map((source) => <RepositoryCard key={source.id} source={source} />)}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-port-border pt-4">
            <div className="flex items-center gap-2 text-sm text-gray-400">
              {!status.updateAvailable && !remoteUnknown && <CheckCircle2 size={16} className="text-port-success" />}
              {updateSummary}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {repositoryForkPushable(primary) && (
                <button
                  onClick={handleSyncOnly}
                  disabled={syncingFork || operationBusy || updateRequested || forkDiverged}
                  title={forkDiverged
                    ? 'Reconcile the fork commits on GitHub before syncing'
                    : 'Fast-forward the GitHub fork only; does not touch the checkout or restart the app'}
                  className="flex min-h-[40px] items-center gap-1.5 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
                >
                  <GitFork size={15} className={syncingFork ? 'animate-pulse' : ''} />
                  {forkDiverged ? 'Fork needs reconciliation' : syncingFork ? 'Syncing fork...' : 'Sync fork'}
                </button>
              )}
              {needsRecovery && <GitRecoveryAction key={appId} appId={appId} appName={appName} disabled={syncingFork || operationBusy || updateRequested} />}
              {canRecoverWorldSave && !needsRecovery && (!shouldOfferUpdate || forkNeedsSync) && (
                <button
                  onClick={() => setUpdateIntent({ syncFork: false })}
                  disabled={!canUpdate || syncingFork || operationBusy || (updateRequested && !showSaveRecovery)}
                  className="flex min-h-[44px] items-center gap-1.5 rounded-lg border border-port-border px-4 py-2 text-sm text-white hover:border-port-accent disabled:opacity-50"
                >
                  {forkNeedsSync ? 'Update from published branch' : 'Check saves & update'}
                </button>
              )}
              {shouldOfferUpdate && !needsRecovery && (
                <button
                  onClick={() => setUpdateIntent({ syncFork: forkNeedsSync })}
                  disabled={!canUpdate || syncingFork || operationBusy || updateRequested}
                  className="flex min-h-[40px] items-center gap-1.5 rounded-lg bg-port-accent px-4 py-2 text-sm text-white hover:bg-port-accent/80 disabled:opacity-50"
                >
                  {updating ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
                  {updating ? 'Updating...' : updateRequested ? 'Reload to update again' : primaryLabel}
                </button>
              )}
            </div>
          </div>
        </>
      ) : null}

      <Modal
        open={Boolean(updateIntent)}
        onClose={() => setUpdateIntent(null)}
        size="md"
        align="none"
        backdropClassName="bg-black/50"
        panelClassName="bg-port-card border border-port-border rounded-xl overflow-hidden"
        ariaLabelledBy="repository-source-update-title"
      >
        <div className="flex items-center justify-between border-b border-port-border p-4">
          <h3 id="repository-source-update-title" className="flex items-center gap-2 font-medium text-white">
            <Download size={18} className="text-port-accent" />
            Update {appName || 'this app'}?
          </h3>
          <button
            onClick={() => setUpdateIntent(null)}
            aria-label="Close"
            className="flex min-h-[44px] min-w-[44px] items-center justify-center text-gray-400 hover:text-white"
          >×</button>
        </div>
        <div className="space-y-3 p-4">
          <p className="text-sm text-gray-300">This managed update will:</p>
          <ul className="ml-4 list-disc space-y-1.5 text-sm text-gray-400">
            {updateIntent?.syncFork && <li>Fast-forward the origin fork from canonical upstream without forcing</li>}
            {updateIntent?.syncFork && runtimeBranch && <li>Merge {runtimeBranch.source} into {runtimeBranch.target} on the GitHub fork. If GitHub refuses, stop without changing the checkout.</li>}
            {canRecoverWorldSave && <li>Check the selected world and recover an eligible legacy save with a verified backup</li>}
            <li>Pull the application checkout from its configured origin</li>
            {companions.length > 0 && <li>Pull {companions.length} independent companion checkout{companions.length === 1 ? '' : 's'}</li>}
            <li>Install dependencies and run the app&apos;s setup script when configured</li>
            <li>Rebuild the production UI when a build script is configured</li>
            {status?.updateRestartsApp && <li>Restart the app&apos;s managed processes</li>}
          </ul>
        </div>
        <div className="flex justify-end gap-3 border-t border-port-border p-4">
          <button onClick={() => setUpdateIntent(null)} className="px-4 py-2 text-sm text-gray-400 hover:text-white">Cancel</button>
          <button
            onClick={handleManagedUpdate}
            disabled={(updateRequested && !(canRecoverWorldSave && showSaveRecovery && !updateIntent?.syncFork)) || operationBusy}
            className="flex items-center gap-2 rounded-lg bg-port-accent px-4 py-2 text-sm text-white hover:bg-port-accent/80"
          >
            <Download size={16} />
            {updateIntent?.syncFork ? 'Sync fork and update' : 'Update app'}
          </button>
        </div>
      </Modal>
    </div>
  );
}
