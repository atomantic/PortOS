import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';

const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: toast }));

const mockStartUpdate = vi.fn();
const mockDismiss = vi.fn();
vi.mock('../../../hooks/useAppOperation', () => ({
  useAppOperation: () => ({
    operations: [],
    restarting: false,
    startUpdate: mockStartUpdate,
    dismiss: mockDismiss,
  }),
}));

const apiApps = vi.hoisted(() => ({
  syncAppRepositoryFork: vi.fn(),
}));
vi.mock('../../../services/apiApps.js', () => apiApps);

const apiGit = vi.hoisted(() => ({
  updateBranches: vi.fn(),
  pushAllBranches: vi.fn(),
  rebaseAndPushDefaultBranch: vi.fn(),
  resetToDefaultBranch: vi.fn(),
  cleanupMergedBranches: vi.fn(),
  checkoutBranch: vi.fn(),
  pushBranch: vi.fn(),
  syncBranch: vi.fn(),
  getGitDiff: vi.fn(),
}));
vi.mock('../../../services/apiGit.js', () => apiGit);

const apiAgents = vi.hoisted(() => ({
  addCosTask: vi.fn(),
  forceCosEvaluate: vi.fn(),
  triggerCosOnDemandTask: vi.fn(),
}));
vi.mock('../../../services/apiAgents.js', () => apiAgents);

