import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';

const mockNavigate = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/router/index.js', () => ({
  useNavigate: () => mockNavigate,
}));

// Mock the API surface GitTab calls on mount + when opening the diff modal.
vi.mock('../../../services/apiGit.js', () => ({
  getGitInfo: vi.fn(),
  getBranches: vi.fn(),
  getBranchComparison: vi.fn(),
  getRemoteBranches: vi.fn(),
  updateBranches: vi.fn(),
  pushAllBranches: vi.fn(),
  rebaseAndPushDefaultBranch: vi.fn(),
  getGitDiff: vi.fn(),
  mergeBranch: vi.fn(),
  syncBranch: vi.fn(),
  stageFiles: vi.fn(),
  unstageFiles: vi.fn(),
  cleanupMergedBranches: vi.fn(),
  resetToDefaultBranch: vi.fn(),
  createCommit: vi.fn(),
}));
vi.mock('../../../services/apiAgents.js', () => ({
  addCosTask: vi.fn(),
  forceCosEvaluate: vi.fn(),
  triggerCosOnDemandTask: vi.fn(),
}));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: toast }));
vi.mock('./RepositorySourcePanel', () => ({
  default: ({ appId, refreshKey }) => (
    <div data-testid="repository-source-panel" data-refresh-key={refreshKey}>{appId}</div>
  ),
}));

import {
  getGitInfo,
  getBranches,
  getBranchComparison,
  getRemoteBranches,
  updateBranches,
  getGitDiff,
  mergeBranch,
  syncBranch,
  unstageFiles,
  stageFiles,
  cleanupMergedBranches,
  resetToDefaultBranch,
  rebaseAndPushDefaultBranch,
  pushAllBranches,
  createCommit,
} from '../../../services/apiGit.js';
import { addCosTask, forceCosEvaluate, triggerCosOnDemandTask } from '../../../services/apiAgents.js';
import GitTab from './GitTab';

const GIT_INFO = {
  isRepo: true,
  branch: 'dev',
  baseBranch: 'main',
  devBranch: 'dev',
  diffStats: { files: 1 },
  status: { files: [{ path: 'a.js', status: 'M', staged: false }] },
};

const COMPARISON = {
  ahead: 2,
  stats: { insertions: 10, deletions: 3, files: 1 },
  commits: [{ hash: 'abc1234', message: 'do a thing' }],
};

