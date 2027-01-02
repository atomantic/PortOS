import { useState } from 'react';
import { useNavigate } from '../../../../lib/router/index.js';
import { Download, Rocket, Upload, ArrowUpDown, RotateCcw, Terminal, Loader2 } from '../../../icons';
import ConfirmModal from '../../../ui/ConfirmModal';
import {
  deriveGitCheckoutFlags,
  runFetchBranches,
  runPushAllBranches,
  runRebaseAndPush,
  queueAppPullRequestAgent,
  runResetToDefault,
} from './gitCheckoutActions.js';

// The "Git Status" header: repo-wide actions (rebase & push, push all, PR agent,
// fetch, terminal, reset to origin) and the reset confirmation. It renders
// outside the loading spinner, so its own in-flight flags live here.
// `rebasingAndPushing` is the parent's because it disables the whole tab.
export default function GitActionsBar({
  appId,
  appName,
  repoPath,
  gitInfo,
  branches,
  otherWorkBusy,
  rebasingAndPushing,
  setRebasingAndPushing,
  loadGitData,
  loadGitInfo,
  bumpSourceRefresh,
}) {
  const navigate = useNavigate();
  const [updating, setUpdating] = useState(false);
  const [pushingAll, setPushingAll] = useState(false);
  const [openingPullRequest, setOpeningPullRequest] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetConfirm, setResetConfirm] = useState(false);

  const handleUpdateBranches = async () => {
    if (!repoPath || actionBusy || !isRepo) return;
    setUpdating(true);
    await runFetchBranches(repoPath);
    setUpdating(false);
    await loadGitData({ includeRemote: true });
    bumpSourceRefresh();
  };

  const handleOpenTerminal = () => {
    if (!repoPath) return;
    navigate(`/shell?cwd=${encodeURIComponent(repoPath)}`);
  };

  const handlePushAll = async () => {
    if (!repoPath || pushingAll) return;
    setPushingAll(true);
    await runPushAllBranches(repoPath);
    setPushingAll(false);
    await loadGitInfo();
  };

  const handleRebaseAndPush = async () => {
    if (!repoPath || rebasingAndPushing) return;
    setRebasingAndPushing(true);
    await runRebaseAndPush(repoPath);
    await loadGitInfo();
    setRebasingAndPushing(false);
  };

  const handleOpenPullRequest = async () => {
    if (!appId || !repoPath || openingPullRequest) return;
    setOpeningPullRequest(true);
    await queueAppPullRequestAgent({ appId, appName, repoPath });
    setOpeningPullRequest(false);
  };

  // Destructive: throws away tracked edits and local commits on the default
  // branch. The pre-reset sha comes back in the result and is surfaced in the
  // toast, so a mistake is still recoverable with `git reset --hard <sha>`.
  const handleResetToDefault = async () => {
    if (!repoPath || resetting) return;
    setResetting(true);
    setResetConfirm(false);
    const result = await runResetToDefault(repoPath);
    setResetting(false);
    if (result?.success) {
      await loadGitData({ includeRemote: true });
    }
  };

  const {
    isRepo,
    isClean,
    onDefaultBranch,
    aheadOfOrigin,
    dirtyCount,
    hasPushableBranches,
    nothingForPullRequest,
    nothingToReset,
    pushTitle,
    pullRequestTitle,
    resetTitle,
  } = deriveGitCheckoutFlags(gitInfo, branches);

  const actionBusy = rebasingAndPushing || otherWorkBusy || updating || pushingAll || resetting;

  return (
    <>
      {/* Wraps rather than overflows: three actions no longer fit one phone row. */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-white">Git Status</h2>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={handleRebaseAndPush}
            disabled={actionBusy || !isRepo || !isClean || !onDefaultBranch || !aheadOfOrigin}
            title="Rebase local default-branch commits onto origin, then push; requires a clean checkout ahead of origin"
            className="flex min-h-[40px] items-center gap-1.5 px-3 py-2 bg-port-card border border-port-border rounded-lg text-sm text-gray-300 hover:text-white hover:border-port-accent disabled:opacity-50"
          >
            {rebasingAndPushing ? <Loader2 size={16} className="animate-spin" /> : <ArrowUpDown size={16} />}
            {rebasingAndPushing ? 'Rebasing & pushing...' : 'Rebase & push'}
          </button>
          <button
            onClick={handlePushAll}
            disabled={actionBusy || !isRepo || !hasPushableBranches}
            title={pushTitle}
            className="flex items-center gap-1.5 px-3 py-2 bg-port-card border border-port-border rounded-lg text-sm text-gray-300 hover:text-white hover:border-port-success disabled:opacity-50"
          >
            {pushingAll ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}
            {pushingAll ? 'Pushing...' : 'Push'}
          </button>
          <button
            onClick={handleOpenPullRequest}
            disabled={openingPullRequest || actionBusy || !isRepo || nothingForPullRequest}
            title={pullRequestTitle}
            className="port-btn port-btn-tint flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm disabled:opacity-50"
          >
            {openingPullRequest ? <Loader2 size={16} className="animate-spin" /> : <Rocket size={16} />}
            {openingPullRequest ? 'Queuing PR agent...' : 'Open PR with agent'}
          </button>
          <button
            onClick={handleUpdateBranches}
            disabled={actionBusy || !isRepo}
            className="flex items-center gap-1.5 px-3 py-2 bg-port-card border border-port-border rounded-lg text-sm text-gray-300 hover:text-white hover:border-port-accent disabled:opacity-50"
          >
            {updating ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
            {updating ? 'Fetching...' : 'Fetch branches'}
          </button>
          <button
            onClick={handleOpenTerminal}
            disabled={!repoPath}
            title="Open shell terminal in this app directory"
            className="flex items-center gap-1.5 px-3 py-2 bg-port-card border border-port-border rounded-lg text-sm text-gray-300 hover:text-white hover:border-port-accent disabled:opacity-50"
          >
            <Terminal size={16} />
            Open terminal
          </button>
          <button
            onClick={() => {
              setResetConfirm(true);
              // The dialog names how many files it is about to destroy, so it
              // reads fresh state rather than whatever the last poll left.
              loadGitInfo();
            }}
            disabled={actionBusy || !isRepo || nothingToReset}
            title={resetTitle}
            className="flex items-center gap-1.5 px-3 py-2 bg-port-card border border-port-border rounded-lg text-sm text-gray-300 hover:text-white hover:border-port-error disabled:opacity-50"
          >
            <RotateCcw size={16} className={resetting ? 'animate-spin' : ''} />
            {resetting ? 'Resetting...' : 'Reset to origin'}
          </button>
        </div>
      </div>

      {/* Destructive, so it spells out what goes and what survives rather than
          asking "are you sure?". */}
      <ConfirmModal
        open={resetConfirm}
        onClose={() => setResetConfirm(false)}
        titleId="git-reset-modal-title"
        icon={<RotateCcw size={18} className="text-port-error" />}
        title={`Reset ${appName} to origin/${gitInfo?.baseBranch || 'main'}`}
        tone="error"
        confirmLabel={resetting ? 'Resetting...' : 'Discard and reset'}
        onConfirm={handleResetToDefault}
        busy={resetting}
      >
        <p className="text-sm text-gray-300">
          Fetches origin, switches to the default branch, and hard-resets it to the remote.
        </p>
        <ul className="text-sm text-gray-400 space-y-1.5 ml-4 list-disc">
          <li>Discards {dirtyCount} uncommitted file change{dirtyCount === 1 ? '' : 's'}</li>
          <li>Discards any local commits on {gitInfo?.baseBranch || 'main'} that origin does not have</li>
          <li>Keeps untracked files and every other local branch</li>
        </ul>
        <p className="text-xs text-gray-500">
          The commit you are on now is reported after the reset, so <code>git reset --hard &lt;sha&gt;</code> can undo this.
        </p>
      </ConfirmModal>
    </>
  );
}