const apiProviders = vi.hoisted(() => ({
  getProviders: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => apiProviders);

vi.mock('../../../services/apiLocalLlm', async (importOriginal) => ({
  ...await importOriginal(),
  getToolUseModels: vi.fn().mockResolvedValue({ models: [] }),
  getLocalLlmStatus: vi.fn().mockResolvedValue(null),
  getVisionModels: vi.fn().mockResolvedValue({ models: [] }),
}));

import AppsGitCheckouts from './AppsGitCheckouts.jsx';

const APPS = [
  { id: 'app-alpha', name: 'Alpha' },
  { id: 'app-beta', name: 'Beta' },
  { id: 'app-gamma', name: 'Gamma' },
  { id: 'app-delta', name: 'Delta' },
];

const makeEntries = () => ({
  'app-alpha': {
    status: 'ok',
    data: {
      appId: 'app-alpha',
      appName: 'Alpha',
      repoPath: '/repos/alpha',
      reason: 'ok',
      isRepo: true,
      canRecoverWorldSave: false,
      gitInfo: {
        isRepo: true,
        branch: 'main',
        baseBranch: 'main',
        status: { clean: true, files: [] },
        originComparison: { ahead: 0, behind: 2 },
        pendingOperations: [],
        recentCommits: [{ hash: 'aaa1111', message: 'alpha commit' }],
      },
      branches: [
        { name: 'main', current: true, isDefault: true, tracking: 'origin/main', ahead: 0, behind: 2, merged: false },
        { name: 'feat/next', current: false, isDefault: false, tracking: 'origin/feat/next', ahead: 1, behind: 0, merged: false },
      ],
      repositorySources: {
        kind: 'managed-app',
        updateAvailable: true,
        updatePullsAll: true,
        updateRestartsApp: true,
        sources: [{
          id: 'primary',
          label: 'Alpha',
          present: true,
          remoteFresh: true,
          clean: true,
          branch: 'main',
          shortHead: 'aaa1111',
          origin: { hasOrigin: true, host: 'github.com', fullName: 'owner/alpha-fork', isFork: true, isUpstream: false, canPush: true },
          upstream: { host: 'github.com', fullName: 'upstream/alpha', branch: 'main' },
          localVsOrigin: { ahead: 0, behind: 2, state: 'behind' },
          forkVsUpstream: { available: true, ahead: 0, behind: 1, state: 'behind' },
          forkSyncable: true,
        }],
      },
    },
  },
  'app-beta': {
    status: 'ok',
    data: {
      appId: 'app-beta',
      appName: 'Beta',
      repoPath: '/repos/beta',
      reason: 'ok',
      isRepo: true,
      canRecoverWorldSave: false,
      gitInfo: {
        isRepo: true,
        branch: 'feat/wip',
        baseBranch: 'main',
        status: { clean: false, files: [{ path: 'src/app.js', status: 'modified', staged: false }] },
        originComparison: { ahead: 1, behind: 0 },
        pendingOperations: [],
        recentCommits: [{ hash: 'bbb2222', message: 'beta wip' }],
      },
      branches: [
        { name: 'feat/wip', current: true, isDefault: false, tracking: 'origin/feat/wip', ahead: 1, behind: 0, merged: false },
      ],
      repositorySources: {
        kind: 'managed-app',
        updateAvailable: false,
        updatePullsAll: true,
        sources: [{
          id: 'primary',
          label: 'Beta',
          present: true,
          remoteFresh: true,
          clean: false,
          branch: 'feat/wip',
          shortHead: 'bbb2222',
          origin: { hasOrigin: true, host: 'github.com', fullName: 'owner/beta', isFork: false, isUpstream: true },
          localVsOrigin: { ahead: 1, behind: 0, state: 'ahead' },
        }],
      },
    },
  },
  'app-gamma': {
    status: 'ok',
    data: {
      appId: 'app-gamma',
      appName: 'Gamma',
      repoPath: null,
      reason: 'no-repo-path',
      isRepo: false,
    },
  },
  'app-delta': {
    status: 'error',
    error: 'Checkout unreadable',
  },
});

function renderView(props = {}) {
  const onRefreshAll = vi.fn().mockResolvedValue(undefined);
  const onRefreshApp = vi.fn().mockResolvedValue(undefined);
  const onRetryApps = vi.fn();
  const utils = render(
    <MemoryRouter>
      <AppsGitCheckouts
        apps={APPS}
        appsLoaded
        appsError={null}
        onRetryApps={onRetryApps}
        entries={makeEntries()}
        onRefreshAll={onRefreshAll}
        onRefreshApp={onRefreshApp}
        {...props}
      />
    </MemoryRouter>,
  );
  return { ...utils, onRefreshAll, onRefreshApp, onRetryApps };
}

beforeEach(() => {
  vi.clearAllMocks();
  apiApps.syncAppRepositoryFork.mockResolvedValue({ synced: true, alreadyUpToDate: false });
  apiGit.updateBranches.mockResolvedValue({ currentBranch: 'main', main: 'updated' });
  apiGit.checkoutBranch.mockResolvedValue({ success: true });
  apiGit.resetToDefaultBranch.mockResolvedValue({
    success: true,
    branch: 'main',
    previousBranch: 'feat/wip',
    previousHead: 'bbb2222333444',
    discardedFiles: 1,
    fetched: true,
  });
  apiAgents.addCosTask.mockResolvedValue({ id: 'task-123' });
  apiAgents.forceCosEvaluate.mockResolvedValue({ success: true });
  apiAgents.triggerCosOnDemandTask.mockResolvedValue({ success: true });
  apiProviders.getProviders.mockResolvedValue({
    activeProvider: 'codex',
    providers: [{ id: 'codex', name: 'Codex', type: 'cli', command: 'codex', enabled: true, models: ['gpt-5'], defaultModel: 'gpt-5' }],
  });
});

describe('AppsGitCheckouts', () => {
  it('renders checkout cards, failed rows with Retry, and non-git apps in Not listed', async () => {
    const { onRefreshApp } = renderView();

    const alpha = screen.getByRole('region', { name: 'Alpha' });
    expect(within(alpha).getByText('main @ aaa1111')).toBeInTheDocument();
    expect(within(alpha).getByText('Fork and checkout behind')).toBeInTheDocument();
    expect(within(alpha).getByText('Clean')).toBeInTheDocument();
    expect(within(alpha).getByRole('link', { name: 'Alpha' })).toHaveAttribute('href', '/apps/app-alpha/git');

    const beta = screen.getByRole('region', { name: 'Beta' });
    expect(within(beta).getByText('feat/wip @ bbb2222')).toBeInTheDocument();
    expect(within(beta).getByText('1 changed')).toBeInTheDocument();

    expect(screen.getByText(/Not listed: Gamma \(no repo\)/)).toBeInTheDocument();
    const errorRow = screen.getByText(/Checkout unreadable/).closest('div.flex');
    await userEvent.click(within(errorRow).getByRole('button', { name: 'Retry' }));
    expect(onRefreshApp).toHaveBeenCalledWith('app-delta');
  });

  it('filters by status pills and search query and resets filters', async () => {
    renderView();
    const filters = screen.getByRole('group', { name: 'Checkout status filters' });
    await userEvent.click(within(filters).getByRole('button', { name: 'Dirty (1)' }));
    expect(screen.queryByRole('region', { name: 'Alpha' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Beta' })).toBeInTheDocument();

    await userEvent.click(within(filters).getByRole('button', { name: 'Updates (1)' }));
    expect(screen.getByRole('region', { name: 'Alpha' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Beta' })).not.toBeInTheDocument();

    await userEvent.click(within(filters).getByRole('button', { name: 'Clean (0)' }));
    expect(screen.getByText('No git checkouts match this filter')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    expect(screen.getByRole('region', { name: 'Alpha' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Beta' })).toBeInTheDocument();

    await userEvent.type(screen.getByRole('searchbox', { name: 'Search git checkouts' }), 'feat/wip');
    expect(screen.queryByRole('region', { name: 'Alpha' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Beta' })).toBeInTheDocument();
  });

  it('supports Update app, Sync fork, Fetch branches, and Reconcile on a card', async () => {
    const { onRefreshApp } = renderView();
    const alpha = within(screen.getByRole('region', { name: 'Alpha' }));

    await userEvent.click(alpha.getByRole('button', { name: 'Sync fork' }));
    await waitFor(() => expect(apiApps.syncAppRepositoryFork).toHaveBeenCalledWith('app-alpha', { silent: true }));
    expect(onRefreshApp).toHaveBeenCalledWith('app-alpha');

    await userEvent.click(alpha.getByRole('button', { name: 'Fetch branches' }));
    await waitFor(() => expect(apiGit.updateBranches).toHaveBeenCalledWith('/repos/alpha'));

    await userEvent.click(alpha.getByRole('button', { name: 'Reconcile' }));
    await waitFor(() => expect(apiAgents.triggerCosOnDemandTask).toHaveBeenCalledWith('branch-reconcile', 'app-alpha', { silent: true }));
    expect(apiAgents.forceCosEvaluate).toHaveBeenCalled();

    await userEvent.click(alpha.getByRole('button', { name: 'Sync fork & update app' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Sync fork and update' }));
    expect(mockStartUpdate).toHaveBeenCalledWith('app-alpha', 'Alpha', { syncFork: true });
  });

  it('supports Open PR, Resolve with agent, branch checkout, and Reset to origin', async () => {
    const { onRefreshApp } = renderView();
    const alpha = within(screen.getByRole('region', { name: 'Alpha' }));
    const beta = within(screen.getByRole('region', { name: 'Beta' }));

    // Open PR on dirty Beta
    await userEvent.click(beta.getByRole('button', { name: 'Open PR' }));
    await waitFor(() => expect(apiAgents.addCosTask).toHaveBeenCalledWith(expect.objectContaining({
      app: 'app-beta',
      workflow: 'app-checkout-pr',
    }), { silent: true }));

    // Resolve with agent on Beta
    await userEvent.click(beta.getByRole('button', { name: 'Resolve with agent' }));
    const recoveryDialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(recoveryDialog).getByRole('button', { name: 'Start recovery agent' })).toBeEnabled());
    await userEvent.click(within(recoveryDialog).getByRole('button', { name: 'Start recovery agent' }));
    await waitFor(() => expect(apiAgents.addCosTask).toHaveBeenCalledWith(expect.objectContaining({
      app: 'app-beta',
      workflow: 'app-checkout-recovery',
    }), { silent: true }));

    // Expand branches on Alpha and checkout feat/next
    await userEvent.click(alpha.getByRole('button', { name: /Branches \(2\)/ }));
    await userEvent.click(alpha.getByRole('button', { name: 'Checkout feat/next' }));
    await waitFor(() => expect(apiGit.checkoutBranch).toHaveBeenCalledWith('/repos/alpha', 'feat/next'));
    expect(onRefreshApp).toHaveBeenCalledWith('app-alpha');

    // Reset to origin from overflow menu on Beta
    await userEvent.click(beta.getByRole('button', { name: 'More git actions for Beta' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Reset to origin/main' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Discard and reset' }));
    await waitFor(() => expect(apiGit.resetToDefaultBranch).toHaveBeenCalledWith('/repos/beta', { silent: true }));
    expect(onRefreshApp).toHaveBeenCalledWith('app-beta');
  });
});
