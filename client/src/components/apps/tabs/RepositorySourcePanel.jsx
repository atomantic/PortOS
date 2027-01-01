import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, GitFork, Loader2, RefreshCw } from '../../icons';
import { getAppRepositorySources, syncAppRepositoryFork } from '../../../services/apiApps.js';
import { PORTOS_APP_ID } from '../../../lib/appIdentity';
import { repositoryForkPushable } from '../../../lib/managedAppSources';
import { isEidoverseSaveCheckFailure } from '../../../lib/eidoverseUpgradeInvestigation.js';
import { useAppOperation } from '../../../hooks/useAppOperation';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import toast from '../../ui/Toast';
import AppOperationBanner from '../AppOperationBanner';
import ForgeScopeFix, { forgeScopeFailureFrom } from '../ForgeScopeFix';
import GitRecoveryAction from './GitRecoveryAction';
import RepositoryCard from './RepositoryCard';
import RepositoryUpdateModal from './RepositoryUpdateModal';
import UpdatePreflightActions from './UpdatePreflightActions';
import { deriveRepositoryUpdateState } from './repositorySourceStatus';

const PREFLIGHT_ERROR_CODES = new Set([
  'FORK_SYNC_REQUIRED',
  'UPDATE_INTERRUPTION_REQUIRED',
  'PERSISTENT_MIND_IMAGES_IN_FLIGHT',
  'AGENTS_ACTIVE',
]);

function RepositorySourceActions({
  appId, appName, updateState, canRecoverWorldSave, showSaveRecovery, syncingFork, updating, disabled, updateRequested, onSync, onUpdate,
}) {
  const { primary, forkDiverged, forkNeedsSync, needsRecovery, shouldOfferUpdate, canUpdate, primaryLabel } = updateState;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {repositoryForkPushable(primary) && (
        <button
          onClick={onSync}
          disabled={disabled || updateRequested || forkDiverged}
          title={forkDiverged
            ? 'Reconcile the fork commits on GitHub before syncing'
            : 'Fast-forward the GitHub fork only; does not touch the checkout or restart the app'}
          className="flex min-h-[40px] items-center gap-1.5 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
        >
          <GitFork size={15} className={syncingFork ? 'animate-pulse' : ''} />
          {forkDiverged ? 'Fork needs reconciliation' : syncingFork ? 'Syncing fork...' : 'Sync fork'}
        </button>
      )}
      {needsRecovery && <GitRecoveryAction key={appId} appId={appId} appName={appName} disabled={disabled || updateRequested} />}
      {canRecoverWorldSave && !needsRecovery && (!shouldOfferUpdate || forkNeedsSync) && (
        <button
          onClick={() => onUpdate({ syncFork: false })}
          disabled={!canUpdate || disabled || (updateRequested && !showSaveRecovery)}
          className="flex min-h-[44px] items-center gap-1.5 rounded-lg border border-port-border px-4 py-2 text-sm text-white hover:border-port-accent disabled:opacity-50"
        >
          {forkNeedsSync ? 'Update from published branch' : 'Check saves & update'}
        </button>
      )}
      {shouldOfferUpdate && !needsRecovery && (
        <button
          onClick={() => onUpdate({ syncFork: forkNeedsSync })}
          disabled={!canUpdate || disabled || updateRequested}
          className="port-btn port-btn-primary flex min-h-[40px] gap-1.5"
        >
          {updating ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
          {updating ? 'Updating...' : updateRequested ? 'Reload to update again' : primaryLabel}
        </button>
      )}
    </div>
  );
}

function RepositorySourceResults({ status, loading, error, updateState, children }) {
  if (!status) {
    if (loading) return <StackedCardsSkeleton label="Checking repository sources" cards={2} />;
    return error && (
      <div className="mt-4 rounded-lg border border-port-error/30 bg-port-error/10 p-3 text-sm text-port-error" role="alert">
        {error}
      </div>
    );
  }

  const { primary, companions, showCurrent, updateSummary } = updateState;
  return (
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
          {showCurrent && <CheckCircle2 size={16} className="text-port-success" />}
          {updateSummary}
        </div>
        {children}
      </div>
    </>
  );
}

