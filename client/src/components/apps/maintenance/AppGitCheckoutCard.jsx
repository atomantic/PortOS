/**
 * Compressed git checkout card for one managed app on the cross-app Git Checkouts view.
 */

import { useEffect, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import {
  AlertTriangle,
  ArrowUpDown,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  GitBranch,
  GitFork,
  GitMerge,
  Loader2,
  RefreshCw,
  Rocket,
  RotateCcw,
  Terminal,
  Trash2,
  Upload,
} from '../../icons';
import { syncAppRepositoryFork } from '../../../services/apiApps.js';
import {
  checkoutBranch,
  getGitDiff,
  pushBranch,
  syncBranch,
} from '../../../services/apiGit.js';
import { PORTOS_APP_ID } from '../../../lib/appIdentity.js';
import { repositoryForkPushable } from '../../../lib/managedAppSources';
import { parseRepoUrl, repoBrowseUrl } from '../../../lib/repoUrl';
import { isEidoverseSaveCheckFailure } from '../../../lib/eidoverseUpgradeInvestigation.js';
import Pill from '../../ui/Pill';
import Modal from '../../ui/Modal';
import ConfirmModal from '../../ui/ConfirmModal';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import OverflowMenu from '../../ui/OverflowMenu';
import toast from '../../ui/Toast';
import AppOperationBanner from '../AppOperationBanner';
import ForgeScopeFix, { forgeScopeFailureFrom } from '../ForgeScopeFix';
import GitRecoveryAction from '../tabs/GitRecoveryAction';
import RepositoryUpdateModal from '../tabs/RepositoryUpdateModal';
import UpdatePreflightActions from '../tabs/UpdatePreflightActions';
import {
  queueAppPullRequestAgent,
  queueBranchReconcileAgent,
  runCleanupMergedBranches,
  runFetchBranches,
  runPushAllBranches,
  runRebaseAndPush,
  runResetToDefault,
} from '../tabs/git/gitCheckoutActions.js';

const PREFLIGHT_ERROR_CODES = new Set([
  'FORK_SYNC_REQUIRED',
  'UPDATE_INTERRUPTION_REQUIRED',
  'PERSISTENT_MIND_IMAGES_IN_FLIGHT',
  'AGENTS_ACTIVE',
]);

const ACTION_BTN_CLS = 'min-h-[36px] pointer-coarse:min-h-[44px] px-2.5 py-1.5 text-xs inline-flex items-center gap-1.5';
const ICON_BTN_CLS = 'min-h-[36px] min-w-[36px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] inline-flex items-center justify-center rounded-lg border border-port-border text-port-text-muted hover:text-port-text hover:bg-port-bg disabled:opacity-50';

function OriginRepoLink({ repository }) {
  const { host, fullName, isFork } = repository || {};
  if (!fullName) return null;
  const parsed = host ? parseRepoUrl(`https://${host}/${fullName}`) : null;
  const valid = parsed && parsed.host === host && `${parsed.owner}/${parsed.repo}` === fullName;
  const content = (
    <>
      <span className="truncate font-mono">{fullName}</span>
      {isFork && <span className="text-port-text-muted shrink-0">(fork)</span>}
      {valid && <ExternalLink size={11} aria-hidden="true" className="shrink-0" />}
    </>
  );
  if (!valid) {
    return <span className="inline-flex items-center gap-1 text-xs text-port-text-muted min-w-0">{content}</span>;
  }
  return (
    <a
      href={repoBrowseUrl(parsed)}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-xs text-port-text-muted hover:text-port-accent min-w-0"
    >
      {content}
    </a>
  );
}

export default function AppGitCheckoutCard({
  app,
  data,
  summary,
  refreshing,
  operation,
  restarting,
  onRefreshApp,
  onStartUpdate,
  onDismissOperation,
}) {
  const { gitInfo, branches = [], repoPath, canRecoverWorldSave } = data;
  const { updateState, flags, pendingOps, files, companionIssues, badgeLabel, badgeTone } = summary;
  const primary = updateState.primary;

  const [fetching, setFetching] = useState(false);
  const [syncingFork, setSyncingFork] = useState(false);
  const [openingPr, setOpeningPr] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [pushingAll, setPushingAll] = useState(false);
  const [rebasingAndPushing, setRebasingAndPushing] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetConfirm, setResetConfirm] = useState(false);
  const [cleaningUp, setCleaningUp] = useState(false);
  const [cleanupConfirm, setCleanupConfirm] = useState(false);

  const [filesOpen, setFilesOpen] = useState(false);
  const [branchesOpen, setBranchesOpen] = useState(false);
  const [branchBusy, setBranchBusy] = useState(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffs, setDiffs] = useState([]);
  const [loadingDiff, setLoadingDiff] = useState(false);

  const [updateIntent, setUpdateIntent] = useState(null);
  const [updateRequested, setUpdateRequested] = useState(false);
  const [updateAcknowledgments, setUpdateAcknowledgments] = useState({});
  const [scopeFailure, setScopeFailure] = useState(null);

  const isOperating = Boolean(operation && !operation.completed && !operation.error);
  const updating = isOperating && operation?.type === 'update';
  const operationError = operation?.error || null;
  const operationErrorCode = operation?.errorCode || null;
  const operationErrorContext = operation?.errorContext || null;
  const operationSteps = operation?.steps || [];
  const operationCompleted = Boolean(operation?.completed);
  const isPortos = app.id === PORTOS_APP_ID;
  const portosRestarting = isPortos && restarting;
  const waitingForWork = isPortos && updating
    && operationSteps.some((step) => step.step === 'waiting' && step.status === 'running');
  const showSaveRecovery = Boolean(operationError) && isEidoverseSaveCheckFailure(operationErrorCode, operationSteps);

  useEffect(() => {
    const failure = forgeScopeFailureFrom({ code: operationErrorCode, context: operationErrorContext, message: operationError });
    if (!failure) return;
    setScopeFailure(failure);
    setUpdateRequested(false);
  }, [operationErrorCode, operationErrorContext, operationError]);

  useEffect(() => {
    if (operationError && !isOperating && !portosRestarting) setUpdateRequested(false);
  }, [operationError, isOperating, portosRestarting]);

  useEffect(() => {
    if (updating) setUpdateRequested(true);
    else if (!isPortos && operationCompleted) setUpdateRequested(false);
  }, [updating, isPortos, operationCompleted]);

  const actionBusy = Boolean(
    refreshing
    || fetching
    || syncingFork
    || pushingAll
    || rebasingAndPushing
    || resetting
    || cleaningUp
    || branchBusy
    || isOperating
    || portosRestarting,
  );
  const syncUpdate = Boolean(updateIntent?.syncFork);
  const canRetrySaveCheck = canRecoverWorldSave && showSaveRecovery && !syncUpdate;
  const showOperation = Boolean(operation) || portosRestarting;
  const showGenericRetry = Boolean(operationError)
    && !isOperating
    && !portosRestarting
    && (!operation?.type || operation.type === 'update')
    && !scopeFailure
    && operationErrorCode !== 'FORGE_TOKEN_SCOPE_MISSING'
    && !showSaveRecovery
    && !PREFLIGHT_ERROR_CODES.has(operationErrorCode);

  const handleFetchBranches = async () => {
    if (!repoPath || actionBusy || !flags.isRepo) return;
    setFetching(true);
    await runFetchBranches(repoPath);
    setFetching(false);
    await onRefreshApp(app.id);
  };

  const handleSyncFork = async () => {
    if (actionBusy || updateRequested || updateState.forkDiverged) return;
    setSyncingFork(true);
    try {
      const result = await syncAppRepositoryFork(app.id, { silent: true });
      if (result) {
        setScopeFailure(null);
        toast.success(result.alreadyUpToDate ? 'Fork is already current' : 'Fork synced from upstream');
        await onRefreshApp(app.id);
      }
    } catch (reason) {
      const scopeProblem = forgeScopeFailureFrom(reason);
      if (scopeProblem) setScopeFailure(scopeProblem);
      else toast.error(reason.message || 'Could not sync the app fork');
    } finally {
      setSyncingFork(false);
    }
  };

  const handleOpenPullRequest = async () => {
    if (!repoPath || openingPr || actionBusy || flags.nothingForPullRequest) return;
    setOpeningPr(true);
    await queueAppPullRequestAgent({ appId: app.id, appName: app.name, repoPath });
    setOpeningPr(false);
  };

  const handleReconcile = async () => {
    if (reconciling) return;
    setReconciling(true);
    await queueBranchReconcileAgent({ appId: app.id, appName: app.name });
    setReconciling(false);
  };

  const handlePushAll = async () => {
    if (!repoPath || actionBusy) return;
    setPushingAll(true);
    await runPushAllBranches(repoPath);
    setPushingAll(false);
    await onRefreshApp(app.id);
  };

  const handleRebaseAndPush = async () => {
    if (!repoPath || actionBusy) return;
    setRebasingAndPushing(true);
    await runRebaseAndPush(repoPath);
    setRebasingAndPushing(false);
    await onRefreshApp(app.id);
  };

  const handleResetToDefault = async () => {
    if (!repoPath || resetting) return;
    setResetting(true);
    setResetConfirm(false);
    const result = await runResetToDefault(repoPath);
    setResetting(false);
    if (result?.success) await onRefreshApp(app.id);
  };

  const handleCleanupMerged = async () => {
    if (!repoPath || cleaningUp) return;
    setCleaningUp(true);
    setCleanupConfirm(false);
    const outcome = await runCleanupMergedBranches(repoPath);
    setCleaningUp(false);
    if (outcome && outcome.count > 0) await onRefreshApp(app.id);
  };

  const handleBranchAction = async (branchName, type, action) => {
    if (!repoPath || branchBusy) return;
    setBranchBusy(`${type}:${branchName}`);
    const result = await action().catch(() => null);
    setBranchBusy(null);
    if (result?.success) {
      const verb = type === 'checkout' ? 'Switched to' : type === 'push' ? 'Pushed' : 'Synced';
      toast.success(`${verb} ${branchName}`);
      await onRefreshApp(app.id);
    } else if (type === 'sync' && result?.error) {
      toast.error(`Sync failed: ${result.error}`);
    }
  };

  const handleViewDiff = async () => {
    if (!repoPath || loadingDiff) return;
    setLoadingDiff(true);
    const results = await Promise.all([getGitDiff(repoPath, true), getGitDiff(repoPath)]).catch(() => null);
    setLoadingDiff(false);
    if (!results) return;
    setDiffs(['Staged', 'Not staged'].map((label, i) => ({ label, diff: results[i].diff })).filter(({ diff }) => diff));
    setDiffOpen(true);
  };

  const handleConfirmUpdate = () => {
    if (updateState.needsRecovery) {
      setUpdateIntent(null);
      return;
    }
    setUpdateIntent(null);
    setScopeFailure(null);
    setUpdateRequested(true);
    const options = { syncFork: syncUpdate };
    setUpdateAcknowledgments(options);
    onStartUpdate(app.id, app.name, options);
  };

  const handleAcknowledgeAndRetry = (ackOptions) => {
    setUpdateRequested(false);
    const options = { ...updateAcknowledgments, ...ackOptions };
    setUpdateAcknowledgments(options);
    onStartUpdate(app.id, app.name, options);
  };

  const handleRetryUpdate = () => {
    setScopeFailure(null);
    setUpdateRequested(true);
    const options = typeof updateAcknowledgments.syncFork === 'boolean'
      ? { syncFork: updateAcknowledgments.syncFork }
      : {};
    setUpdateAcknowledgments(options);
    onStartUpdate(app.id, app.name, options);
  };

  const latestCommit = gitInfo?.recentCommits?.[0] || null;
  const localOrigin = primary?.localVsOrigin || gitInfo?.originComparison || null;
  const forkComparison = repositoryForkPushable(primary) && primary?.forkVsUpstream?.available ? primary.forkVsUpstream : null;
  const originAhead = localOrigin?.ahead ?? 0;
  const originBehind = localOrigin?.behind ?? 0;
  const branchLabel = gitInfo?.branch && gitInfo.branch !== 'HEAD' ? gitInfo.branch : 'detached';
  const shortHead = primary?.shortHead || latestCommit?.hash || null;

  const menuItems = [
    ...(flags.hasPushableBranches ? [{
      id: 'push-all',
      label: `Push ${flags.pushableBranches.length} branch${flags.pushableBranches.length === 1 ? '' : 'es'}`,
      icon: Upload,
      title: flags.pushTitle,
      disabled: actionBusy,
      onSelect: handlePushAll,
    }] : []),
    ...(flags.isClean && flags.onDefaultBranch && flags.aheadOfOrigin ? [{
      id: 'rebase-push',
      label: 'Rebase & push',
      icon: ArrowUpDown,
      title: 'Rebase local default-branch commits onto origin, then push',
      disabled: actionBusy,
      onSelect: handleRebaseAndPush,
    }] : []),
    ...(flags.localMergedCount > 0 ? [{
      id: 'clean-merged',
      label: `Clean ${flags.localMergedCount} merged`,
      icon: Trash2,
      disabled: actionBusy,
      onSelect: () => setCleanupConfirm(true),
    }] : []),
    {
      id: 'open-terminal',
      label: 'Open terminal',
      icon: Terminal,
      to: `/shell?cwd=${encodeURIComponent(repoPath)}`,
    },
    {
      id: 'open-git-tab',
      label: 'Open full Git tab',
      icon: GitBranch,
      to: `/apps/${app.id}/git`,
    },
    {
      id: 'reset-origin',
      label: `Reset to origin/${gitInfo?.baseBranch || 'main'}`,
      icon: RotateCcw,
      tone: 'danger',
      title: flags.resetTitle,
      disabled: actionBusy || flags.nothingToReset,
      onSelect: () => setResetConfirm(true),
    },
  ];

  const showUpdateButton = updateState.canUpdate && !updateState.needsRecovery && (updateState.shouldOfferUpdate || !canRecoverWorldSave);
  const updateButtonPrimary = updateState.shouldOfferUpdate;

  return (
    <section
      aria-label={app.name}
      className={`rounded-xl border border-port-border bg-port-card p-4 flex flex-col gap-3 min-w-0 ${refreshing ? 'opacity-75' : ''}`}
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Link
              to={`/apps/${app.id}/git`}
              className="text-sm font-semibold text-port-text hover:text-port-accent truncate"
            >
              {app.name}
            </Link>
            <OriginRepoLink repository={primary?.origin} />
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Pill tone={badgeTone} size="xs">{badgeLabel}</Pill>
          <button
            type="button"
            onClick={() => onRefreshApp(app.id)}
            disabled={refreshing}
            aria-label={`Refresh ${app.name} git status`}
            title={`Refresh ${app.name} git status`}
            className={ICON_BTN_CLS}
          >
            <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Branch & state */}
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <Pill tone="accent" size="xs" icon={GitBranch} mono>
          {branchLabel}{shortHead ? ` @ ${shortHead}` : ''}
        </Pill>
        {summary.isOffDefault && (
          <Pill tone="muted" size="xs" mono>default: {gitInfo.baseBranch}</Pill>
        )}
        {flags.isClean ? (
          <Pill tone="success" size="xs">Clean</Pill>
        ) : summary.isDirty ? (
          <Pill tone="warning" size="xs">
            {primary?.submodulesOnly ? 'Submodules drift' : `${files.length} changed`}
          </Pill>
        ) : (
          <Pill tone="muted" size="xs">Worktree unknown</Pill>
        )}
        {pendingOps.map((op) => (
          <Pill key={op} tone="error" size="xs">{op} in progress</Pill>
        ))}
        {(originAhead > 0 || originBehind > 0) && (
          <Pill tone={originBehind > 0 ? 'warning' : 'accent'} size="xs" mono>
            origin {originAhead > 0 ? `+${originAhead}` : ''}{originAhead > 0 && originBehind > 0 ? '/' : ''}{originBehind > 0 ? `-${originBehind}` : ''}
          </Pill>
        )}
        {forkComparison && (forkComparison.ahead > 0 || forkComparison.behind > 0) && (
          <Pill tone={forkComparison.state === 'diverged' ? 'error' : 'warning'} size="xs" mono>
            fork {forkComparison.ahead > 0 ? `+${forkComparison.ahead}` : ''}{forkComparison.ahead > 0 && forkComparison.behind > 0 ? '/' : ''}{forkComparison.behind > 0 ? `-${forkComparison.behind}` : ''}
          </Pill>
        )}
        {updateState.companions.length > 0 && (
          <Pill tone={companionIssues.length > 0 ? 'warning' : 'muted'} size="xs">
            {companionIssues.length > 0
              ? `${companionIssues.length} companion${companionIssues.length === 1 ? '' : 's'} need attention`
              : `${updateState.companions.length} companion${updateState.companions.length === 1 ? '' : 's'}`}
          </Pill>
        )}
      </div>

      {latestCommit && (
        <p className="text-xs text-port-text-muted truncate" title={latestCommit.message}>
          <code className="font-mono text-port-text-subtle mr-1.5">{latestCommit.hash}</code>
          {latestCommit.message}
        </p>
      )}

      {/* Partial/remote warnings */}
      {(data.repositorySourcesError || data.branchesError || primary?.remoteError || primary?.upstreamError) && (
        <div className="space-y-1">
          {data.repositorySourcesError && (
            <p role="status" className="flex items-start gap-1.5 text-xs text-port-warning">
              <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              {data.repositorySourcesError}
            </p>
          )}
          {data.branchesError && (
            <p role="status" className="flex items-start gap-1.5 text-xs text-port-warning">
              <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              {data.branchesError}
            </p>
          )}
          {primary?.remoteError && (
            <p role="status" className="flex items-start gap-1.5 text-xs text-port-warning">
              <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              {primary.remoteError}
            </p>
          )}
          {primary?.upstreamError && (
            <p role="status" className="flex items-start gap-1.5 text-xs text-port-text-muted">
              {primary.upstreamError}
            </p>
          )}
        </div>
      )}

      {/* Quick-inspect toggles */}
      {(files.length > 0 || branches.length > 0) && (
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {files.length > 0 && (
            <button
              type="button"
              onClick={() => setFilesOpen((open) => !open)}
              aria-expanded={filesOpen}
              className="inline-flex items-center gap-1 text-port-text-muted hover:text-port-text"
            >
              {filesOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
              Changed files ({files.length})
            </button>
          )}
          {branches.length > 0 && (
            <button
              type="button"
              onClick={() => setBranchesOpen((open) => !open)}
              aria-expanded={branchesOpen}
              className="inline-flex items-center gap-1 text-port-text-muted hover:text-port-text"
            >
              {branchesOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
              Branches ({branches.length}{flags.localMergedCount > 0 ? ` · ${flags.localMergedCount} merged` : ''})
            </button>
          )}
        </div>
      )}

      {filesOpen && files.length > 0 && (
        <div className="rounded-lg border border-port-border bg-port-bg p-2.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-port-text-muted">Working tree changes</span>
            <button
              type="button"
              onClick={handleViewDiff}
              disabled={loadingDiff}
              className="text-xs text-port-accent hover:underline inline-flex items-center gap-1 disabled:opacity-50"
            >
              <FileText size={12} aria-hidden="true" />
              {loadingDiff ? 'Loading diff…' : 'View diff'}
            </button>
          </div>
          <ul className="max-h-40 overflow-auto space-y-1">
            {files.map((file) => (
              <li key={file.path} className="flex items-center gap-2 text-xs font-mono min-w-0">
                <span className={`truncate flex-1 ${file.staged ? 'text-port-success' : 'text-port-text'}`}>
                  {file.origPath ? `${file.origPath} → ${file.path}` : file.path}
                </span>
                <span className="text-port-text-muted shrink-0">{file.status}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {branchesOpen && branches.length > 0 && (
        <div className="rounded-lg border border-port-border bg-port-bg p-2.5 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-port-text-muted">Local branches</span>
            {flags.localMergedCount > 0 && !cleanupConfirm && (
              <button
                type="button"
                onClick={() => setCleanupConfirm(true)}
                disabled={Boolean(cleaningUp)}
                className="text-xs text-port-warning hover:text-port-error inline-flex items-center gap-1 disabled:opacity-50"
              >
                <Trash2 size={12} aria-hidden="true" />
                Clean {flags.localMergedCount} merged
              </button>
            )}
          </div>
          <div className="max-h-40 overflow-auto space-y-1">
            {branches.map((branch) => (
              <div key={branch.name} className="flex flex-wrap items-center justify-between gap-1.5 py-1 px-1.5 rounded bg-port-card/60">
                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                  <GitBranch size={12} className={branch.current ? 'text-port-accent shrink-0' : 'text-port-text-muted shrink-0'} aria-hidden="true" />
                  <span className={`text-xs font-mono truncate ${branch.current ? 'text-port-accent font-medium' : 'text-port-text'}`}>
                    {branch.name}
                  </span>
                  {branch.merged && <Pill tone="success" size="xs">merged</Pill>}
                  {branch.worktree && <Pill tone="muted" size="xs">worktree</Pill>}
                  {branch.tracking && (branch.ahead > 0 || branch.behind > 0) && (
                    <span className="text-[11px] font-mono text-port-text-muted shrink-0">
                      {branch.ahead > 0 && <span className="text-port-success">+{branch.ahead}</span>}
                      {branch.ahead > 0 && branch.behind > 0 && '/'}
                      {branch.behind > 0 && <span className="text-port-warning">-{branch.behind}</span>}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {!branch.current && (
                    <button
                      type="button"
                      onClick={() => handleBranchAction(branch.name, 'checkout', () => checkoutBranch(repoPath, branch.name))}
                      disabled={Boolean(branchBusy)}
                      aria-label={`Checkout ${branch.name}`}
                      title={`Checkout ${branch.name}`}
                      className="min-h-[28px] min-w-[28px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] inline-flex items-center justify-center rounded text-port-text-muted hover:text-port-text hover:bg-port-bg disabled:opacity-50"
                    >
                      {branchBusy === `checkout:${branch.name}` ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Check size={12} aria-hidden="true" />}
                    </button>
                  )}
                  {branch.tracking && branch.ahead > 0 && (
                    <button
                      type="button"
                      onClick={() => handleBranchAction(branch.name, 'push', () => pushBranch(repoPath, branch.name))}
                      disabled={Boolean(branchBusy)}
                      aria-label={`Push ${branch.name}`}
                      title={`Push ${branch.name}`}
                      className="min-h-[28px] min-w-[28px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] inline-flex items-center justify-center rounded text-port-text-muted hover:text-port-success hover:bg-port-bg disabled:opacity-50"
                    >
                      {branchBusy === `push:${branch.name}` ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Upload size={12} aria-hidden="true" />}
                    </button>
                  )}
                  {branch.current && branch.tracking && (
                    <button
                      type="button"
                      onClick={() => handleBranchAction(branch.name, 'sync', () => syncBranch(repoPath, branch.name))}
                      disabled={Boolean(branchBusy)}
                      aria-label={`Sync ${branch.name}`}
                      title={`Sync ${branch.name}`}
                      className="min-h-[28px] min-w-[28px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] inline-flex items-center justify-center rounded text-port-text-muted hover:text-port-accent hover:bg-port-bg disabled:opacity-50"
                    >
                      {branchBusy === `sync:${branch.name}` ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <ArrowUpDown size={12} aria-hidden="true" />}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Scope repair & live update banners */}
      {scopeFailure && (
        <ForgeScopeFix
          appId={app.id}
          failure={scopeFailure}
          onDismiss={() => setScopeFailure(null)}
          onRefreshed={() => {
            setScopeFailure(null);
            toast('Token updated — retry the original action');
          }}
        />
      )}

      {showOperation && (
        <div className="space-y-2">
          <AppOperationBanner
            appName={app.name}
            type={operation?.type || 'update'}
            steps={operationSteps}
            error={operationError}
            completed={operationCompleted}
            completedMessage={isPortos && operation?.type === 'update' ? 'Reload this page before starting another update.' : undefined}
            restarting={portosRestarting}
            onDismiss={operationError || operationCompleted ? () => onDismissOperation?.(app.id) : undefined}
            actions={showGenericRetry ? (
              <button
                type="button"
                onClick={handleRetryUpdate}
                disabled={actionBusy || updateRequested}
                className={`port-btn port-btn-secondary ${ACTION_BTN_CLS}`}
              >
                <RefreshCw size={13} aria-hidden="true" />
                Retry update
              </button>
            ) : undefined}
          />
          <UpdatePreflightActions
            appId={app.id}
            showSaveRecovery={showSaveRecovery}
            errorCode={operationErrorCode}
            waitingForWork={waitingForWork}
            isOperating={isOperating}
            disabled={actionBusy}
            onRetry={handleAcknowledgeAndRetry}
          />
        </div>
      )}

      {cleanupConfirm && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-port-warning/30 bg-port-warning/10 p-2">
          <span className="text-xs text-port-text">
            Delete {flags.localMergedCount} merged branch{flags.localMergedCount === 1 ? '' : 'es'} (local + remote{flags.localWorktreeMergedCount > 0 ? ' + worktrees' : ''})?
          </span>
          <ConfirmButtonPair
            confirmText="Delete merged"
            busyText="Deleting..."
            busy={cleaningUp}
            confirmDisabled={cleaningUp}
            ariaLabel={`Confirm delete merged branches for ${app.name}`}
            autoFocus
            onConfirm={handleCleanupMerged}
            onCancel={() => setCleanupConfirm(false)}
          />
        </div>
      )}

      {/* Compressed action bar */}
      <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-port-border">
        {canRecoverWorldSave && !updateState.needsRecovery && (!updateState.shouldOfferUpdate || updateState.forkNeedsSync) && (
          <button
            type="button"
            onClick={() => setUpdateIntent({ syncFork: false })}
            disabled={!updateState.canUpdate || actionBusy || (updateRequested && !showSaveRecovery)}
            className={`port-btn port-btn-secondary ${ACTION_BTN_CLS}`}
          >
            <Download size={13} aria-hidden="true" />
            {updateState.forkNeedsSync ? 'Update from branch' : 'Check saves & update'}
          </button>
        )}

        {showUpdateButton && (
          <button
            type="button"
            onClick={() => setUpdateIntent({ syncFork: updateState.forkNeedsSync })}
            disabled={!updateState.canUpdate || actionBusy || updateRequested}
            className={`port-btn ${updateButtonPrimary ? 'port-btn-primary' : 'port-btn-secondary'} ${ACTION_BTN_CLS}`}
          >
            {updating ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Download size={13} aria-hidden="true" />}
            {updating ? 'Updating...' : updateRequested ? 'Reload to update' : updateState.primaryLabel}
          </button>
        )}

        {repositoryForkPushable(primary) && (
          <button
            type="button"
            onClick={handleSyncFork}
            disabled={actionBusy || updateRequested || updateState.forkDiverged}
            title={updateState.forkDiverged
              ? 'Reconcile the fork commits on GitHub before syncing'
              : 'Fast-forward the GitHub fork only; does not touch the checkout or restart the app'}
            className={`port-btn port-btn-secondary ${ACTION_BTN_CLS}`}
          >
            <GitFork size={13} className={syncingFork ? 'animate-pulse' : ''} aria-hidden="true" />
            {updateState.forkDiverged ? 'Fork diverged' : syncingFork ? 'Syncing...' : 'Sync fork'}
          </button>
        )}

        <button
          type="button"
          onClick={handleFetchBranches}
          disabled={actionBusy || !flags.isRepo}
          className={`port-btn port-btn-secondary ${ACTION_BTN_CLS}`}
        >
          {fetching ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Download size={13} aria-hidden="true" />}
          {fetching ? 'Fetching...' : 'Fetch branches'}
        </button>

        <button
          type="button"
          onClick={handleOpenPullRequest}
          disabled={openingPr || actionBusy || !flags.isRepo || flags.nothingForPullRequest}
          title={flags.pullRequestTitle}
          className={`port-btn port-btn-tint ${ACTION_BTN_CLS}`}
        >
          {openingPr ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Rocket size={13} aria-hidden="true" />}
          {openingPr ? 'Queuing...' : 'Open PR'}
        </button>

        <GitRecoveryAction
          appId={app.id}
          appName={app.name}
          disabled={actionBusy || updateRequested}
          modalTitleId={`git-recovery-title-${app.id}`}
          buttonClassName={`port-btn ${updateState.needsRecovery ? 'port-btn-primary' : 'port-btn-secondary'} ${ACTION_BTN_CLS}`}
        />

        <button
          type="button"
          onClick={handleReconcile}
          disabled={reconciling}
          title="Queue a branch-reconcile agent to merge, push, or retire leftover branches"
          className={`port-btn port-btn-secondary ${ACTION_BTN_CLS}`}
        >
          {reconciling ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <GitMerge size={13} aria-hidden="true" />}
          {reconciling ? 'Queuing...' : 'Reconcile'}
        </button>

        <OverflowMenu
          label={`More git actions for ${app.name}`}
          items={menuItems}
          className="ml-auto"
          triggerClassName={ICON_BTN_CLS}
        />
      </div>

      {/* Modals */}
      <RepositoryUpdateModal
        open={Boolean(updateIntent)}
        appName={app.name}
        syncFork={syncUpdate}
        runtimeBranch={updateState.runtimeBranch}
        canRecoverWorldSave={canRecoverWorldSave}
        companionCount={updateState.companions.length}
        restartsApp={data.repositorySources?.updateRestartsApp}
        confirmDisabled={actionBusy || (updateRequested && !canRetrySaveCheck)}
        onClose={() => setUpdateIntent(null)}
        onConfirm={handleConfirmUpdate}
      />

      <ConfirmModal
        open={resetConfirm}
        onClose={() => setResetConfirm(false)}
        titleId={`git-reset-modal-title-${app.id}`}
        icon={<RotateCcw size={18} className="text-port-error" aria-hidden="true" />}
        title={`Reset ${app.name} to origin/${gitInfo?.baseBranch || 'main'}`}
        tone="error"
        confirmLabel={resetting ? 'Resetting...' : 'Discard and reset'}
        onConfirm={handleResetToDefault}
        busy={resetting}
      >
        <p className="text-sm text-port-text">
          Fetches origin, switches to the default branch, and hard-resets it to the remote.
        </p>
        <ul className="text-sm text-port-text-muted space-y-1.5 ml-4 list-disc">
          <li>Discards {flags.dirtyCount} uncommitted file change{flags.dirtyCount === 1 ? '' : 's'}</li>
          <li>Discards any local commits on {gitInfo?.baseBranch || 'main'} that origin does not have</li>
          <li>Keeps untracked files and every other local branch</li>
        </ul>
        <p className="text-xs text-port-text-subtle">
          The commit you are on now is reported after the reset, so <code>git reset --hard &lt;sha&gt;</code> can undo this.
        </p>
      </ConfirmModal>

      <Modal
        open={diffOpen}
        onClose={() => setDiffOpen(false)}
        size="xl"
        ariaLabelledBy={`git-diff-modal-title-${app.id}`}
        panelClassName="bg-port-card border border-port-border rounded-xl overflow-hidden max-h-[85dvh] flex flex-col"
        backdropClassName="bg-black/50"
      >
        <div className="flex items-center justify-between border-b border-port-border p-4">
          <h3 id={`git-diff-modal-title-${app.id}`} className="font-medium text-port-text">
            {app.name} diff
          </h3>
          <button
            type="button"
            onClick={() => setDiffOpen(false)}
            aria-label="Close diff"
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-port-text-muted hover:text-port-text"
          >
            ×
          </button>
        </div>
        <div className="overflow-auto p-4 space-y-4">
          {diffs.length === 0 ? (
            <p className="text-sm text-port-text-muted">No textual diff available.</p>
          ) : diffs.map(({ label, diff }) => (
            <div key={label} className="space-y-1.5">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-port-text-muted">{label}</h4>
              <pre className="rounded-lg border border-port-border bg-port-bg p-3 text-xs font-mono text-port-text overflow-auto whitespace-pre">
                {diff}
              </pre>
            </div>
          ))}
        </div>
      </Modal>
    </section>
  );
}
