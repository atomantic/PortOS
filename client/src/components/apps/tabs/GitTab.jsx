import { useState, useRef, useEffect } from 'react';
import BrailleSpinner from '../../BrailleSpinner';
import ListLoadError from '../../ui/ListLoadError';
import useMounted from '../../../hooks/useMounted';
import useSingleFlight from '../../../hooks/useSingleFlight';
import { createCommit } from '../../../services/apiGit.js';
import { PORTOS_APP_ID } from '../../../lib/appIdentity.js';
import ManagedPackagesTab from './ManagedPackagesTab';
import RepositorySourcePanel from './RepositorySourcePanel';
import useGitRepoData from './git/useGitRepoData';
import useBranchActions from './git/useBranchActions';
import GitActionsBar from './git/GitActionsBar';
import ReleaseStatusPanel from './git/ReleaseStatusPanel';
import GitStatusPanel from './git/GitStatusPanel';
import CommitComposer from './git/CommitComposer';
import GitHistoryPanel from './git/GitHistoryPanel';
import LocalBranchesPanel from './git/LocalBranchesPanel';
import RemoteBranchesPanel from './git/RemoteBranchesPanel';

// A managed app's Git tab. This component owns the repo reads, branch-row
// state, and the cross-panel busy flags that gate Rebase & push. A reload keeps
// the panels mounted, so list scroll and focus survive it. Each panel under
// `./git/` owns the state only it uses.
export default function GitTab({ appId, app, appName, repoPath, onRefresh }) {
  const repo = useGitRepoData(repoPath);
  const { gitInfo, gitInfoError, loading, branches, loadGitData, loadGitInfo, loadRemoteBranches } = repo;
  const branchActions = useBranchActions({
    appId,
    appName,
    repoPath,
    setBranches: repo.setBranches,
    setRemoteBranches: repo.setRemoteBranches,
    loadGitInfo,
  });
  const [rebasingAndPushing, setRebasingAndPushing] = useState(false);
  const [committing, setCommitting] = useState(false);
  // The unsent commit message, kept in a ref so typing re-renders only the
  // composer. The composer unmounts when nothing is staged, and the draft must
  // survive that.
  const commitDraftRef = useRef('');
  const mountedRef = useMounted();
  const statusError = gitInfoError
    ? <ListLoadError what="git status" error={gitInfoError} onRetry={loadGitInfo} retrying={loading} />
    : null;
  // A draft belongs to one repo: switching repos in place must not carry the
  // previous repo's unsent message into the next commit.
  useEffect(() => { commitDraftRef.current = ''; }, [repoPath]);

  // Single-flight is a synchronous guard: a second submit before the disabled
  // state commits is dropped rather than creating a duplicate commit.
  const handleCommit = useSingleFlight(async (message, clearDraft) => {
    setCommitting(true);
    // Keep the typed message when the commit fails (hook, identity, lock) so
    // it can be retried without retyping.
    const committed = await createCommit(repoPath, message).then(() => true, () => false);
    // Unmounted mid-commit: the tab's state and repo reads are gone with it.
    if (!mountedRef.current) return;
    if (committed) clearDraft();
    setCommitting(false);
    await loadGitInfo();
  });

  if (!repoPath) {
    return (
      <div className="bg-port-card border border-port-border rounded-xl p-8 text-center text-gray-500">
        No repository path configured for this app
      </div>
    );
  }

  return (
    <fieldset disabled={rebasingAndPushing} className="min-w-0 space-y-6">
      <RepositorySourcePanel
        key={appId}
        appId={appId}
        appName={appName}
        canRecoverWorldSave={app?.pm2ProcessNames?.includes('eidoverse-worlds') ?? false}
        refreshKey={repo.sourceRefreshKey}
        hasLocalChanges={Boolean(gitInfo?.status?.files?.length)}
        onUpdated={() => loadGitData({ includeRemote: true })}
      />

      {appId !== PORTOS_APP_ID && app?.dependencyState?.length > 0 && (
        <div className="rounded-xl border border-port-border bg-port-card p-4">
          <ManagedPackagesTab app={app} onRefresh={onRefresh} />
        </div>
      )}

      <GitActionsBar
        appId={appId}
        appName={appName}
        repoPath={repoPath}
        gitInfo={gitInfo}
        branches={branches}
        otherWorkBusy={loading || committing || branchActions.busy}
        rebasingAndPushing={rebasingAndPushing}
        setRebasingAndPushing={setRebasingAndPushing}
        loadGitData={loadGitData}
        loadGitInfo={loadGitInfo}
        bumpSourceRefresh={repo.bumpSourceRefresh}
      />

      {!gitInfo ? (
        statusError || <div className="text-center py-8"><BrailleSpinner text="Loading git info" /></div>
      ) : gitInfo.isRepo ? (
        <div className="space-y-6">
          {statusError}
          <ReleaseStatusPanel
            appId={appId}
            appName={appName}
            repoPath={repoPath}
            gitInfo={gitInfo}
            branchComparison={repo.branchComparison}
          />

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="space-y-4">
              <GitStatusPanel repoPath={repoPath} gitInfo={gitInfo} loadGitInfo={loadGitInfo} />
              {gitInfo.status?.staged > 0 && (
                <CommitComposer key={repoPath} draftRef={commitDraftRef} committing={committing} onCommit={handleCommit} />
              )}
            </div>

            <div className="space-y-4">
              <GitHistoryPanel commits={gitInfo.recentCommits} />
              <LocalBranchesPanel
                appId={appId}
                branches={branches}
                branchesError={repo.branchesError}
                loading={loading}
                onRetry={() => loadGitData({ includeRemote: false })}
                actions={branchActions}
              />
            </div>
          </div>

          <RemoteBranchesPanel
            remoteBranches={repo.remoteBranches}
            remoteBranchesError={repo.remoteBranchesError}
            remoteBranchesStale={repo.remoteBranchesStale}
            loadingRemote={repo.loadingRemote}
            onRefresh={() => loadRemoteBranches({ force: true })}
            localWorktreeMergedCount={branches.filter(b => b.merged && b.worktree).length}
            actions={branchActions}
          />
        </div>
      ) : (
        <div className="bg-port-card border border-port-border rounded-xl p-8 text-center text-gray-500">
          Not a git repository
        </div>
      )}
    </fieldset>
  );
}