beforeEach(() => {
  getGitInfo.mockResolvedValue(GIT_INFO);
  getBranches.mockResolvedValue({ branches: [] });
  getBranchComparison.mockResolvedValue(COMPARISON);
  getRemoteBranches.mockResolvedValue({ branches: [], defaultBranch: 'main' });
  updateBranches.mockResolvedValue({ currentBranch: 'main', main: 'up to date' });
  getGitDiff.mockResolvedValue({ diff: '@@ -1 +1 @@\n-old\n+new' });
  cleanupMergedBranches.mockResolvedValue({ deleted: [], skipped: [] });
  resetToDefaultBranch.mockResolvedValue({ success: true, branch: 'main', previousBranch: 'main', previousHead: 'b'.repeat(40), head: 'a'.repeat(40), discardedFiles: 1, fetched: true });
  addCosTask.mockResolvedValue({ id: 'task-pr-1' });
  forceCosEvaluate.mockResolvedValue({ success: true });
  triggerCosOnDemandTask.mockResolvedValue({ success: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('GitTab branch updates', () => {
  it.each([
    ['failed', 'error'],
    ['skipped-dirty', 'neutral'],
    ['skipped-worktree', 'neutral'],
    ['skipped-gone', 'neutral'],
    ['skipped-diverged', 'neutral'],
    ['skipped-other-tracking', 'neutral'],
    ['updated', 'success'],
  ])('reports %s branch outcomes with the appropriate toast', async (outcome, kind) => {
    updateBranches.mockResolvedValue({ currentBranch: 'main', main: 'updated', feature: outcome });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fetch branches' }));
    const detail = outcome === 'skipped-diverged'
      ? 'diverged (local and remote both have commits; resolve before updating)'
      : outcome === 'skipped-other-tracking' ? 'skipped (tracks a different branch than this origin refresh)' : outcome;
    const message = `Branch update results — main: updated, feature: ${detail}`;
    await waitFor(() => expect(kind === 'neutral' ? toast : toast[kind]).toHaveBeenCalledWith(message));
    if (kind !== 'success') expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('GitTab rebase and push', () => {
  const aheadDefault = {
    ...GIT_INFO, branch: 'main', status: { clean: true, files: [] }, originComparison: { ahead: 1, behind: 11 },
  };

  it('rebases and pushes a clean diverged default branch and refreshes the source counts', async () => {
    getGitInfo.mockResolvedValue(aheadDefault);
    let finish;
    rebaseAndPushDefaultBranch.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);
    const button = await screen.findByRole('button', { name: 'Rebase & push' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByRole('button', { name: 'Rebasing & pushing...' })).toBeDisabled();
    expect(rebaseAndPushDefaultBranch).toHaveBeenCalledWith('/repo', { silent: true });
    getGitInfo.mockResolvedValue({ ...aheadDefault, originComparison: { ahead: 0, behind: 0 } });
    await act(async () => finish({ success: true, branch: 'main' }));
    await waitFor(() => expect(screen.getByTestId('repository-source-panel')).toHaveAttribute('data-refresh-key', '1'));
    expect(screen.getByRole('button', { name: 'Rebase & push' })).toBeDisabled();
  });

  it.each([
    { branch: 'feature/work' },
    { status: { clean: false, files: [{ path: 'a.js', status: 'M' }] } },
    { originComparison: { ahead: 0, behind: 3 } },
    { originComparison: null },
  ])('does not enable recovery outside a clean ahead default branch: %j', async (override) => {
    getGitInfo.mockResolvedValue({ ...aheadDefault, ...override });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);
    await screen.findByText('View Diff');
    expect(screen.getByRole('button', { name: 'Rebase & push' })).toBeDisabled();
  });
});

it('reloads status and shows the conflicted file when a merge is refused', async () => {
  getGitInfo.mockResolvedValueOnce({ ...GIT_INFO, status: { clean: true, files: [] } });
  getBranches.mockResolvedValue({ branches: [{ name: 'feature', current: false }] });
  const message = 'Merge in progress with conflicts in "example.txt". Resolve the conflicts and commit, or run git merge --abort.';
  mergeBranch.mockRejectedValueOnce(Object.assign(new Error(message), { code: 'GIT_MERGE_CONFLICT' }));
  render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

  fireEvent.click(await screen.findByRole('button', { name: 'Merge feature into current branch' }));
  getGitInfo.mockResolvedValue({
    ...GIT_INFO,
    pendingOperations: ['merge'],
    status: { clean: false, files: [{ path: 'example.txt', status: 'UU', staged: true }] }
  });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

  expect(await screen.findByText('example.txt')).toBeInTheDocument();
  expect(mergeBranch).toHaveBeenCalledWith('/repo', 'feature', { silent: true });
  expect(toast.error).toHaveBeenCalledWith(`Merge failed: ${message}`);
  expect(toast.success).not.toHaveBeenCalled();
});

describe('GitTab clean-on-origin action gating', () => {
  const cleanSyncedDefault = {
    isRepo: true,
    branch: 'main',
    baseBranch: 'main',
    devBranch: null,
    diffStats: { files: 0, insertions: 0, deletions: 0 },
    status: { clean: true, files: [], staged: 0, unstaged: 0 },
    originComparison: { ahead: 0, behind: 0 },
    pendingOperations: [],
  };

  it('disables mutation actions when clean and synced on the default branch, even if linked worktree branches are ahead', async () => {
    getGitInfo.mockResolvedValue(cleanSyncedDefault);
    getBranches.mockResolvedValue({
      branches: [
        { name: 'main', current: true, tracking: 'origin/main', ahead: 0, behind: 0, isDefault: true, worktree: false },
        { name: 'claim/agent-1', current: false, tracking: 'origin/claim/agent-1', ahead: 2, behind: 5, isDefault: false, worktree: true },
      ],
    });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    await screen.findByText('No changes');
    expect(screen.getByRole('button', { name: 'Rebase & push' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Push' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Open PR with agent' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reset to origin' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'View Diff' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Fetch branches' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Open terminal' })).toBeEnabled();
  });

  it('enables Reset to origin when clean on the default branch but behind origin, while keeping PR and Push disabled', async () => {
    getGitInfo.mockResolvedValue({ ...cleanSyncedDefault, originComparison: { ahead: 0, behind: 3 } });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    await screen.findByText('No changes');
    expect(screen.getByRole('button', { name: 'Reset to origin' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Rebase & push' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Push' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Open PR with agent' })).toBeDisabled();
  });

  it('enables Rebase & push, Push, Open PR with agent, and Reset to origin when ahead on the default branch', async () => {
    getGitInfo.mockResolvedValue({ ...cleanSyncedDefault, originComparison: { ahead: 2, behind: 0 } });
    getBranches.mockResolvedValue({
      branches: [
        { name: 'main', current: true, tracking: 'origin/main', ahead: 2, behind: 0, isDefault: true, worktree: false },
      ],
    });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    await screen.findByText('No changes');
    expect(screen.getByRole('button', { name: 'Rebase & push' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Push' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Open PR with agent' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reset to origin' })).toBeEnabled();
  });

  it('names the pushed, timed out and not attempted branches when Push stops early', async () => {
    getGitInfo.mockResolvedValue({ ...cleanSyncedDefault, originComparison: { ahead: 2, behind: 0 } });
    getBranches.mockResolvedValue({
      branches: [
        { name: 'main', current: true, tracking: 'origin/main', ahead: 2, behind: 0, isDefault: true, worktree: false },
      ],
    });
    pushAllBranches.mockResolvedValue({
      success: false,
      results: { a: { success: true }, b: { success: false, timedOut: true }, c: { success: false, notAttempted: true } },
    });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    await screen.findByText('No changes');
    fireEvent.click(screen.getByRole('button', { name: 'Push' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Push timed out for: b. Not attempted: c. Pushed: a'));
  });

  it('enables Open PR with agent and Reset to origin when tracked changes exist on a synced default branch', async () => {
    getGitInfo.mockResolvedValue({
      ...cleanSyncedDefault,
      status: { clean: false, files: [{ path: 'a.js', status: 'modified', staged: false }] },
    });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    await screen.findByText('a.js');
    expect(screen.getByRole('button', { name: 'Open PR with agent' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reset to origin' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'View Diff' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Rebase & push' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Push' })).toBeDisabled();
  });

  it('enables Open PR with agent but keeps Reset to origin disabled when only untracked files exist on a synced default branch', async () => {
    getGitInfo.mockResolvedValue({
      ...cleanSyncedDefault,
      status: { clean: false, files: [{ path: 'notes.txt', status: 'untracked', staged: false }] },
    });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    await screen.findByText('notes.txt');
    expect(screen.getByRole('button', { name: 'Open PR with agent' })).toBeEnabled();
    const resetBtn = screen.getByRole('button', { name: 'Reset to origin' });
    expect(resetBtn).toBeDisabled();
    expect(resetBtn).toHaveAttribute('title', 'Already synced with origin/main (reset keeps untracked files)');
  });

  it('keeps Open PR with agent and Reset to origin enabled on a clean non-default branch or when origin comparison is unavailable', async () => {
    getGitInfo.mockResolvedValue({ ...cleanSyncedDefault, branch: 'feature/work' });
    const { unmount } = render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    await screen.findByText('No changes');
    expect(screen.getByRole('button', { name: 'Open PR with agent' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reset to origin' })).toBeEnabled();
    unmount();

    getGitInfo.mockResolvedValue({ ...cleanSyncedDefault, originComparison: null });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    await screen.findByText('No changes');
    expect(screen.getByRole('button', { name: 'Open PR with agent' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reset to origin' })).toBeEnabled();
  });

  it('keeps Reset to origin enabled when a Git sequencer operation is pending or unknown on a clean synced branch', async () => {
    getGitInfo.mockResolvedValue({ ...cleanSyncedDefault, pendingOperations: ['cherry-pick'] });
    const { unmount } = render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    await screen.findByText('No changes');
    expect(screen.getByRole('button', { name: 'Reset to origin' })).toBeEnabled();
    unmount();

    getGitInfo.mockResolvedValue({ ...cleanSyncedDefault, pendingOperations: null });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    await screen.findByText('No changes');
    expect(screen.getByRole('button', { name: 'Reset to origin' })).toBeEnabled();
  });

  it('keeps Open PR, Reset to origin, and View Diff enabled when working-tree status is unknown (null sentinel)', async () => {
    getGitInfo.mockResolvedValue({
      ...cleanSyncedDefault,
      status: { clean: null, files: [] },
    });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    expect(await screen.findByText('Unable to read working-tree status')).toBeInTheDocument();
    expect(screen.queryByText('Clean')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open PR with agent' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reset to origin' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'View Diff' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Rebase & push' })).toBeDisabled();
  });
});

describe('GitTab managed repository sources', () => {
  it.each([
    ['Open PR with agent', null, 'Pull request agent queued for Example App — check Chief of Staff → Tasks', 409, 'COS_PAUSED'],
    ['Reconcile', null, 'Branch reconcile queued for Example App — check Chief of Staff → Tasks', 403, 'HOST_CONTROL_FORBIDDEN'],
    ['Create Release PR', 'Start Release', 'Release task queued for Example App — check Chief of Staff → Tasks', 503, 'COS_UNAVAILABLE'],
  ])('keeps the queue success visible for %s when the background evaluation is refused', async (action, confirm, message, status, code) => {
    const actual = await vi.importActual('../../../services/apiAgents.js');
    forceCosEvaluate.mockImplementationOnce(actual.forceCosEvaluate);
    const evaluate = vi.fn().mockResolvedValue({
      ok: false,
      status,
      json: async () => ({ error: 'Cannot evaluate tasks', code }),
    });
    vi.stubGlobal('fetch', evaluate);
    render(<GitTab appId="app-example" appName="Example App" repoPath="/srv/example-app" />);

    const actionButton = await screen.findByRole('button', { name: action });
    await waitFor(() => expect(actionButton).toBeEnabled());
    await act(async () => { fireEvent.click(actionButton); });
    if (confirm) {
      const confirmButton = await screen.findByRole('button', { name: confirm });
      await act(async () => { fireEvent.click(confirmButton); });
    }

    expect(evaluate).toHaveBeenCalledExactlyOnceWith('/api/cos/evaluate', expect.objectContaining({ method: 'POST' }));
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(message);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('queues an agent to deliver current work through a reviewed pull request', async () => {
    render(<GitTab appId="app-example" appName="Example App" repoPath="/srv/example-app" />);

    const button = screen.getByRole('button', { name: 'Open PR with agent' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);

    await waitFor(() => expect(addCosTask).toHaveBeenCalledWith(
      expect.objectContaining({
        app: 'app-example',
        workflow: 'app-checkout-pr',
        prCompletion: 'review-then-merge',
        prompt: expect.stringContaining('repository at /srv/example-app'),
      }),
      { silent: true },
    ));
    const { prompt } = addCosTask.mock.calls[0][0];
    expect(prompt).toContain("user's explicit request");
    expect(prompt).toContain('adapt and verify it');
    expect(prompt).toContain('obsolete or superseded');
  });

  it('queues the release for the app itself, in its own checkout and with no second PR', async () => {
    render(<GitTab appId="app-example" appName="Example App" repoPath="/srv/example-app" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create Release PR' }));
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Start Release' })); });
    expect(addCosTask).toHaveBeenCalledExactlyOnceWith({
      app: 'app-example',
      description: 'Release PR for Example App',
      prompt: expect.stringContaining('The repo is at: /srv/example-app'),
      priority: 'high',
      useWorktree: false,
      openPR: false,
    });
  });

  it('queues a branch-reconcile task for the app from Local Branches', async () => {
    render(<GitTab appId="app-example" appName="Example App" repoPath="/srv/example-app" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Reconcile' }));

    await waitFor(() => expect(triggerCosOnDemandTask).toHaveBeenCalledWith(
      'branch-reconcile',
      'app-example',
      { silent: true },
    ));
  });

  it('shows repository topology for every managed app', async () => {
    const { rerender } = render(
      <GitTab
        appId="app-eidoverse"
        app={{ pm2ProcessNames: ['eidoverse-worlds'] }}
        appName="Eidoverse Worlds"
        repoPath="/repo"
      />,
    );

    expect(await screen.findByTestId('repository-source-panel')).toHaveTextContent('app-eidoverse');

    rerender(
      <GitTab
        appId="app-other"
        app={{ pm2ProcessNames: ['example-app'] }}
        appName="Example App"
        repoPath="/repo"
      />,
    );
    expect(screen.getByTestId('repository-source-panel')).toHaveTextContent('app-other');
  });

  it('refreshes repository sources after fetching branches', async () => {
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    expect(await screen.findByTestId('repository-source-panel')).toHaveAttribute('data-refresh-key', '0');
    fireEvent.click(screen.getByRole('button', { name: 'Fetch branches' }));

    await waitFor(() => expect(updateBranches).toHaveBeenCalledWith('/repo'));
    await waitFor(() => expect(screen.getByTestId('repository-source-panel')).toHaveAttribute('data-refresh-key', '1'));
  });

  it('refreshes repository sources after pushing so the ahead count clears', async () => {
    getBranches.mockResolvedValue({ branches: [{ name: 'dev', tracking: 'origin/dev', ahead: 1, behind: 0 }] });
    pushAllBranches.mockResolvedValue({ success: true, pushed: 1, results: {} });
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    expect(await screen.findByTestId('repository-source-panel')).toHaveAttribute('data-refresh-key', '0');
    fireEvent.click(screen.getAllByRole('button', { name: /^Push$/ })[0]);

    await waitFor(() => expect(pushAllBranches).toHaveBeenCalledWith('/repo'));
    await waitFor(() => expect(screen.getByTestId('repository-source-panel')).toHaveAttribute('data-refresh-key', '1'));
  });
});

describe('GitTab modal accessibility (issue #1090)', () => {
  it('opens the diff as a labeled dialog with a labeled close button', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    const viewDiff = await screen.findByText('View Diff');
    fireEvent.click(viewDiff);

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('aria-labelledby', 'git-diff-modal-title');
    // The labelling target is rendered inside the dialog.
    expect(document.getElementById('git-diff-modal-title')).toHaveTextContent('Git Diff');
    // Backdrop is presentation-only.
    expect(dialog.parentElement).toHaveAttribute('role', 'presentation');
    // Close affordance carries an accessible name.
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('shows staged and unstaged changes, and opens nothing when the read fails', async () => {
    getGitDiff.mockImplementation(async (_path, staged) => ({ diff: staged ? '+staged line' : '' }));
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);
    fireEvent.click(await screen.findByText('View Diff'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('+staged line');
    expect(dialog).not.toHaveTextContent('Not staged');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    getGitDiff.mockRejectedValue(new Error('unreachable'));
    await act(async () => { fireEvent.click(screen.getByText('View Diff')); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('offers both index actions on a partly staged file and unstages both halves of a rename', async () => {
    getGitInfo.mockResolvedValue({ ...GIT_INFO, status: { staged: 2, files: [
      { path: 'a.js', status: 'modified (partial)', staged: true, modified: true },
      { path: 'new.js', origPath: 'old.js', status: 'renamed', staged: true },
    ] } });
    unstageFiles.mockRejectedValue(new Error('index locked'));
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    const unstage = await screen.findAllByRole('button', { name: 'Unstage' });
    expect(screen.getAllByRole('button', { name: 'Stage' })).toHaveLength(1);
    await act(async () => { fireEvent.click(unstage[1]); });
    expect(unstageFiles).toHaveBeenCalledWith('/repo', ['new.js', 'old.js']);
  });

  it('closes the diff dialog on Escape', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);
    const viewDiff = await screen.findByText('View Diff');
    // Opening awaits the diff request; flush that state change and Modal's
    // passive Escape registration before sending the next user interaction.
    await act(async () => { fireEvent.click(viewDiff); });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('opens the release confirmation as a labeled dialog', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    const releaseBtn = await screen.findByText('Create Release PR');
    fireEvent.click(releaseBtn);

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('aria-labelledby', 'git-release-modal-title');
    expect(document.getElementById('git-release-modal-title')).toHaveTextContent('Create Release PR for App');
    expect(dialog.parentElement).toHaveAttribute('role', 'presentation');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });
});

describe('GitTab remote branches when origin is unreachable', () => {
  it('keeps the list and says it is the last one fetched', async () => {
    getRemoteBranches.mockResolvedValue({
      branches: [{ name: 'feature/kept', fullRef: 'origin/feature/kept', merged: false, hasLocal: false, isDefault: false }],
      defaultBranch: 'main',
      fetched: false,
    });
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    expect(await screen.findByText('Could not reach origin. Showing the last fetched branches.')).toBeInTheDocument();
    expect(screen.getByText('feature/kept')).toBeInTheDocument();
  });
});

describe('GitTab merged-branch cleanup scoping', () => {
  beforeEach(() => {
    getBranches.mockResolvedValue({
      branches: [
        { name: 'main', current: true, tracking: 'origin/main', ahead: 0, behind: 0, isDefault: true, merged: false },
        { name: 'feature/done', current: false, tracking: 'origin/feature/done', ahead: 0, behind: 0, isDefault: false, merged: true },
      ],
    });
    getRemoteBranches.mockResolvedValue({
      branches: [
        { name: 'main', fullRef: 'origin/main', merged: false, hasLocal: true, isDefault: true },
        { name: 'old/one', fullRef: 'origin/old/one', merged: true, hasLocal: false, isDefault: false },
        { name: 'old/two', fullRef: 'origin/old/two', merged: true, hasLocal: false, isDefault: false },
      ],
      defaultBranch: 'main',
    });
  });

  it('shows only the local confirm block when the Local panel button is clicked, and discloses full local+remote scope', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    const localCleanBtn = await screen.findByText('Clean 1 merged');
    fireEvent.click(localCleanBtn);

    const confirmButtons = await screen.findAllByText('Delete all merged (local + remote)');
    expect(confirmButtons).toHaveLength(1);
    expect(confirmButtons[0]).toHaveAttribute('title', 'Deletes merged branches both locally and on the remote');

    // The Remote panel's own trigger is hidden while the Local panel's confirm is active,
    // and it must not render its own confirm block at the same time.
    expect(screen.queryByText('Clean 2 merged')).toBeNull();
  });

  it('hides remote cleanup and row deletion when only protected branches are merged', async () => {
    getBranches.mockResolvedValue({ branches: [] });
    getRemoteBranches.mockResolvedValue({
      branches: [
        { name: 'trunk', fullRef: 'origin/trunk', merged: true, hasLocal: true, isDefault: true, isProtected: true },
        { name: 'release', fullRef: 'origin/release', merged: true, hasLocal: false, isDefault: false, isProtected: true },
      ],
      defaultBranch: 'trunk',
    });
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    expect(await screen.findByText('release')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Clean \d+ merged$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Delete branch / })).toBeNull();
    expect(screen.getByRole('button', { name: 'Checkout release locally' })).toBeInTheDocument();
  });

  it('counts only eligible merged remote branches while keeping their delete action available', async () => {
    getBranches.mockResolvedValue({ branches: [] });
    getRemoteBranches.mockResolvedValue({
      branches: [
        { name: 'release', fullRef: 'origin/release', merged: true, hasLocal: false, isDefault: false, isProtected: true },
        { name: 'feature/done', fullRef: 'origin/feature/done', merged: true, hasLocal: false, isDefault: false, isProtected: false },
      ],
      defaultBranch: 'main',
    });
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    expect(await screen.findByRole('button', { name: 'Clean 1 merged' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clean 2 merged' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete branch feature/done' })).toBeInTheDocument();
  });
});

describe('GitTab merged branches checked out in worktrees', () => {
  beforeEach(() => {
    // Both merged branches are checked out in worktrees, which cleanup now tears
    // down as well — the disclosure names the one condition that preserves one.
    getBranches.mockResolvedValue({
      branches: [
        { name: 'main', current: true, tracking: 'origin/main', ahead: 0, behind: 0, isDefault: true, merged: false, worktree: false },
        { name: 'claim/issue-1', current: false, tracking: null, ahead: 0, behind: 0, isDefault: false, merged: true, worktree: true },
        { name: 'claim/issue-2', current: false, tracking: null, ahead: 0, behind: 0, isDefault: false, merged: true, worktree: true },
      ],
    });
    getRemoteBranches.mockResolvedValue({ branches: [], defaultBranch: 'main' });
  });

  it('keeps the local cleanup button visible and discloses worktree-held branches', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    // The merged branches still render (with their badges) so the user can see them.
    expect(await screen.findByText('claim/issue-1')).toBeInTheDocument();
    const localCleanBtn = screen.getByRole('button', { name: 'Clean 2 merged' });
    expect(localCleanBtn).toHaveAttribute(
      'title',
      'Deletes merged branches locally and on the remote, removing the 2 worktrees holding one — unless it still has uncommitted or unmerged work, or is in use'
    );
    expect(screen.getByRole('status')).toHaveTextContent('2 worktrees removed too, except any still in use or holding uncommitted work');
  });

  it('confirms that worktrees go with the branches', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Clean 2 merged' }));

    expect(await screen.findByRole('button', { name: 'Delete all merged (local + remote + worktrees)' })).toBeInTheDocument();
  });

  it('also discloses worktree removal when merged cleanup is confirmed from the remote branches panel', async () => {
    getRemoteBranches.mockResolvedValue({
      branches: [
        { name: 'claim/issue-1', fullRef: 'origin/claim/issue-1', merged: true, hasLocal: true, isDefault: false, isProtected: false },
      ],
      defaultBranch: 'main',
    });
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    const remoteCleanBtn = await screen.findByRole('button', { name: 'Clean 1 merged' });
    expect(remoteCleanBtn).toHaveAttribute(
      'title',
      'Deletes merged branches locally and on the remote, removing the 2 worktrees holding one — unless it still has uncommitted or unmerged work, or is in use'
    );
    fireEvent.click(remoteCleanBtn);

    expect(await screen.findByRole('button', { name: 'Delete all merged (local + remote + worktrees)' })).toBeInTheDocument();
  });

  it('re-reads the branches after a cleanup that removed a worktree, so stale worktree badges clear', async () => {
    cleanupMergedBranches.mockResolvedValue({
      deleted: [{ name: 'claim/issue-1', local: 'deleted', remote: null, worktree: 'removed' }],
      skipped: []
    });
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Clean 2 merged' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete all merged (local + remote + worktrees)' }));

    await waitFor(() => expect(getBranches.mock.calls.length).toBeGreaterThan(1));
  });

  it('deletes one merged branch and its worktree from its row through the scoped cleanup', async () => {
    cleanupMergedBranches.mockResolvedValue({
      deleted: [{ name: 'claim/issue-1', local: 'deleted', remote: null, worktree: 'removed' }],
      skipped: []
    });
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    // Only merged, non-current branches offer the row delete.
    expect(screen.queryByRole('button', { name: /^Delete main/ })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete claim/issue-1 and its worktree' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete branch + worktree' }));

    await waitFor(() => expect(cleanupMergedBranches).toHaveBeenCalledWith('/repo', expect.objectContaining({ branches: ['claim/issue-1'] })));
    await waitFor(() => expect(getBranches.mock.calls.length).toBeGreaterThan(1));
  });

  it('names why a row delete was refused when the worktree is held', async () => {
    cleanupMergedBranches.mockResolvedValue({
      deleted: [],
      skipped: ['claim/issue-2 (local: uncommitted changes)']
    });
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete claim/issue-2 and its worktree' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete branch + worktree' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not deleted — claim/issue-2 (local: uncommitted changes)'));
    expect(screen.getByText('claim/issue-2')).toBeInTheDocument();
  });

  it('labels worktree-checked-out branches with a worktree badge', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    await screen.findByText('claim/issue-1');
    expect(screen.getAllByText('worktree')).toHaveLength(2);
  });
});

describe('GitTab reset to origin', () => {
  it('confirms before resetting, and names what is discarded and what survives', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    fireEvent.click(await screen.findByText('Reset to origin'));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('aria-labelledby', 'git-reset-modal-title');
    expect(document.getElementById('git-reset-modal-title')).toHaveTextContent('Reset App to origin/main');
    // Scope is stated, not implied: one dirty file in GIT_INFO, untracked kept.
    expect(dialog).toHaveTextContent('Discards 1 uncommitted file change');
    expect(dialog).toHaveTextContent('Keeps untracked files');
    // Opening the dialog alone must not touch the repo.
    expect(resetToDefaultBranch).not.toHaveBeenCalled();
  });

  it('does not count untracked files among what it says it will discard', async () => {
    // The dialog promises "Keeps untracked files" two rows below this number,
    // so counting them there contradicts the same dialog.
    getGitInfo.mockResolvedValue({
      ...GIT_INFO,
      status: {
        files: [
          { path: 'a.js', status: 'modified', staged: false },
          { path: 'b.js', status: 'added', staged: true },
          { path: 'scratch.log', status: 'untracked', staged: false },
        ],
      },
    });
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    fireEvent.click(await screen.findByText('Reset to origin'));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Discards 2 uncommitted file changes');
  });

  it('does not reset when the confirmation is cancelled', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    fireEvent.click(await screen.findByText('Reset to origin'));
    fireEvent.click(await screen.findByText('Cancel'));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(resetToDefaultBranch).not.toHaveBeenCalled();
  });

  it('refreshes the dirty-file count when the dialog opens', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);
    await screen.findByText('Reset to origin');
    const onMount = getGitInfo.mock.calls.length;

    fireEvent.click(screen.getByText('Reset to origin'));

    // The dialog names how many files it will destroy, so it must not quote a
    // count from whenever the tab last polled.
    await waitFor(() => expect(getGitInfo.mock.calls.length).toBeGreaterThan(onMount));
  });

  it('resets on confirm and reloads git state', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    fireEvent.click(await screen.findByText('Reset to origin'));
    await screen.findByRole('dialog');
    const beforeConfirm = getGitInfo.mock.calls.length;

    fireEvent.click(screen.getByText('Discard and reset'));

    await waitFor(() => expect(resetToDefaultBranch).toHaveBeenCalledWith('/repo', { silent: true }));
    // The tab re-reads git state rather than trusting its pre-reset snapshot.
    await waitFor(() => expect(getGitInfo.mock.calls.length).toBeGreaterThan(beforeConfirm));
  });
});

describe('GitTab shell terminal integration', () => {
  it('renders an Open terminal button next to git action buttons', async () => {
    render(<GitTab appId="app-example" appName="Example App" repoPath="/srv/example-app" />);

    const button = await screen.findByRole('button', { name: /open terminal/i });
    expect(button).toBeInTheDocument();
    expect(button).toHaveAttribute('title', 'Open shell terminal in this app directory');
  });

  it('navigates to shell terminal with encoded repoPath when Open terminal is clicked', async () => {
    render(<GitTab appId="app-example" appName="Example App" repoPath="/srv/example-app" />);

    const button = await screen.findByRole('button', { name: /open terminal/i });
    fireEvent.click(button);

    expect(mockNavigate).toHaveBeenCalledWith('/shell?cwd=%2Fsrv%2Fexample-app');
  });
});

describe('GitTab branch read failure', () => {
  it('shows an error row with Retry instead of "No branches found", then recovers', async () => {
    getBranches.mockRejectedValueOnce(new Error('boom'));
    render(<GitTab appId="app-example" appName="Example App" repoPath="/srv/example-app" />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load branches');
    expect(screen.queryByText('No branches found')).toBeNull();

    getBranches.mockResolvedValue({ branches: [{ name: 'main', current: true }] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('main');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('still renders the empty copy when the read succeeds with no branches', async () => {
    render(<GitTab appId="app-example" appName="Example App" repoPath="/srv/example-app" />);
    expect(await screen.findByText('No branches found')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows an error row with Retry for remote branches instead of "No remote branches found", then recovers', async () => {
    getRemoteBranches.mockRejectedValueOnce(new Error('remote unreachable'));
    render(<GitTab appId="app-example" appName="Example App" repoPath="/srv/example-app" />);

    const alerts = await screen.findAllByRole('alert');
    const remoteAlert = alerts.find(a => a.textContent.includes('remote branches'));
    expect(remoteAlert).toBeDefined();
    expect(remoteAlert).toHaveTextContent('Could not load remote branches — remote unreachable');
    expect(screen.queryByText('No remote branches found')).toBeNull();

    getRemoteBranches.mockResolvedValue({ branches: [{ name: 'origin/main', fullRef: 'refs/remotes/origin/main', isDefault: true }], defaultBranch: 'main' });
    const retryBtn = remoteAlert.querySelector('button');
    fireEvent.click(retryBtn);
    await screen.findByText('origin/main');
    expect(screen.queryByText('Could not load remote branches')).toBeNull();
  });

  it('still renders the empty copy when remote read succeeds with no remote branches', async () => {
    render(<GitTab appId="app-example" appName="Example App" repoPath="/srv/example-app" />);
    expect(await screen.findByText('No remote branches found')).toBeInTheDocument();
  });
});

describe('GitTab branch row accessibility', () => {
  beforeEach(() => {
    getBranches.mockResolvedValue({
      branches: [
        { name: 'main', current: true, tracking: 'origin/main', ahead: 0, behind: 0, isDefault: true, merged: false },
        { name: 'feature/work', current: false, tracking: 'origin/feature/work', ahead: 2, behind: 1, isDefault: false, merged: true },
      ],
    });
    getRemoteBranches.mockResolvedValue({
      branches: [
        { name: 'origin/remote-only', fullRef: 'refs/remotes/origin/remote-only', merged: false, hasLocal: false, isDefault: false, isProtected: false },
      ],
      defaultBranch: 'main',
    });
  });

  it('offers Sync only for the current tracking branch and shows a stale checkout refusal', async () => {
    getGitInfo.mockResolvedValue({ ...GIT_INFO, branch: 'main' });
    syncBranch.mockResolvedValueOnce({ success: false, error: 'Check out main before syncing it.' });
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    const sync = await screen.findByRole('button', { name: 'Sync main' });
    expect(screen.getAllByRole('button', { name: /^Sync / })).toEqual([sync]);
    fireEvent.click(sync);

    expect(syncBranch).toHaveBeenCalledWith('/repo', 'main');
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Sync failed: Check out main before syncing it.'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('labels branch-row actions with branch names, marks icons decorative, and manages inline confirm focus', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    const checkoutLocal = await screen.findByRole('button', { name: 'Checkout feature/work' });
    const pushLocal = screen.getByRole('button', { name: 'Push feature/work' });
    const syncLocal = screen.getByRole('button', { name: 'Sync main' });
    const checkoutRemote = screen.getByRole('button', { name: 'Checkout origin/remote-only locally' });
    const deleteRemote = screen.getByRole('button', { name: 'Delete branch origin/remote-only' });

    for (const btn of [checkoutLocal, pushLocal, syncLocal, checkoutRemote, deleteRemote]) {
      expect(btn.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    }

    const mergeBtn = screen.getByRole('button', { name: 'Merge feature/work into current branch' });
    fireEvent.click(mergeBtn);
    const mergeGroup = screen.getByRole('group', { name: 'Confirm merge of feature/work into current branch' });
    expect(mergeGroup).toHaveFocus();
    fireEvent.click(mergeGroup.querySelector('button:last-of-type'));
    expect(screen.getByRole('button', { name: 'Merge feature/work into current branch' })).toHaveFocus();

    const deleteLocalBtn = screen.getByRole('button', { name: 'Delete feature/work' });
    fireEvent.click(deleteLocalBtn);
    const deleteLocalGroup = screen.getByRole('group', { name: 'Confirm delete feature/work' });
    expect(deleteLocalGroup).toHaveFocus();
    fireEvent.click(deleteLocalGroup.querySelector('button:last-of-type'));
    expect(screen.getByRole('button', { name: 'Delete feature/work' })).toHaveFocus();

    fireEvent.click(deleteRemote);
    const deleteRemoteGroup = screen.getByRole('group', { name: 'Confirm delete branch origin/remote-only' });
    expect(deleteRemoteGroup).toHaveFocus();
    fireEvent.click(deleteRemoteGroup.querySelector('button:last-of-type'));
    expect(screen.getByRole('button', { name: 'Delete branch origin/remote-only' })).toHaveFocus();
  });
});

describe('GitTab branch panel keyboard and screen-reader support', () => {
  beforeEach(() => {
    getBranches.mockResolvedValue({
      branches: [
        { name: 'main', current: true, tracking: 'origin/main', ahead: 0, behind: 0, isDefault: true, merged: false },
        { name: 'feature/work', current: false, tracking: 'origin/feature/work', ahead: 2, behind: 1, isDefault: false, merged: true },
      ],
    });
    getRemoteBranches.mockResolvedValue({
      branches: [
        { name: 'main', fullRef: 'refs/remotes/origin/main', merged: false, hasLocal: true, isDefault: true, isProtected: false },
        { name: 'origin/old', fullRef: 'refs/remotes/origin/old', merged: true, hasLocal: false, isDefault: false, isProtected: false },
      ],
      defaultBranch: 'main',
    });
  });

  it('moves focus into the bulk cleanup group and back to its trigger on Cancel and Escape, local and remote', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    for (const [panel, group] of [
      ['local', 'Confirm delete of all merged local branches'],
      ['remote', 'Confirm delete of all merged remote branches'],
    ]) {
      const clean = async () => {
        const all = await screen.findAllByRole('button', { name: 'Clean 1 merged' });
        return panel === 'local' ? all[0] : all[all.length - 1];
      };
      fireEvent.click(await clean());
      const confirmGroup = screen.getByRole('group', { name: group });
      expect(confirmGroup).toHaveFocus();

      fireEvent.click(confirmGroup.querySelector('button:last-of-type'));
      expect(screen.queryByRole('group', { name: group })).toBeNull();
      expect(document.activeElement).toHaveAccessibleName('Clean 1 merged');

      fireEvent.click(await clean());
      fireEvent.keyDown(screen.getByRole('group', { name: group }), { key: 'Escape' });
      expect(screen.queryByRole('group', { name: group })).toBeNull();
      expect(document.activeElement).toHaveAccessibleName('Clean 1 merged');
    }
    expect(cleanupMergedBranches).not.toHaveBeenCalled();
  });

  it('dismisses row-level merge, delete and remote-delete confirmations on Escape and restores trigger focus', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    for (const [trigger, group] of [
      ['Merge feature/work into current branch', 'Confirm merge of feature/work into current branch'],
      ['Delete feature/work', 'Confirm delete feature/work'],
      ['Delete branch origin/old', 'Confirm delete branch origin/old'],
    ]) {
      fireEvent.click(await screen.findByRole('button', { name: trigger }));
      const confirmGroup = screen.getByRole('group', { name: group });
      fireEvent.keyDown(confirmGroup.querySelector('button'), { key: 'Escape' });
      expect(screen.queryByRole('group', { name: group })).toBeNull();
      expect(screen.getByRole('button', { name: trigger })).toHaveFocus();
    }
    expect(mergeBranch).not.toHaveBeenCalled();
  });

  it('announces the current local branch and default remote branch to screen readers', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    const current = await screen.findByText('(current branch)');
    expect(current).toHaveClass('sr-only');
    expect(screen.getAllByText('(current branch)')).toHaveLength(1);
    const def = await screen.findByText('(default branch)');
    expect(def).toHaveClass('sr-only');
    expect(screen.getAllByText('(default branch)')).toHaveLength(1);
  });

  it('gives every branch action button a 44px coarse-pointer hit area', async () => {
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);

    const names = [
      'Checkout feature/work', 'Push feature/work', 'Sync main',
      'Merge feature/work into current branch', 'Delete feature/work', 'Delete branch origin/old',
      'Checkout origin/old locally',
    ];
    for (const name of names) {
      const btn = await screen.findByRole('button', { name });
      expect(btn, name).toHaveClass('pointer-coarse:min-h-11', 'pointer-coarse:min-w-11');
    }
    for (const btn of screen.getAllByRole('button', { name: 'Clean 1 merged' })) {
      expect(btn).toHaveClass('pointer-coarse:min-h-11');
    }
  });
});

describe('GitTab concurrent Git mutations', () => {
  const aheadDefault = {
    ...GIT_INFO, branch: 'main', status: { clean: true, files: [] }, originComparison: { ahead: 1, behind: 11 },
  };

  it('locks Rebase & push and Fetch branches while a merged-branch cleanup mutates refs', async () => {
    getGitInfo.mockResolvedValue(aheadDefault);
    getBranches.mockResolvedValue({
      branches: [
        { name: 'main', current: true, tracking: 'origin/main', ahead: 0, behind: 0, isDefault: true, merged: false },
        { name: 'claim/issue-1', current: false, tracking: 'origin/claim/issue-1', ahead: 0, behind: 0, isDefault: false, merged: true },
      ],
    });
    let finish;
    cleanupMergedBranches.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);
    const rebase = await screen.findByRole('button', { name: 'Rebase & push' });
    await waitFor(() => expect(rebase).toBeEnabled());

    fireEvent.click(await screen.findByText('Clean 1 merged'));
    fireEvent.click(await screen.findByText('Delete all merged (local + remote)'));

    await waitFor(() => expect(cleanupMergedBranches).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Rebase & push' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Fetch branches' })).toBeDisabled();
    await act(async () => finish({ deleted: [], skipped: [] }));
  });

  it('does not fetch branches on a non-git app even when no mutation is running', async () => {
    getGitInfo.mockResolvedValue({ isRepo: false });
    render(<GitTab appId="x" appName="App" repoPath="/repo" />);
    const fetchButton = await screen.findByRole('button', { name: 'Fetch branches' });
    expect(fetchButton).toBeDisabled();
    fireEvent.click(fetchButton);
    expect(updateBranches).not.toHaveBeenCalled();
  });

  it('does not reload git state after the tab unmounts mid-commit', async () => {
    getGitInfo.mockResolvedValue({ ...GIT_INFO, status: { clean: false, staged: 1, files: [{ path: 'a.js', status: 'M', staged: true }] } });
    let finish;
    createCommit.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { unmount } = render(<GitTab appId="x" appName="App" repoPath="/repo" />);
    fireEvent.change(await screen.findByLabelText('Commit message'), { target: { value: 'wip' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    await waitFor(() => expect(createCommit).toHaveBeenCalledTimes(1));
    const reloadsBeforeUnmount = getGitInfo.mock.calls.length;
    unmount();
    await act(async () => finish({ success: true }));
    expect(getGitInfo.mock.calls.length).toBe(reloadsBeforeUnmount);
  });

  it('clears the unsent commit draft when the repository changes in place', async () => {
    getGitInfo.mockResolvedValue({ ...GIT_INFO, status: { clean: false, staged: 1, files: [{ path: 'a.js', status: 'M', staged: true }] } });
    const { rerender } = render(<GitTab appId="x" appName="App" repoPath="/repo-a" />);
    fireEvent.change(await screen.findByLabelText('Commit message'), { target: { value: 'half typed' } });
    rerender(<GitTab appId="x" appName="App" repoPath="/repo-b" />);
    expect(await screen.findByLabelText('Commit message')).toHaveValue('');
  });
});


describe('GitTab reloads keep the panels and the last good data', () => {
  const TWO_FILES = {
    isRepo: true,
    branch: 'dev',
    baseBranch: 'main',
    devBranch: 'dev',
    diffStats: { files: 2 },
    status: {
      staged: 0,
      files: [
        { path: 'a.js', status: 'M', staged: false, modified: true },
        { path: 'b.js', status: 'M', staged: false, modified: true },
      ],
    },
  };
  const stagedA = (info = TWO_FILES) => ({
    ...info,
    status: {
      staged: 1,
      files: [
        { path: 'a.js', status: 'M', staged: true, modified: false },
        { path: 'b.js', status: 'M', staged: false, modified: true },
      ],
    },
  });
  const rowOf = (name) => screen.getByText(name).closest('.group');

  beforeEach(() => {
    getGitInfo.mockResolvedValue(TWO_FILES);
    getBranches.mockResolvedValue({ branches: [] });
    stageFiles.mockResolvedValue({ success: true });
  });

  it('keeps the changed-file rows mounted, at the same node, while a stage reload runs', async () => {
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);
    await screen.findByText('b.js');
    const rowB = rowOf('b.js');

    let finishReload;
    getGitInfo.mockImplementationOnce(() => new Promise((resolve) => { finishReload = resolve; }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Stage' })[0]);
    await waitFor(() => expect(getGitInfo).toHaveBeenCalledTimes(2));

    expect(screen.queryByText('Loading git info')).toBeNull();
    expect(rowOf('b.js')).toBe(rowB);
    expect(screen.getAllByRole('button', { name: 'Stage' })[0]).toHaveAttribute('aria-disabled', 'true');

    await act(async () => finishReload(stagedA()));
    expect(screen.getByRole('button', { name: 'Unstage' })).toBeInTheDocument();
    expect(screen.getByText('b.js')).toBeInTheDocument();
  });

  it('runs a row request once while it is pending', async () => {
    let finishStage;
    stageFiles.mockImplementationOnce(() => new Promise((resolve) => { finishStage = resolve; }));
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);
    const stage = (await screen.findAllByRole('button', { name: 'Stage' }))[0];

    getGitInfo.mockResolvedValueOnce(stagedA());
    fireEvent.click(stage);
    fireEvent.click(stage);
    expect(stageFiles).toHaveBeenCalledTimes(1);

    await act(async () => finishStage({ success: true }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Unstage' })).toBeInTheDocument());
    expect(stageFiles).toHaveBeenCalledTimes(1);
  });

  it('keeps keyboard focus on the row action when Stage turns into Unstage for the same file', async () => {
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);
    const stage = (await screen.findAllByRole('button', { name: 'Stage' }))[0];
    stage.focus();

    getGitInfo.mockResolvedValueOnce(stagedA());
    fireEvent.click(stage);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Unstage' })).toHaveFocus());
  });

  it('keeps the last good list and shows a Retry row when a re-read fails, then recovers', async () => {
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);
    await screen.findByText('b.js');

    getGitInfo.mockRejectedValueOnce(new Error('git status timed out'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Stage' })[0]);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load git status — git status timed out');
    expect(screen.getByText('b.js')).toBeInTheDocument();
    expect(screen.queryByText('Loading git info')).toBeNull();

    getGitInfo.mockResolvedValue(stagedA());
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByRole('button', { name: 'Unstage' })).toBeInTheDocument();
  });

  it('shows an error row with a working Retry when the first read fails', async () => {
    getGitInfo.mockRejectedValueOnce(new Error('boom'));
    render(<GitTab appId="app-example" appName="Example App" repoPath="/repo" />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load git status — boom');
    expect(screen.queryByText('Loading git info')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('b.js')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('never shows the previous repository files while another repository loads', async () => {
    const { rerender } = render(<GitTab appId="app-a" appName="App A" repoPath="/repo-a" />);
    await screen.findByText('b.js');

    getGitInfo.mockImplementationOnce(() => new Promise(() => {}));
    rerender(<GitTab appId="app-b" appName="App B" repoPath="/repo-b" />);

    expect(screen.getByText('Loading git info')).toBeInTheDocument();
    expect(screen.queryByText('b.js')).toBeNull();
    expect(screen.queryByText('a.js')).toBeNull();
  });
});