export default function RepositorySourcePanel(props) {
  // The app owns the entire session, including pending mutations and modal state.
  return <AppRepositorySources key={props.appId} {...props} />;
}

function AppRepositorySources({ appId, appName, onUpdated, refreshKey = 0, hasLocalChanges = false, canRecoverWorldSave = false }) {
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
  // after a newer refresh or removal of the app session must not
  // overwrite fresher status/error state or clear newer loading flags.
  const loadGenRef = useRef(0);
  const syncInFlight = useRef(null);

  useLayoutEffect(() => () => {
    // Invalidate before a promise can settle after the keyed panel is removed.
    loadGenRef.current += 1;
    syncInFlight.current = null;
  }, []);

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
    dismiss,
  } = useAppOperation({ appId, onComplete: handleOperationComplete });
  const showSaveRecovery = Boolean(operationError) && isEidoverseSaveCheckFailure(operationErrorCode, operationSteps);
  useEffect(() => {
    const failure = forgeScopeFailureFrom({ code: operationErrorCode, context: operationErrorContext, message: operationError });
    if (!failure) return;
    setScopeFailure(failure);
    // Fork sync refused before the checkout update began; an explicit retry is safe.
    setUpdateRequested(false);
  }, [operationErrorCode, operationErrorContext, operationError]);

  useEffect(() => {
    if (operationError && !isOperating && !restarting) setUpdateRequested(false);
  }, [operationError, isOperating, restarting]);

  const updating = isOperating && operationType === 'update';
  const waitingForWork = appId === PORTOS_APP_ID && updating
    && operationSteps.some(step => step.step === 'waiting' && step.status === 'running');

  useEffect(() => {
    if (updating) setUpdateRequested(true);
  }, [updating]);

  useEffect(() => {
    load({ initial: true });
  }, [load]);

  useEffect(() => {
    if (lastRefreshKey.current === refreshKey) return;
    lastRefreshKey.current = refreshKey;
    load();
  }, [load, refreshKey]);

  const updateState = deriveRepositoryUpdateState(status, hasLocalChanges);
  const checking = loading || refreshing;
  const preflightBusy = checking || syncingFork || restarting;
  const actionBusy = preflightBusy || isOperating;
  const showOperation = isOperating || restarting || operationError || operationCompleted;
  const showGenericRetry = Boolean(operationError)
    && !isOperating
    && !restarting
    && (!operationType || operationType === 'update')
    && !scopeFailure
    && operationErrorCode !== 'FORGE_TOKEN_SCOPE_MISSING'
    && !showSaveRecovery
    && !PREFLIGHT_ERROR_CODES.has(operationErrorCode);
  const syncUpdate = Boolean(updateIntent?.syncFork);
  const canRetrySaveCheck = canRecoverWorldSave && showSaveRecovery && !syncUpdate;

  const handleSyncOnly = async () => {
    if (checking || syncInFlight.current) return;
    const gen = loadGenRef.current;
    const sync = Symbol();
    syncInFlight.current = sync;
    setSyncingFork(true);

    try {
      const result = await syncAppRepositoryFork(appId, { silent: true });
      if (gen !== loadGenRef.current) return;
      if (result) {
        setScopeFailure(null);
        toast.success(result.alreadyUpToDate ? 'Fork is already current' : 'Fork synced from upstream');
        await load();
      }
    } catch (reason) {
      if (gen !== loadGenRef.current) return;
      const scopeProblem = forgeScopeFailureFrom(reason);
      if (scopeProblem) setScopeFailure(scopeProblem);
      else toast.error(reason.message || 'Could not sync the app fork');
    } finally {
      if (syncInFlight.current === sync) {
        syncInFlight.current = null;
        setSyncingFork(false);
      }
    }
  };

  const handleManagedUpdate = () => {
    if (updateState.needsRecovery) {
      setUpdateIntent(null);
      return;
    }
    setUpdateIntent(null);
    setScopeFailure(null);
    setUpdateRequested(true);
    const options = { syncFork: syncUpdate };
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

  const handleRetryUpdate = () => {
    setScopeFailure(null);
    setUpdateRequested(true);
    const options = typeof updateAcknowledgments.syncFork === 'boolean'
      ? { syncFork: updateAcknowledgments.syncFork }
      : {};
    setUpdateAcknowledgments(options);
    startUpdate(appId, appName, options);
  };

  return (
    <div className="rounded-xl border border-port-accent/30 bg-port-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <GitFork size={19} className="text-port-accent" />
            <h2 className="font-semibold text-white">Repository sources</h2>
          </div>
          <p className="mt-1 max-w-3xl text-sm text-gray-400">
            PortOS distinguishes the local checkout, its origin fork, and canonical upstream before updating.
          </p>
        </div>
        <button
          onClick={() => load()}
          disabled={actionBusy || updateRequested}
          className="flex min-h-[40px] items-center gap-1.5 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
        >
          <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} />
          {refreshing ? 'Checking...' : 'Check sources'}
        </button>
      </div>

      {status?.contribution && (
        <div className="mt-3 rounded-lg border border-port-border p-3 text-sm text-port-text-muted">
          {status.contribution.mode === 'upstream' ? (
            <>
              <p className="font-medium text-port-text">Upstream contribution workflow</p>
              {status.contribution.target ? (
                <>
                  <p>Issues and PR base: {status.contribution.target.upstream.fullName} · {status.contribution.target.upstream.branch}</p>
                  <p>Branch pushes: {status.contribution.target.origin.fullName}</p>
                  <p>PRs remain open for upstream maintainers. Runtime checkout updates are separate.</p>
                </>
              ) : <p role="status">{status.contribution.error || 'Contribution targets are not verified; work is blocked.'}</p>}
            </>
          ) : <p>Contribution workflow: Own repository (origin)</p>}
        </div>
      )}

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

      {showOperation && (
        <div className="mt-4">
          <AppOperationBanner
            appName={appName}
            type={operationType || 'update'}
            steps={operationSteps}
            error={operationError}
            completed={operationCompleted}
            completedMessage={appId === PORTOS_APP_ID && operationType === 'update' ? 'Reload this page before starting another update.' : undefined}
            restarting={restarting}
            onDismiss={operationError || operationCompleted ? () => dismiss?.(appId) : undefined}
            actions={showGenericRetry ? (
              <button
                type="button"
                onClick={handleRetryUpdate}
                disabled={actionBusy || updateRequested}
                className="port-btn port-btn-secondary min-h-[40px] gap-1.5"
              >
                <RefreshCw size={15} aria-hidden="true" />
                Retry update
              </button>
            ) : undefined}
          />
          <UpdatePreflightActions
            appId={appId}
            showSaveRecovery={showSaveRecovery}
            errorCode={operationErrorCode}
            waitingForWork={waitingForWork}
            isOperating={isOperating}
            disabled={preflightBusy}
            onRetry={handleAcknowledgeAndRetry}
          />
        </div>
      )}

      <RepositorySourceResults status={status} loading={loading} error={error} updateState={updateState}>
        <RepositorySourceActions
          appId={appId}
          appName={appName}
          updateState={updateState}
          canRecoverWorldSave={canRecoverWorldSave}
          showSaveRecovery={showSaveRecovery}
          syncingFork={syncingFork}
          updating={updating}
          disabled={actionBusy}
          updateRequested={updateRequested}
          onSync={handleSyncOnly}
          onUpdate={setUpdateIntent}
        />
      </RepositorySourceResults>

      <RepositoryUpdateModal
        open={Boolean(updateIntent)}
        appName={appName}
        syncFork={syncUpdate}
        runtimeBranch={updateState.runtimeBranch}
        canRecoverWorldSave={canRecoverWorldSave}
        companionCount={updateState.companions.length}
        restartsApp={status?.updateRestartsApp}
        confirmDisabled={actionBusy || (updateRequested && !canRetrySaveCheck)}
        onClose={() => setUpdateIntent(null)}
        onConfirm={handleManagedUpdate}
      />
    </div>
  );
}
