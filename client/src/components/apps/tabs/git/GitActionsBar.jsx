import { useState } from 'react';
import { useNavigate } from '../../../../lib/router/index.js';
import { Download, Rocket, Upload, ArrowUpDown, RotateCcw, Terminal, Loader2 } from '../../../icons';
import toast from '../../../ui/Toast';
import ConfirmModal from '../../../ui/ConfirmModal';
import {
  updateBranches,
  pushAllBranches,
  rebaseAndPushDefaultBranch,
  resetToDefaultBranch,
} from '../../../../services/apiGit.js';
import { addCosTask, forceCosEvaluate } from '../../../../services/apiAgents.js';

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
    const result = await updateBranches(repoPath).catch(() => null);
    setUpdating(false);
    if (result) {
      const parts = [];
      for (const [key, val] of Object.entries(result)) {
        if (key !== 'currentBranch' && val) {
          const detail = val === 'skipped-diverged'
            ? 'diverged (local and remote both have commits; resolve before updating)'
            : val === 'skipped-other-tracking' ? 'skipped (tracks a different branch than this origin refresh)' : val;
          parts.push(`${key}: ${detail}`);
        }
      }
      const outcomes = Object.entries(result).filter(([key]) => key !== 'currentBranch').map(([, value]) => value);
      const message = `Branch update results — ${parts.join(', ')}`;
      if (outcomes.includes('failed')) toast.error(message);
      else if (outcomes.some(value => typeof value === 'string' && value.startsWith('skipped-'))) toast(message);
      else toast.success(message);
    }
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
    const result = await pushAllBranches(repoPath).catch(() => null);
    setPushingAll(false);
    if (result?.success) {
      toast.success(`Pushed ${result.pushed} branch${result.pushed === 1 ? '' : 'es'}`);
    } else if (result) {
      const branches = Object.entries(result.results || {});
      const names = (matches) => branches.filter(([, v]) => matches(v)).map(([name]) => name).join(', ');
      const parts = [
        ['Push failed for', names(v => !v.success && !v.timedOut && !v.notAttempted)],
        ['Push timed out for', names(v => v.timedOut)],
        ['Not attempted', names(v => v.notAttempted)],
        // Only worth repeating when the run stopped early.
        ...(branches.some(([, v]) => v.timedOut) ? [['Pushed', names(v => v.success)]] : []),
      ];
      toast.error(parts.filter(([, list]) => list).map(([label, list]) => `${label}: ${list}`).join('. '));
    }
    await loadGitInfo();
  };

  const handleRebaseAndPush = async () => {
    if (!repoPath || rebasingAndPushing) return;
    setRebasingAndPushing(true);
    const result = await rebaseAndPushDefaultBranch(repoPath, { silent: true }).catch(error => {
      toast.error(error.message || 'Rebase & push failed');
      return null;
    });
    if (result?.success) toast.success(`Rebased and pushed ${result.branch}`);
    else if (result?.error) toast.error(result.error);
    await loadGitInfo();
    setRebasingAndPushing(false);
  };

  const handleOpenPullRequest = async () => {
    if (!appId || !repoPath || openingPullRequest) return;
    setOpeningPullRequest(true);
    const result = await addCosTask({
      app: appId,
      description: `Open a PR for pending Git work in ${appName}`,
      workflow: 'app-checkout-pr',
      prCompletion: 'review-then-merge',
      prompt: `Deliver pending work from the managed app repository at ${repoPath}. Inspect the current checkout's staged, unstaged and untracked work and commits not integrated into the default branch. Fetch origin and check whether that work is already integrated. If so, report that no PR is needed. This button is the user's explicit request to deliver the pending checkout work; untracked files are candidates, not automatically out of scope. Validate project-generated scaffolds against the actual build schemes, tests, existing helpers and repository history. If a requested helper is needed but broken, adapt and verify it rather than merely refusing to commit it. If the only pending files are obsolete or superseded, explain why no PR is needed and leave those files untouched. Preserve backups and active or unrelated work, including existing stashes and other branches. If the work belongs to an active session or its intended scope cannot be verified, stop without publishing it.
For an intended submodule update, preserve the exact prepared commit pointer in the parent repository; do not modify or push the submodule repository.
Use a named feature branch, never a direct push to the default branch. Commit only the intended changes, run the repository's verification, then push the feature branch and create or update a PR against the selected app's origin default branch. Run the configured review and merge only after review and current-head required CI pass. Do not force push, reset the user's checkout, change protections, drop stashes, or bypass gates. If delivery is blocked, preserve the work and report the branch or PR, the first failed step, and the specific decision or prerequisite needed to continue.`,
    }, { silent: true }).catch((err) => {
      toast.error(`Could not queue pull request agent: ${err.message}`);
      return null;
    });
    setOpeningPullRequest(false);
    if (result) {
      toast.success(`Pull request agent queued for ${appName} — check Chief of Staff → Tasks`);
      await forceCosEvaluate({ silent: true, hostControlOptional: true }).catch(() => null);
    }
  };

  // Destructive: throws away tracked edits and local commits on the default
  // branch. The pre-reset sha comes back in the result and is surfaced in the
  // toast, so a mistake is still recoverable with `git reset --hard <sha>`.
  const handleResetToDefault = async () => {
    if (!repoPath || resetting) return;
    setResetting(true);
    setResetConfirm(false);
    const result = await resetToDefaultBranch(repoPath, { silent: true }).catch((err) => {
      toast.error(`Reset failed: ${err.message}`);
      return null;
    });
    setResetting(false);
    if (result?.success) {
      // The server's counts, not the pre-click snapshot the dialog previewed.
      const from = result.previousBranch && result.previousBranch !== result.branch
        ? ` from ${result.previousBranch}`
        : '';
      toast.success(`Reset to origin/${result.branch}${from} — discarded ${result.discardedFiles} file change${result.discardedFiles === 1 ? '' : 's'}`);
      if (result.clearedOperations?.length) {
        toast(`Also cleared an in-progress ${result.clearedOperations.join(' and ')}`, { icon: '🧹' });
      }
      if (result.previousHead) {
        toast(`Previous state was ${result.previousHead.slice(0, 7)} — git reset --hard ${result.previousHead.slice(0, 7)} to undo`, { icon: '↩️' });
      }
      if (!result.fetched) {
        toast('Could not reach origin — reset to the last fetched state', { icon: '⚠️' });
      }
      await loadGitData({ includeRemote: true });
    }
  };

  const isRepo = Boolean(gitInfo?.isRepo);
  const isClean = gitInfo?.status?.clean === true;
  const onDefaultBranch = Boolean(gitInfo?.branch && gitInfo?.baseBranch && gitInfo.branch === gitInfo.baseBranch);
  const originComparison = gitInfo?.originComparison;
  const aheadOfOrigin = (originComparison?.ahead ?? 0) > 0;
  const notAheadOfOrigin = originComparison != null && originComparison.ahead === 0;
  const syncedWithOrigin = notAheadOfOrigin && originComparison.behind === 0;

  // Untracked files are the ones a reset KEEPS, so they must not be counted in
  // what it says it will discard — the dialog claims both things two rows apart.
  const dirtyCount = gitInfo?.status?.files?.filter(f => f.status !== 'untracked').length || 0;
  // Treat missing status/files as potentially dirty so a partial payload never
  // disables recovery.
  const hasTrackedChanges = gitInfo?.status?.clean === false
    ? (Array.isArray(gitInfo.status.files) ? dirtyCount > 0 : true)
    : !isClean;

  // Exclude branches held by another linked worktree to match server `pushAll`.
  const pushableBranches = branches.filter(b => !b.worktree && b.tracking && b.ahead > 0);
  const hasPushableBranches = pushableBranches.length > 0;

  const actionBusy = rebasingAndPushing || otherWorkBusy || updating || pushingAll || resetting;
  // Require an explicit empty pendingOperations array before treating reset as
  // a no-op: an empty cherry-pick or other paused sequencer operation leaves a
  // clean, synced tree that still needs Reset to origin to clear.
  const noPendingOperations = Array.isArray(gitInfo?.pendingOperations) && gitInfo.pendingOperations.length === 0;
  const nothingForPullRequest = isClean && onDefaultBranch && notAheadOfOrigin;
  const nothingToReset = !hasTrackedChanges && onDefaultBranch && syncedWithOrigin && noPendingOperations;

  const pushTitle = hasPushableBranches
    ? `Push ${pushableBranches.length} branch${pushableBranches.length === 1 ? '' : 'es'} with unpushed commits (${pushableBranches.map(b => b.name).join(', ')})`
    : 'Nothing to push — no local branches are ahead of origin';
  const pullRequestTitle = nothingForPullRequest
    ? `No local changes or commits on ${gitInfo.baseBranch} to open a PR for`
    : 'Have an agent commit, push, review, and merge the current repository work through a pull request';
  const resetTitle = nothingToReset
    ? (isClean
      ? `Already clean and synced with origin/${gitInfo.baseBranch}`
      : `Already synced with origin/${gitInfo.baseBranch} (reset keeps untracked files)`)
    : "Discard local changes and match origin's default branch";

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
