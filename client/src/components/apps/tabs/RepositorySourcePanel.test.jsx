import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { awaitEnabled } from '../../../test/enabledBarrier.js';

vi.mock('../../../services/apiCore.js', () => ({
  PORTOS_APP_ID: 'portos-default',
}));
vi.mock('../../../services/apiApps.js', () => ({
  getAppRepositorySources: vi.fn(),
  syncAppRepositoryFork: vi.fn(),
  handleSelfRestart: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));
vi.mock('../../../services/apiAgents.js', () => ({
  addCosTask: vi.fn(),
}));
vi.mock('../../../services/apiLocalLlm', async (importOriginal) => ({
  ...await importOriginal(),
  getToolUseModels: vi.fn().mockResolvedValue({ models: [] }),
}));
vi.mock('../useForgeScopeRefresh', () => ({
  default: vi.fn(() => ({ active: false, pending: false, device: null, start: vi.fn(), cancel: vi.fn() })),
}));
vi.mock('../../../hooks/useAppOperation', () => ({
  useAppOperation: vi.fn(),
}));

import { getAppRepositorySources, syncAppRepositoryFork } from '../../../services/apiApps.js';
import { addCosTask } from '../../../services/apiAgents.js';
import { getProviders } from '../../../services/apiProviders.js';
import { toast, Toaster } from '../../ui/Toast';
import useForgeScopeRefresh from '../useForgeScopeRefresh';
import { useAppOperation } from '../../../hooks/useAppOperation';
import RepositorySourcePanel from './RepositorySourcePanel';
import { MemoryRouter } from '../../../lib/router/index.js';

const source = ({
  id,
  label,
  branch,
  head,
  origin,
  localVsOrigin = { ahead: 0, behind: 0, state: 'current' },
  forkVsUpstream = null,
  forkSyncable,
}) => ({
  id,
  label,
  present: true,
  branch,
  head,
  shortHead: head.slice(0, 7),
  clean: true,
  origin: {
    hasOrigin: true,
    host: 'github.com',
    isGithub: true,
    head,
    shortHead: head.slice(0, 7),
    ...origin,
  },
  upstream: {
    host: 'github.com',
    fullName: `anima-research/${id === 'primary' ? 'example-app' : 'example-runtime'}`,
    branch,
  },
  localVsOrigin,
  forkVsUpstream,
  // Mirrors the server's `isForkSyncable` so fixtures carry the payload the
  // client actually reads (server/services/managedAppRepositories.js).
  forkSyncable: forkSyncable ?? (id === 'primary'
    && Boolean(origin?.isFork)
    && origin?.canPush === true
    && forkVsUpstream?.state !== 'diverged'),
  remoteFresh: true,
  remoteError: null,
});

const canonicalStatus = () => ({
  kind: 'managed-app',
  updateAvailable: true,
  updatePullsAll: true,
  updateRestartsApp: true,
  sources: [
    source({
      id: 'primary',
      label: 'Example App',
      branch: 'main',
      head: '1'.repeat(40),
      origin: {
        fullName: 'anima-research/example-app',
        isUpstream: true,
        isFork: false,
      },
      localVsOrigin: { ahead: 0, behind: 1, state: 'behind' },
    }),
    source({
      id: 'companion-1',
      label: 'example-runtime',
      branch: 'prod-serving',
      head: '2'.repeat(40),
      origin: {
        fullName: 'anima-research/example-runtime',
        isUpstream: true,
        isFork: false,
      },
    }),
  ],
});

beforeEach(() => {
  vi.clearAllMocks();
  useAppOperation.mockReturnValue({
    steps: [], isOperating: false, operationType: null, error: null, completed: false,
    startUpdate: vi.fn(),
  });
  getAppRepositorySources.mockResolvedValue(canonicalStatus());
  syncAppRepositoryFork.mockResolvedValue({ synced: true, alreadyUpToDate: false });
});

afterEach(() => {
  cleanup();
  toast.dismiss();
});

describe('managed app repository sources', () => {
  it('nests repository sources under the Git Status heading outline', async () => {
    render(<MemoryRouter><RepositorySourcePanel appId="app-example" appName="Example App" /></MemoryRouter>);
    expect(await screen.findByRole('heading', { level: 2, name: 'Repository sources' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 3, name: 'Example App' }).length).toBeGreaterThan(0);
    expect(screen.queryAllByRole('heading', { level: 4 })).toHaveLength(0);
  });

  it('explains a clean but diverged checkout rather than promising a normal managed update', async () => {
    const status = canonicalStatus();
    status.sources = [{ ...status.sources[0], localVsOrigin: { ahead: 1, behind: 25, state: 'diverged' } }];
    getAppRepositorySources.mockResolvedValue(status);
    render(<MemoryRouter><RepositorySourcePanel appId="app-example" appName="Example App" /></MemoryRouter>);
    expect(await screen.findByText('Checkout diverged')).toBeInTheDocument();
    expect(screen.getByText('Local and remote history have diverged. Reconcile the commits before updating the app.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resolve with agent' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Update app' })).not.toBeInTheDocument();
    expect(screen.queryByText('One managed update will bring the source stack forward.')).not.toBeInTheDocument();
  });

  it('lets an agent prepare a copy-only Eidoverse recovery after the migration check stops an update', async () => {
    addCosTask.mockResolvedValue({ id: 'world-recovery' });
    useAppOperation.mockReturnValue({
      steps: [{ step: 'eidoverse-world-check', status: 'failed', message: 'Legacy world found' }],
      isOperating: false, operationType: 'update', error: 'The world needs migration', completed: false,
      startUpdate: vi.fn(),
    });
    render(<MemoryRouter><RepositorySourcePanel appId="example-worlds" appName="Example Worlds" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Resolve with agent' }));
    await waitFor(() => expect(addCosTask).toHaveBeenCalledWith(expect.objectContaining({
      app: 'example-worlds', isInvestigation: true,
      prompt: expect.stringContaining('Do not edit or move live saves'),
    }), { silent: true }));
    expect(useAppOperation.mock.results[0].value.startUpdate).not.toHaveBeenCalled();
  });

  it('can check a legacy save even when the Worlds checkout is current', async () => {
    const status = canonicalStatus();
    status.updateAvailable = false;
    status.sources = status.sources.map(source => ({ ...source, localVsOrigin: { ahead: 0, behind: 0, state: 'current' } }));
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="example-worlds" appName="Example Worlds" canRecoverWorldSave />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check saves & update' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('recover an eligible legacy save with a verified backup');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update app' }));
    expect(useAppOperation().startUpdate).toHaveBeenCalledWith('example-worlds', 'Example Worlds', { syncFork: false });
  });

  it('updates stale submodules through the managed flow without a recovery agent', async () => {
    const status = canonicalStatus();
    status.sources = [{ ...status.sources[0], clean: false, submodulesOnly: true, localVsOrigin: { ahead: 0, behind: 0, state: 'current' } }];
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="portos-default" appName="PortOS" hasLocalChanges />);
    expect(await screen.findByText('submodules need updating')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resolve with agent' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Update app' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Update app' }));
    expect(useAppOperation().startUpdate).toHaveBeenCalledWith('portos-default', 'PortOS', { syncFork: false });
    expect(addCosTask).not.toHaveBeenCalled();
  });

  it('explains and versions both independent checkouts', async () => {
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    expect(await screen.findByText('Repository sources')).toBeInTheDocument();
    expect(screen.getByText('Independent companion checkout · not a submodule')).toBeInTheDocument();
    expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('main @ 1111111');
    expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('Checkout 1 behind');
    expect(screen.getByTestId('repository-source-companion-1')).toHaveTextContent('prod-serving @ 2222222');
    expect(screen.getByTestId('repository-source-companion-1')).toHaveTextContent('Current');
    expect(screen.getByRole('button', { name: 'Update app' })).toBeInTheDocument();
  });

  it('links each checkout’s fork and upstream to their repository homepages', async () => {
    const status = canonicalStatus();
    for (const entry of status.sources) {
      entry.origin = { ...entry.origin, fullName: `example-owner/${entry.label.toLowerCase().replace(' ', '-')}`, isUpstream: false, isFork: true };
    }
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    for (const entry of status.sources) {
      const card = within(await screen.findByTestId(`repository-source-${entry.id}`));
      const fork = card.getByRole('link', { name: `${entry.origin.fullName} (fork)` });
      const upstream = card.getByRole('link', { name: `${entry.upstream.fullName} (upstream)` });
      expect(fork).toHaveAttribute('href', `https://github.com/${entry.origin.fullName}`);
      expect(upstream).toHaveAttribute('href', `https://github.com/${entry.upstream.fullName}`);
      expect(upstream).toHaveAttribute('target', '_blank');
      expect(upstream).toHaveAttribute('rel', 'noopener noreferrer');
      expect(card.getByText('local checkout').closest('a')).toBeNull();
    }
  });

  it('leaves unrecognized or malformed repository identities as text', async () => {
    const status = canonicalStatus();
    const primary = status.sources[0];
    primary.origin = { ...primary.origin, host: 'unknown.example', isFork: true };
    primary.upstream = { ...primary.upstream, fullName: 'anima-research/example-app/another-page' };
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    const card = within(await screen.findByTestId('repository-source-primary'));
    expect(card.getByText('anima-research/example-app (fork)')).toBeInTheDocument();
    expect(card.getByText('anima-research/example-app/another-page (upstream)')).toBeInTheDocument();
    expect(card.queryByRole('link')).toBeNull();
  });

  it('keeps the current update step visible while the operation is running', async () => {
    useAppOperation.mockReturnValue({
      steps: [{ step: 'npm-install:root', status: 'running', message: 'Installing root dependencies...' }],
      isOperating: true,
      operationType: 'update',
      error: null,
      completed: false,
      startUpdate: vi.fn(),
    });
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    expect(await screen.findByRole('status', { name: 'App operation status' })).toBeInTheDocument();
    expect(screen.getAllByText('Installing root dependencies...').some((node) => node.getAttribute('role') === 'status')).toBe(true);
    expect(screen.getByRole('button', { name: 'Updating...' })).toBeDisabled();
  });

  it('keeps explicit manual continuation available while the automatic PortOS update waits', async () => {
    const startUpdate = vi.fn();
    useAppOperation.mockReturnValue({ steps: [{ step: 'waiting', status: 'running', message: 'Waiting for work' }],
      isOperating: true, operationType: 'update', startUpdate, error: null, completed: false, restarting: false });
    render(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);
    const button = await screen.findByRole('button', { name: 'Update now and interrupt active work' });
    expect(button).toBeEnabled();
    expect(screen.getByText(/Active work may fail or lose unsaved progress/)).toBeInTheDocument();
    fireEvent.click(button);
    expect(startUpdate).toHaveBeenCalledWith('portos-default', 'PortOS', { acknowledgeInterruption: true });
  });

  it('shows local, fork, and upstream as separate version hops and can sync only the fork', async () => {
    const status = canonicalStatus();
    status.sources[0] = source({
      id: 'primary',
      label: 'Example App',
      branch: 'main',
      head: '1'.repeat(40),
      origin: {
        fullName: 'example-owner/example-app',
        isUpstream: false,
        isFork: true, canPush: true,
      },
      forkVsUpstream: { available: true, ahead: 0, behind: 2, state: 'behind', error: null },
    });
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    const primary = await screen.findByTestId('repository-source-primary');
    expect(primary).toHaveTextContent('example-owner/example-app (fork)');
    expect(primary).toHaveTextContent('anima-research/example-app (upstream)');
    expect(screen.getByRole('button', { name: 'Sync fork & update app' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Sync fork' }));
    await waitFor(() => expect(syncAppRepositoryFork).toHaveBeenCalledWith('app-example', { silent: true }));
    expect(useAppOperation.mock.results[0].value.startUpdate).not.toHaveBeenCalled();
  });

  it('offers the combined update and explains its runtime merge when only the runtime branch is behind', async () => {
    const status = canonicalStatus();
    status.sources = [source({
      id: 'primary',
      label: 'Example App',
      branch: 'portos',
      head: '1'.repeat(40),
      origin: { fullName: 'example-owner/example-app', isUpstream: false, isFork: true, canPush: true },
      forkVsUpstream: { available: true, ahead: 0, behind: 0, state: 'current' },
    })];
    status.sources[0].runtimeBranchVsFork = { source: 'main', target: 'portos', behind: 2 };
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Sync fork & update app' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent("Merge main into portos on the GitHub fork.");
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sync fork and update' }));
    expect(useAppOperation.mock.results[0].value.startUpdate).toHaveBeenCalledWith(
      'app-example', 'Example App', { syncFork: true },
    );
    expect(syncAppRepositoryFork).not.toHaveBeenCalled();
  });

  it('offers the credential fix when the fork sync is refused for a missing token scope', async () => {
    const status = canonicalStatus();
    status.sources[0] = source({
      id: 'primary',
      label: 'Example App',
      branch: 'main',
      head: '1'.repeat(40),
      origin: { fullName: 'example-owner/example-app', isUpstream: false, isFork: true, canPush: true },
      forkVsUpstream: { available: true, ahead: 0, behind: 2, state: 'behind', error: null },
    });
    getAppRepositorySources.mockResolvedValue(status);
    syncAppRepositoryFork.mockRejectedValue(Object.assign(new Error('refused without `workflow` scope'), {
      code: 'FORGE_TOKEN_SCOPE_MISSING',
      context: { host: 'ghe.example.com', scopes: ['workflow'], command: 'gh auth refresh -h ghe.example.com -s workflow', refreshable: true },
    }));
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    await screen.findByTestId('repository-source-primary');
    fireEvent.click(screen.getByRole('button', { name: 'Sync fork' }));

    expect(await screen.findByText(/ghe\.example\.com token is missing the workflow scope/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Authorize workflow/ })).toBeInTheDocument();
  });

  it.each([
    { credential: 'oauth', command: 'gh auth refresh -h ghe.example.com -s workflow', refreshable: true },
    { credential: 'personal-access-token', command: null, refreshable: false },
    { credential: 'oauth', command: 'gh auth refresh -h ghe.example.com -s workflow', refreshable: false },
  ])('repairs a combined update scope refusal without automatically retrying ($credential, $refreshable)', async (guidance) => {
    const status = canonicalStatus();
    status.sources[0].origin = { ...status.sources[0].origin, isFork: true, canPush: true, isUpstream: false };
    status.sources[0].forkVsUpstream = { available: true, ahead: 0, behind: 2, state: 'behind' };
    status.sources[0].forkSyncable = true;
    getAppRepositorySources.mockResolvedValue(status);
    const startUpdate = vi.fn();
    const operation = { steps: [], isOperating: false, operationType: 'update', startUpdate };
    useAppOperation.mockImplementation(() => operation);
    const view = render(<RepositorySourcePanel appId="app-example" appName="Example App" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sync fork & update app' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sync fork and update' }));
    expect(screen.getByRole('button', { name: 'Reload to update again' })).toBeDisabled();

    Object.assign(operation, { error: 'workflow scope missing', errorCode: 'FORGE_TOKEN_SCOPE_MISSING',
      errorContext: { host: 'ghe.example.com', scopes: ['workflow'], ...guidance } });
    view.rerender(<RepositorySourcePanel appId="app-example" appName="Example App" />);
    expect(await screen.findByText(/ghe\.example\.com token is missing the workflow scope/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sync fork & update app' })).toBeEnabled();
    if (guidance.refreshable) {
      const authorize = screen.getByRole('button', { name: 'Authorize workflow' });
      fireEvent.click(authorize);
      expect(useForgeScopeRefresh.mock.results.at(-1).value.start).toHaveBeenCalledWith(['workflow']);
      act(() => useForgeScopeRefresh.mock.calls.at(-1)[0].onRefreshed());
      expect(screen.queryByRole('button', { name: 'Authorize workflow' })).not.toBeInTheDocument();
    } else {
      expect(screen.queryByRole('button', { name: 'Authorize workflow' })).not.toBeInTheDocument();
      expect(guidance.command ? screen.getByText(guidance.command) : screen.getByText(/personal access token, which can't be updated/)).toBeInTheDocument();
    }
    expect(startUpdate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Sync fork & update app' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sync fork and update' }));
    expect(startUpdate).toHaveBeenLastCalledWith('app-example', 'Example App', { syncFork: true });
    expect(startUpdate).toHaveBeenCalledTimes(2);
  });

  // Eidoverse's video checkout is cloned from `anima-research`'s fork of a third
  // project. The drift from upstream is real and worth reporting, but PortOS can
  // only read that fork — so the panel must say so instead of offering a sync
  // that would 403 and a badge that reads like a pending chore (#6321).
  it('reports a read-only fork\'s drift without offering a sync it cannot perform', async () => {
    const status = canonicalStatus();
    status.updateAvailable = false;
    status.sources[0] = source({
      id: 'primary',
      label: 'Example App',
      branch: 'main',
      head: '1'.repeat(40),
      origin: { fullName: 'anima-research/example-app', isUpstream: true, isFork: false },
    });
    status.sources[1] = source({
      id: 'companion-1',
      label: 'example-runtime',
      branch: 'prod-serving',
      head: '2'.repeat(40),
      origin: {
        fullName: 'other-owner/example-runtime',
        isUpstream: false,
        isFork: true,
        canPush: false,
      },
      forkVsUpstream: { available: true, ahead: 0, behind: 12, state: 'behind', error: null },
    });
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    const companion = await screen.findByTestId('repository-source-companion-1');
    expect(companion).toHaveTextContent('Fork is 12 commits behind');
    expect(companion).toHaveTextContent('cannot push to it');
    // Not "Fork 12 behind": that badge is a call to action, and there is none.
    expect(within(companion).getByText('Custom origin')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sync fork' })).toBeNull();
    expect(screen.getByText('All checkouts are current.')).toBeInTheDocument();
  });

  it('confirms that one managed update syncs the fork and updates every checkout', async () => {
    const status = canonicalStatus();
    status.sources[0] = source({
      id: 'primary',
      label: 'Example App',
      branch: 'main',
      head: '1'.repeat(40),
      origin: {
        fullName: 'example-owner/example-app',
        isUpstream: false,
        isFork: true, canPush: true,
      },
      forkVsUpstream: { available: true, ahead: 0, behind: 2, state: 'behind', error: null },
    });
    getAppRepositorySources.mockResolvedValue(status);
    const onUpdated = vi.fn();
    render(<RepositorySourcePanel appId="app-example" appName="Example App" onUpdated={onUpdated} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Sync fork & update app' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Pull 1 independent companion checkout');
    expect(dialog).toHaveTextContent("Run the app's configured update command, portos:update script, or update.sh/update.ps1 when present");
    expect(dialog).toHaveTextContent('Restart the app\'s managed processes');

    fireEvent.click(screen.getByRole('button', { name: 'Sync fork and update' }));
    await waitFor(() => expect(useAppOperation.mock.results[0].value.startUpdate).toHaveBeenCalledWith(
      'app-example', 'Example App', { syncFork: true },
    ));
    expect(syncAppRepositoryFork).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it('refreshes source status when the parent Git tab reports a branch update', async () => {
    const currentStatus = canonicalStatus();
    currentStatus.updateAvailable = false;
    currentStatus.sources[0] = source({
      id: 'primary',
      label: 'Example App',
      branch: 'main',
      head: '3'.repeat(40),
      origin: {
        fullName: 'anima-research/example-app',
        isUpstream: true,
        isFork: false,
      },
    });
    getAppRepositorySources
      .mockResolvedValueOnce(canonicalStatus())
      .mockResolvedValueOnce(currentStatus);

    const { rerender } = render(
      <RepositorySourcePanel appId="app-example" appName="Example App" refreshKey={0} />,
    );
    expect(await screen.findByText('Checkout 1 behind')).toBeInTheDocument();

    rerender(<RepositorySourcePanel appId="app-example" appName="Example App" refreshKey={1} />);

    await waitFor(() => expect(getAppRepositorySources).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('Current'));
  });

  it('locks the update action after dispatch until the page reloads', async () => {
    render(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Update app' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Update app' }));

    const updateButton = screen.getByRole('button', { name: 'Reload to update again' });
    expect(updateButton).toBeDisabled();
    expect(useAppOperation.mock.results[0].value.startUpdate).toHaveBeenCalledWith(
      'portos-default', 'PortOS', { syncFork: false },
    );
  });

  it('re-checks sources and unlocks the update button when a managed app update completes', async () => {
    let complete;
    useAppOperation.mockImplementation(({ onComplete }) => {
      complete = onComplete;
      return { ...useAppOperation.mock.results[0]?.value, steps: [], isOperating: false, startUpdate: vi.fn(), restarting: false };
    });
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update app' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Update app' }));
    expect(await screen.findByRole('button', { name: 'Reload to update again' })).toBeDisabled();

    const calls = getAppRepositorySources.mock.calls.length;
    act(() => complete());
    await waitFor(() => expect(getAppRepositorySources.mock.calls.length).toBe(calls + 1));
    expect(await screen.findByRole('button', { name: 'Update app' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Reload to update again' })).toBeNull();
  });

  it('refuses automatic fork sync after divergence but still permits updating from the fork as-is', async () => {
    const status = canonicalStatus();
    status.sources[0] = source({
      id: 'primary',
      label: 'Example App',
      branch: 'main',
      head: '1'.repeat(40),
      origin: {
        fullName: 'example-owner/example-app',
        isUpstream: false,
        isFork: true, canPush: true,
      },
      forkVsUpstream: { available: true, ahead: 1, behind: 2, state: 'diverged', error: null },
    });
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    expect(await screen.findByRole('button', { name: 'Fork needs reconciliation' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Update app from fork' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Update app' }));

    await waitFor(() => expect(useAppOperation.mock.results[0].value.startUpdate).toHaveBeenCalledOnce());
    expect(syncAppRepositoryFork).not.toHaveBeenCalled();
  });

  it('shows only the pullable deployment gap on a downstream primary fork', async () => {
    const status = canonicalStatus();
    status.sources[0] = source({
      id: 'primary',
      label: 'Example App',
      branch: 'portos',
      head: '1'.repeat(40),
      origin: { fullName: 'example-owner/example-app', isUpstream: false, isFork: true, canPush: false },
      localVsOrigin: { ahead: 0, behind: 3, state: 'behind' },
      forkVsUpstream: { available: true, ahead: 0, behind: 47, state: 'behind' },
    });
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);
    const primary = await screen.findByTestId('repository-source-primary');
    expect(primary).toHaveTextContent('Checkout 3 behind');
    expect(primary).not.toHaveTextContent('47');
    expect(screen.queryByRole('button', { name: 'Sync fork' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Update app from fork' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Update app' }));
    expect(useAppOperation.mock.results[0].value.startUpdate).toHaveBeenCalledWith('app-example', 'Example App', { syncFork: false });
  });

  it('never reports current when the fork-to-upstream comparison failed', async () => {
    const status = canonicalStatus();
    status.updateAvailable = false;
    status.sources[0] = source({
      id: 'primary',
      label: 'Example App',
      branch: 'main',
      head: '1'.repeat(40),
      origin: {
        fullName: 'example-owner/example-app',
        isUpstream: false,
        isFork: true, canPush: true,
      },
      forkVsUpstream: {
        available: false,
        ahead: null,
        behind: null,
        state: 'unknown',
        error: 'Could not compare the fork with canonical upstream',
      },
    });
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    const primary = await screen.findByTestId('repository-source-primary');
    expect(primary).toHaveTextContent('Upstream check unavailable');
    expect(primary).toHaveTextContent('fork freshness is unknown');
    expect(screen.getByText('Origin is current; the canonical upstream check is retried on the next refresh.')).toBeInTheDocument();
  });

  it('keeps an unanswered upstream lookup apart from origin freshness', async () => {
    const status = canonicalStatus();
    status.updateAvailable = false;
    status.sources = [{
      ...source({
        id: 'primary',
        label: 'Example App',
        branch: 'main',
        head: '1'.repeat(40),
        origin: { fullName: 'example-owner/example-app', isUpstream: null, isFork: false },
      }),
      upstream: null,
      upstreamError: 'GitHub API rate limit reached, so the canonical upstream repository is not known yet',
    }];
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    const primary = await screen.findByTestId('repository-source-primary');
    expect(primary).toHaveTextContent('Upstream check unavailable');
    expect(primary).toHaveTextContent('rate limit reached, so the canonical upstream repository is not known yet; it is checked again on the next refresh.');
    expect(primary).not.toHaveTextContent('may be stale');
    expect(screen.getByText('Origin is current; the canonical upstream check is retried on the next refresh.')).toBeInTheDocument();
    expect(screen.queryByText(/Remote freshness is unknown/)).toBeNull();
  });

  it('offers to update from a fork as-is after a FORK_SYNC_REQUIRED refusal', async () => {
    useAppOperation.mockReturnValue({
      steps: [], isOperating: false, operationType: 'update',
      error: 'Running from a fork (alice/PortOS). Sync your fork first, or acknowledge.',
      errorCode: 'FORK_SYNC_REQUIRED', completed: false,
      startUpdate: vi.fn(),
    });
    render(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);

    const retryButton = await screen.findByRole('button', { name: 'Update from fork as-is' });
    fireEvent.click(retryButton);

    expect(useAppOperation.mock.results[0].value.startUpdate).toHaveBeenCalledWith(
      'portos-default', 'PortOS', { acknowledgeFork: true },
    );
  });

  it('offers to update anyway after a PERSISTENT_MIND_IMAGES_IN_FLIGHT refusal', async () => {
    useAppOperation.mockReturnValue({
      steps: [], isOperating: false, operationType: 'update',
      error: 'Persistent Mind has 1 queued image message.',
      errorCode: 'PERSISTENT_MIND_IMAGES_IN_FLIGHT', completed: false,
      startUpdate: vi.fn(),
    });
    render(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);

    const retryButton = await screen.findByRole('button', { name: 'Update anyway (back up first)' });
    fireEvent.click(retryButton);

    expect(useAppOperation.mock.results[0].value.startUpdate).toHaveBeenCalledWith(
      'portos-default', 'PortOS', { acknowledgePersistentMindImageBackup: true },
    );
  });

  it('does not offer an acknowledgement retry for a refusal with no acknowledgement (AGENTS_ACTIVE)', async () => {
    useAppOperation.mockReturnValue({
      steps: [], isOperating: false, operationType: 'update',
      error: '1 CoS agent is running — updating would restart PortOS and sever it.',
      errorCode: 'AGENTS_ACTIVE', completed: false,
      startUpdate: vi.fn(),
    });
    render(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);

    await screen.findByText(/CoS agent is running/);
    expect(screen.queryByRole('button', { name: 'Update from fork as-is' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update anyway (back up first)' })).not.toBeInTheDocument();
  });

  it('does not mislabel an undiscovered repository topology as a custom origin', async () => {
    const status = canonicalStatus();
    status.updateAvailable = false;
    status.sources = [source({
      id: 'primary',
      label: 'Example App',
      branch: 'main',
      head: '1'.repeat(40),
      origin: {
        fullName: 'example-owner/example-app',
        isUpstream: null,
        isFork: false,
      },
    })];
    getAppRepositorySources.mockResolvedValue(status);
    render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    const primary = await screen.findByTestId('repository-source-primary');
    expect(primary).toHaveTextContent('Upstream check unavailable');
    expect(primary).not.toHaveTextContent('Custom origin');
    expect(screen.getByRole('button', { name: 'Update app' })).toBeInTheDocument();
  });
});

describe('PortOS self-update restart handoff', () => {
  it('swaps the banner copy to the restart notice once useAppOperation reports it', async () => {
    // The detection itself lives in useAppOperation (see its own suite). What
    // this panel owes the user is telling them the page will come back rather
    // than leaving "Stopping PortOS apps..." on screen with no explanation.
    useAppOperation.mockReturnValue({
      steps: [{ step: 'pm2-stop', status: 'running', message: 'Stopping PortOS apps...' }],
      isOperating: true, operationType: 'update', error: null, errorCode: null, completed: false,
      restarting: true,
      startUpdate: vi.fn(),
    });
    render(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);

    expect(await screen.findByText(
      'PortOS is restarting — this page reloads once it answers again.',
    )).toBeInTheDocument();
    // Every action stays locked while the install is coming back.
    expect(screen.getByRole('button', { name: 'Check sources' })).toBeDisabled();
  });
});

 it('replaces unsafe dirty-checkout updates with an explicitly configured recovery task', async () => {
  const status = canonicalStatus();
  status.sources[0].clean = false;
  getAppRepositorySources.mockResolvedValue(status);
  getProviders.mockResolvedValue({ activeProvider: 'example-cli', providers: [{ id: 'example-cli', name: 'Example CLI', type: 'cli', enabled: true, models: ['example-model'], defaultModel: 'example-model' }] });
  addCosTask.mockResolvedValue({ id: 'task-example' });
  render(<MemoryRouter><RepositorySourcePanel appId="app-example" appName="Example App" /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Resolve with agent' }));
  expect(screen.queryByRole('button', { name: 'Update app' })).not.toBeInTheDocument();
  expect(addCosTask).not.toHaveBeenCalled();
  const start = screen.getByRole('button', { name: 'Start recovery agent' });
  await awaitEnabled(start);
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'example-model' } });
  fireEvent.click(start);
  expect((await screen.findByRole('link', { name: 'Recovery queued · View task' })).getAttribute('href')).toBe('/cos/tasks?task=task-example');
  expect(addCosTask).toHaveBeenCalledWith(expect.objectContaining({ app: 'app-example', provider: 'example-cli', model: 'example-model', useWorktree: false, openPR: false, workflow: 'app-checkout-recovery', prompt: expect.stringMatching(/including untracked files and the index[\s\S]*never an acceptable resting place[\s\S]*empty stash list/) }), { silent: true });
  expect(useAppOperation().startUpdate).not.toHaveBeenCalled();
 });

describe('RepositorySourcePanel request-generation guard', () => {
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const currentStatusFor = (label) => ({
    kind: 'managed-app',
    updateAvailable: false,
    updatePullsAll: true,
    updateRestartsApp: true,
    sources: [
      source({
        id: 'primary',
        label,
        branch: 'main',
        head: '3'.repeat(40),
        origin: {
          fullName: 'anima-research/example-app',
          isUpstream: true,
          isFork: false,
        },
        localVsOrigin: { ahead: 0, behind: 0, state: 'current' },
      }),
    ],
  });

  const syncableStatusFor = (label) => ({
    ...canonicalStatus(),
    sources: [source({
      id: 'primary',
      label,
      branch: 'main',
      head: '1'.repeat(40),
      origin: { fullName: 'example-owner/example-app', isUpstream: false, isFork: true, canPush: true },
      forkVsUpstream: { available: true, ahead: 0, behind: 2, state: 'behind' },
    })],
  });

  it('clears the previous app cards, error and update dialog before the next app read settles', async () => {
    const appBRequest = deferred();
    getAppRepositorySources
      .mockResolvedValueOnce(syncableStatusFor('App A'))
      .mockRejectedValueOnce(new Error('App A check failed'))
      .mockReturnValueOnce(appBRequest.promise);
    const { rerender } = render(<RepositorySourcePanel appId="app-a" appName="App A" />);

    await screen.findByRole('heading', { name: 'App A' });
    fireEvent.click(screen.getByRole('button', { name: 'Check sources' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('App A check failed; showing the last source check.');
    fireEvent.click(screen.getByRole('button', { name: 'Sync fork & update app' }));
    expect(screen.getByRole('dialog', { name: 'Update App A?' })).toBeInTheDocument();

    rerender(<RepositorySourcePanel appId="app-b" appName="App B" />);

    expect(screen.getByRole('status', { name: 'Checking repository sources' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check sources' })).toBeDisabled();
    expect(screen.queryByRole('heading', { name: 'App A' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sync fork' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sync fork & update app' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await act(async () => { appBRequest.reject(new Error('App B check failed')); });

    expect(screen.getByRole('alert')).toHaveTextContent(/^App B check failed$/);
    expect(screen.queryByTestId('repository-source-primary')).not.toBeInTheDocument();
  });

  it('disables fork sync and both update choices while a fresh check is pending', async () => {
    const refresh = deferred();
    const startUpdate = vi.fn();
    useAppOperation.mockReturnValue({ steps: [], isOperating: false, startUpdate });
    const status = syncableStatusFor('App A');
    getAppRepositorySources
      .mockResolvedValueOnce(status)
      .mockReturnValueOnce(refresh.promise);
    render(<RepositorySourcePanel appId="app-a" appName="App A" canRecoverWorldSave />);

    const buttons = [
      await screen.findByRole('button', { name: 'Sync fork' }),
      screen.getByRole('button', { name: 'Update from published branch' }),
      screen.getByRole('button', { name: 'Sync fork & update app' }),
    ];
    for (const button of buttons) expect(button).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Check sources' }));

    for (const button of buttons) {
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(screen.getByRole('heading', { name: 'App A' })).toBeInTheDocument();
    expect(syncAppRepositoryFork).not.toHaveBeenCalled();
    expect(startUpdate).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await act(async () => { refresh.resolve(status); });

    for (const button of buttons) expect(button).toBeEnabled();
  });

  it('starts the next app with fresh preflight acknowledgements', async () => {
    const appBRequest = deferred();
    const startUpdate = vi.fn();
    useAppOperation.mockImplementation(({ appId }) => ({
      steps: [], isOperating: false, operationType: 'update', startUpdate,
      error: 'Update refused',
      errorCode: appId === 'app-a' ? 'FORK_SYNC_REQUIRED' : 'PERSISTENT_MIND_IMAGES_IN_FLIGHT',
    }));
    getAppRepositorySources.mockResolvedValueOnce(canonicalStatus()).mockReturnValueOnce(appBRequest.promise);
    const { rerender } = render(<RepositorySourcePanel appId="app-a" appName="App A" />);

    await screen.findByTestId('repository-source-primary');
    fireEvent.click(screen.getByRole('button', { name: 'Update from fork as-is' }));
    expect(startUpdate).toHaveBeenLastCalledWith('app-a', 'App A', { acknowledgeFork: true });

    rerender(<RepositorySourcePanel appId="app-b" appName="App B" />);
    const retry = screen.getByRole('button', { name: 'Update anyway (back up first)' });
    expect(retry).toBeDisabled();

    await act(async () => { appBRequest.resolve(currentStatusFor('App B')); });

    fireEvent.click(retry);
    expect(startUpdate).toHaveBeenLastCalledWith('app-b', 'App B', { acknowledgePersistentMindImageBackup: true });
  });

  it('starts only one fork sync when a second click arrives before the button is disabled', async () => {
    const sync = deferred();
    getAppRepositorySources.mockResolvedValue(syncableStatusFor('App A'));
    render(<RepositorySourcePanel appId="app-a" appName="App A" />);

    const button = await screen.findByRole('button', { name: 'Sync fork' });
    syncAppRepositoryFork.mockImplementationOnce(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return sync.promise;
    });

    fireEvent.click(button);

    expect(syncAppRepositoryFork).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Syncing fork...' })).toBeDisabled();
    await act(async () => { sync.resolve({ synced: true }); });
    expect(screen.getByRole('button', { name: 'Sync fork' })).toBeEnabled();
  });

  it.each([
    ['success', (sync) => sync.resolve({ synced: true })],
    ['failure', (sync) => sync.reject(new Error('App A fork sync failed'))],
  ])('ignores stale sync %s after switching apps', async (_outcome, settleSync) => {
    const appASync = deferred();
    const appBSync = deferred();
    syncAppRepositoryFork.mockReturnValueOnce(appASync.promise).mockReturnValueOnce(appBSync.promise);
    getAppRepositorySources.mockImplementation((appId) => Promise.resolve(
      syncableStatusFor(appId === 'app-a' ? 'App A' : 'App B'),
    ));
    function WithToaster({ children }) {
      return <>{children}<Toaster /></>;
    }
    const { rerender } = render(<RepositorySourcePanel appId="app-a" appName="App A" />, { wrapper: WithToaster });

    fireEvent.click(await screen.findByRole('button', { name: 'Sync fork' }));
    expect(screen.getByRole('button', { name: 'Syncing fork...' })).toBeDisabled();
    rerender(<RepositorySourcePanel appId="app-b" appName="App B" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sync fork' }));
    expect(syncAppRepositoryFork).toHaveBeenNthCalledWith(1, 'app-a', { silent: true });
    expect(syncAppRepositoryFork).toHaveBeenNthCalledWith(2, 'app-b', { silent: true });

    await act(async () => { settleSync(appASync); });

    expect(screen.getByRole('button', { name: 'Syncing fork...' })).toBeDisabled();
    expect(screen.getByRole('heading', { name: 'App B' })).toBeInTheDocument();
    expect(screen.queryByText(/Fork synced from upstream|App A fork sync failed/)).not.toBeInTheDocument();
    expect(getAppRepositorySources).toHaveBeenCalledTimes(2);

    await act(async () => { appBSync.resolve({ alreadyUpToDate: true }); });

    expect(screen.getByRole('button', { name: 'Sync fork' })).toBeEnabled();
    expect(getAppRepositorySources).toHaveBeenLastCalledWith('app-b', { silent: true });
    expect(getAppRepositorySources).toHaveBeenCalledTimes(3);
  });

  it('ignores a slower earlier response and error when a newer refreshKey check finishes first', async () => {
    const slowInitial = deferred();
    const fastRefresh = deferred();
    getAppRepositorySources
      .mockReturnValueOnce(slowInitial.promise)
      .mockReturnValueOnce(fastRefresh.promise);

    const { rerender } = render(
      <RepositorySourcePanel appId="app-example" appName="Example App" refreshKey={0} />,
    );
    expect(screen.getByRole('status', { name: 'Checking repository sources' })).toBeInTheDocument();

    rerender(<RepositorySourcePanel appId="app-example" appName="Example App" refreshKey={1} />);

    await act(async () => {
      fastRefresh.resolve(currentStatusFor('Example App'));
    });

    const primary = screen.getByTestId('repository-source-primary');
    expect(primary).toHaveTextContent('Current');
    expect(screen.getByRole('button', { name: 'Check sources' })).toBeEnabled();

    await act(async () => {
      slowInitial.resolve(canonicalStatus());
    });

    expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('Current');
    expect(screen.queryByText('Checkout 1 behind')).not.toBeInTheDocument();

    // A stale rejection arriving after a newer refresh succeeded must not render an error alert.
    const slowFailing = deferred();
    const fastRecovery = deferred();
    getAppRepositorySources
      .mockReturnValueOnce(slowFailing.promise)
      .mockReturnValueOnce(fastRecovery.promise);

    rerender(<RepositorySourcePanel appId="app-example" appName="Example App" refreshKey={2} />);
    rerender(<RepositorySourcePanel appId="app-example" appName="Example App" refreshKey={3} />);

    await act(async () => {
      fastRecovery.resolve(currentStatusFor('Example App'));
    });
    expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('Current');

    await act(async () => {
      slowFailing.reject(new Error('stale network timeout'));
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('Current');
  });

  it('does not prematurely clear refreshing when a superseded request resolves while a newer refresh is in flight', async () => {
    const req1 = deferred();
    const req2 = deferred();
    getAppRepositorySources
      .mockResolvedValueOnce(canonicalStatus())
      .mockReturnValueOnce(req1.promise)
      .mockReturnValueOnce(req2.promise);

    const { rerender } = render(
      <RepositorySourcePanel appId="app-example" appName="Example App" refreshKey={0} />,
    );
    expect(await screen.findByText('Checkout 1 behind')).toBeInTheDocument();

    rerender(<RepositorySourcePanel appId="app-example" appName="Example App" refreshKey={1} />);
    rerender(<RepositorySourcePanel appId="app-example" appName="Example App" refreshKey={2} />);

    expect(screen.getByRole('button', { name: 'Checking...' })).toBeDisabled();

    // Superseded req 1 resolves before req 2; refreshing stays true and stale payload is ignored.
    await act(async () => {
      req1.resolve(currentStatusFor('Stale App'));
    });

    expect(screen.getByRole('button', { name: 'Checking...' })).toBeDisabled();
    expect(screen.queryByText('Stale App')).not.toBeInTheDocument();
    expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('Checkout 1 behind');

    await act(async () => {
      req2.resolve(currentStatusFor('Fresh App'));
    });

    expect(screen.getByRole('button', { name: 'Check sources' })).toBeEnabled();
    expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('Fresh App');
    expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('Current');
  });

  it('drops an in-flight response from a previous appId when appId changes', async () => {
    const appARequest = deferred();
    const appBRequest = deferred();
    getAppRepositorySources
      .mockReturnValueOnce(appARequest.promise)
      .mockReturnValueOnce(appBRequest.promise);

    const { rerender } = render(
      <RepositorySourcePanel appId="app-a" appName="App A" />,
    );

    rerender(<RepositorySourcePanel appId="app-b" appName="App B" />);

    await act(async () => {
      appBRequest.resolve(currentStatusFor('App B'));
    });
    expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('App B');
    expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('Current');

    await act(async () => {
      appARequest.resolve(canonicalStatus());
    });
    expect(screen.getByTestId('repository-source-primary')).toHaveTextContent('App B');
    expect(screen.queryByText('Example App')).not.toBeInTheDocument();
    expect(screen.queryByText('Checkout 1 behind')).not.toBeInTheDocument();
  });
});

describe('update error recovery and banner controls', () => {
  it('releases the update latch on an ordinary error, supports dismiss, and retries with saved options', async () => {
    const status = canonicalStatus();
    status.sources[0] = source({
      id: 'primary',
      label: 'Example App',
      branch: 'main',
      head: '1'.repeat(40),
      origin: { fullName: 'example-owner/example-app', isUpstream: false, isFork: true, canPush: true },
      forkVsUpstream: { available: true, ahead: 0, behind: 2, state: 'behind', error: null },
    });
    getAppRepositorySources.mockResolvedValue(status);
    const startUpdate = vi.fn();
    const dismiss = vi.fn();
    const operation = {
      steps: [], isOperating: false, operationType: 'update',
      error: null, errorCode: null, errorContext: null, completed: false, restarting: false,
      startUpdate, dismiss,
    };
    useAppOperation.mockImplementation(() => operation);

    const { rerender } = render(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Sync fork & update app' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Sync fork and update' }));

    expect(startUpdate).toHaveBeenCalledWith('app-example', 'Example App', { syncFork: true });
    expect(screen.getByRole('button', { name: 'Reload to update again' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Check sources' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Sync fork' })).toBeDisabled();

    Object.assign(operation, { error: 'git pull failed: network timeout', errorCode: null });
    rerender(<RepositorySourcePanel appId="app-example" appName="Example App" />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Check sources' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Sync fork' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Sync fork & update app' })).toBeEnabled();
    });
    expect(screen.queryByRole('button', { name: 'Reload to update again' })).not.toBeInTheDocument();

    const dismissButton = screen.getByRole('button', { name: 'Dismiss Example App operation status' });
    fireEvent.click(dismissButton);
    expect(dismiss).toHaveBeenCalledWith('app-example');

    const retryButton = screen.getByRole('button', { name: 'Retry update' });
    expect(retryButton).toBeEnabled();
    fireEvent.click(retryButton);
    expect(startUpdate).toHaveBeenCalledTimes(2);
    expect(startUpdate).toHaveBeenLastCalledWith('app-example', 'Example App', { syncFork: true });
    expect(screen.getByRole('button', { name: 'Reload to update again' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Retry update' })).toBeDisabled();
  });

  it('clears stale interruption, backup, and fork acknowledgments on generic Retry update while preserving syncFork', async () => {
    const status = canonicalStatus();
    status.sources[0] = source({
      id: 'primary',
      label: 'PortOS',
      branch: 'main',
      head: '1'.repeat(40),
      origin: { fullName: 'example-owner/PortOS', isUpstream: false, isFork: true, canPush: true },
      forkVsUpstream: { available: true, ahead: 0, behind: 2, state: 'behind', error: null },
    });
    getAppRepositorySources.mockResolvedValue(status);
    const startUpdate = vi.fn();
    const operation = {
      steps: [], isOperating: false, operationType: 'update',
      error: null, errorCode: null, errorContext: null, completed: false, restarting: false,
      startUpdate, dismiss: vi.fn(),
    };
    useAppOperation.mockImplementation(() => operation);

    const { rerender } = render(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Sync fork & update app' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Sync fork and update' }));
    expect(startUpdate).toHaveBeenLastCalledWith('portos-default', 'PortOS', { syncFork: true });

    Object.assign(operation, { error: 'Fork sync required', errorCode: 'FORK_SYNC_REQUIRED' });
    rerender(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);
    fireEvent.click(screen.getByRole('button', { name: 'Update from fork as-is' }));
    expect(startUpdate).toHaveBeenLastCalledWith('portos-default', 'PortOS', {
      syncFork: true,
      acknowledgeFork: true,
    });

    Object.assign(operation, { error: 'Images in flight', errorCode: 'PERSISTENT_MIND_IMAGES_IN_FLIGHT' });
    rerender(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);
    fireEvent.click(screen.getByRole('button', { name: 'Update anyway (back up first)' }));
    expect(startUpdate).toHaveBeenLastCalledWith('portos-default', 'PortOS', {
      syncFork: true,
      acknowledgeFork: true,
      acknowledgePersistentMindImageBackup: true,
    });

    Object.assign(operation, { error: 'Active work running', errorCode: 'UPDATE_INTERRUPTION_REQUIRED' });
    rerender(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);
    fireEvent.click(screen.getByRole('button', { name: 'Update now and interrupt active work' }));
    expect(startUpdate).toHaveBeenLastCalledWith('portos-default', 'PortOS', {
      syncFork: true,
      acknowledgeFork: true,
      acknowledgePersistentMindImageBackup: true,
      acknowledgeInterruption: true,
    });

    Object.assign(operation, { error: 'git pull failed: network timeout', errorCode: null });
    rerender(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);

    const retryButton = screen.getByRole('button', { name: 'Retry update' });
    expect(retryButton).toBeEnabled();
    fireEvent.click(retryButton);
    expect(startUpdate).toHaveBeenLastCalledWith('portos-default', 'PortOS', { syncFork: true });

    // A later preflight refusal after the ordinary retry must not resurrect prior acknowledgments.
    Object.assign(operation, { error: 'Fork sync required', errorCode: 'FORK_SYNC_REQUIRED' });
    rerender(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);
    fireEvent.click(screen.getByRole('button', { name: 'Update from fork as-is' }));
    expect(startUpdate).toHaveBeenLastCalledWith('portos-default', 'PortOS', {
      syncFork: true,
      acknowledgeFork: true,
    });
  });

  it('re-enables GitRecoveryAction when an update fails on a dirty checkout', async () => {
    const cleanStatus = canonicalStatus();
    const dirtyStatus = canonicalStatus();
    dirtyStatus.sources[0].clean = false;
    getAppRepositorySources
      .mockResolvedValueOnce(cleanStatus)
      .mockResolvedValueOnce(dirtyStatus);

    const startUpdate = vi.fn();
    const operation = {
      steps: [], isOperating: false, operationType: 'update',
      error: null, errorCode: null, errorContext: null, completed: false, restarting: false,
      startUpdate, dismiss: vi.fn(),
    };
    useAppOperation.mockImplementation(() => operation);

    const { rerender } = render(<MemoryRouter><RepositorySourcePanel appId="app-example" appName="Example App" refreshKey={0} /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: 'Update app' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Update app' }));
    expect(screen.getByRole('button', { name: 'Reload to update again' })).toBeDisabled();

    Object.assign(operation, { error: 'Working tree modified during update', errorCode: null });
    rerender(<MemoryRouter><RepositorySourcePanel appId="app-example" appName="Example App" refreshKey={1} /></MemoryRouter>);

    const recoveryButton = await screen.findByRole('button', { name: 'Resolve with agent' });
    expect(recoveryButton).toBeEnabled();
  });

  it.each([
    {
      label: 'FORGE_TOKEN_SCOPE_MISSING',
      op: {
        error: 'workflow scope missing',
        errorCode: 'FORGE_TOKEN_SCOPE_MISSING',
        errorContext: { host: 'ghe.example.com', scopes: ['workflow'], refreshable: true },
      },
    },
    {
      label: 'Eidoverse save check failure',
      op: {
        steps: [{ step: 'eidoverse-world-check', status: 'failed', message: 'Legacy world found' }],
        error: 'The world needs migration',
        errorCode: null,
      },
    },
    {
      label: 'FORK_SYNC_REQUIRED',
      op: { error: 'Fork sync required', errorCode: 'FORK_SYNC_REQUIRED' },
    },
    {
      label: 'UPDATE_INTERRUPTION_REQUIRED',
      op: { error: 'Active work running', errorCode: 'UPDATE_INTERRUPTION_REQUIRED' },
    },
    {
      label: 'PERSISTENT_MIND_IMAGES_IN_FLIGHT',
      op: { error: 'Images in flight', errorCode: 'PERSISTENT_MIND_IMAGES_IN_FLIGHT' },
    },
    {
      label: 'AGENTS_ACTIVE',
      op: { error: 'CoS agent running', errorCode: 'AGENTS_ACTIVE' },
    },
  ])('does not show a duplicate Retry update button for $label', async ({ op }) => {
    useAppOperation.mockReturnValue({
      steps: [], isOperating: false, operationType: 'update',
      completed: false, restarting: false, startUpdate: vi.fn(), dismiss: vi.fn(),
      ...op,
    });
    render(<MemoryRouter><RepositorySourcePanel appId="portos-default" appName="PortOS" /></MemoryRouter>);

    await screen.findByTestId('repository-source-primary');
    expect(screen.getByRole('button', { name: 'Dismiss PortOS operation status' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry update' })).not.toBeInTheDocument();
  });

  it('keeps the PortOS self-update reload lock intact while restarting and after completion', async () => {
    let complete;
    const dismiss = vi.fn();
    const operation = {
      steps: [], isOperating: false, operationType: 'update',
      error: null, errorCode: null, completed: false, restarting: false,
      startUpdate: vi.fn(), dismiss,
    };
    useAppOperation.mockImplementation(({ onComplete }) => {
      complete = onComplete;
      return operation;
    });

    const { rerender } = render(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Update app' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Update app' }));
    expect(screen.getByRole('button', { name: 'Reload to update again' })).toBeDisabled();

    Object.assign(operation, { isOperating: true, restarting: true });
    rerender(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);
    expect(screen.getByRole('button', { name: 'Check sources' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Dismiss PortOS operation status' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry update' })).not.toBeInTheDocument();

    Object.assign(operation, { isOperating: false, restarting: false, completed: true });
    act(() => complete());
    rerender(<RepositorySourcePanel appId="portos-default" appName="PortOS" />);

    await waitFor(() => expect(getAppRepositorySources).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Reload to update again' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Check sources' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Dismiss PortOS operation status' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry update' })).not.toBeInTheDocument();
  });
});

