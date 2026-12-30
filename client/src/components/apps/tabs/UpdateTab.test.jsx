import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

// ── Mock socket — capture registered handlers so the test can fire 'disconnect' ──
const handlers = new Map();
vi.mock('../../../services/socket', () => ({
  default: {
    // Fans out like the real socket: the tab and the restart watch both take step frames.
    on: (event, fn) => {
      if (!handlers.has(event)) {
        const listeners = new Set();
        handlers.set(event, Object.assign((...args) => { for (const listener of listeners) listener(...args); }, { listeners }));
      }
      handlers.get(event).listeners.add(fn);
    },
    off: (event, fn) => {
      handlers.get(event)?.listeners.delete(fn);
      if (handlers.get(event)?.listeners.size === 0) handlers.delete(event);
    },
  },
}));

// ── Mock toast ────────────────────────────────────────────────────────────────
const mockToast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: mockToast }));

// ── Mock API ──────────────────────────────────────────────────────────────────
const mockGetUpdateStatus = vi.fn();
const mockCheckHealth = vi.fn();
const mockExecutePortosUpdate = vi.fn();
const mockSyncPortosFork = vi.fn();
vi.mock('../../../services/apiSystem.js', () => ({
  getUpdateStatus: (...a) => mockGetUpdateStatus(...a),
  checkHealth: (...a) => mockCheckHealth(...a),
  executePortosUpdate: (...a) => mockExecutePortosUpdate(...a),
  checkForUpdate: vi.fn(),
  ignoreUpdateVersion: vi.fn(),
  clearIgnoredVersions: vi.fn(),
  syncPortosFork: (...a) => mockSyncPortosFork(...a),
}));

vi.mock('./AutoUpdatePanel', () => ({ default: () => null }));
vi.mock('./NodeRuntimePanel', () => ({ default: ({ busy }) => <output data-testid="node-runtime" data-busy={String(!!busy)} /> }));
vi.mock('./ChromeUpdatePanel', () => ({ default: () => null }));

const UpdateTab = (await import('./UpdateTab')).default;

const OUT_OF_SYNC_STATUS = {
  currentVersion: '2.24.0',
  installState: { outOfSync: true, runningStaleCode: true },
};

// Fires 'disconnect' and advances past the 1.5s unreachability-confirmation
// delay in handleDisconnect, flushing the checkHealth() microtask through it.
const fireDisconnectAndConfirm = async () => {
  // Flush pending passive effects FIRST. The component mirrors `updating` into
  // `updatingRef` via a separate effect (`useEffect(() => { updatingRef.current
  // = updating }, [updating])`), and handleDisconnect's guard reads that ref
  // synchronously. runUpdate() calls setUpdating(true) outside any act (after
  // awaiting the pre-update health check), so the "Reconciling..." button —
  // driven directly by the `updating` state — can commit to the DOM (and
  // satisfy the caller's waitFor) a scheduler tick before the ref-sync effect
  // runs. Without this flush the
  // ref can still be stale-false when we fire 'disconnect', the confirmation
  // timer never arms, and "Restarting..." never appears: the intermittent CI
  // failure (#2065). Draining effects here syncs the ref to the state
  // production always reaches over real network time.
  await act(async () => {});
  vi.useFakeTimers();
  handlers.get('disconnect')();
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  vi.useRealTimers();
};

describe('UpdateTab reconcile flow', () => {
  beforeEach(() => {
    handlers.clear();
    mockGetUpdateStatus.mockReset().mockResolvedValue(OUT_OF_SYNC_STATUS);
    mockCheckHealth.mockReset().mockResolvedValue({ version: '2.24.0', uptime: 120 });
    mockExecutePortosUpdate.mockReset().mockResolvedValue({ tag: 'v2.24.0' });
    mockToast.mockClear();
    mockToast.loading.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('arms the restart-polling fallback once a disconnect is confirmed by an unreachable health check', async () => {
    render(<UpdateTab />);

    const button = await screen.findByRole('button', { name: 'Reconcile Now' });
    fireEvent.click(button);

    // runUpdate flips to "Reconciling..." once the update starts.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reconciling...' })).toBeTruthy());
    expect(mockExecutePortosUpdate).toHaveBeenCalledWith({ reconcile: true });

    // The server process dies mid-update (pm2-stop kills it) before it ever
    // emits a 'restart' step or 'portos:update:complete' — only the socket
    // disconnecting tells the client the process is gone. Simulate the real
    // death: the health check that follows the disconnect also fails.
    expect(handlers.has('disconnect')).toBe(true);
    mockCheckHealth.mockResolvedValue(null);
    await fireDisconnectAndConfirm();

    // The fallback must arm from a confirmed 'disconnect' — the UI should not
    // stay stuck showing "Reconciling..." forever waiting for a step event
    // that will never arrive from the now-dead process.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restarting...' })).toBeTruthy());
    // The confirmation check must be silent — a real disconnect is the
    // primary case this fallback exists for, and a generic "Server
    // unreachable" toast firing right alongside the intended "restarting"
    // toast would be a confusing double-toast on the common path.
    expect(mockCheckHealth).toHaveBeenLastCalledWith({ silent: true });
  });

  it('does not pop an undismissable "restarting" toast if the component unmounts before the disconnect confirmation resolves', async () => {
    const { unmount } = render(<UpdateTab />);

    const button = await screen.findByRole('button', { name: 'Reconcile Now' });
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reconciling...' })).toBeTruthy());

    // The server really did go down (confirms), but the user navigated away
    // before the 1.5s confirmation delay elapsed. Nothing is left mounted to
    // ever dismiss a toast.loading({ duration: Infinity }) popped after this.
    mockCheckHealth.mockResolvedValue(null);
    // Flush pending effects so updatingRef is true when we fire 'disconnect'
    // (see fireDisconnectAndConfirm) — otherwise the confirmation timer never
    // arms and this asserts "no toast" for the wrong reason.
    await act(async () => {});
    vi.useFakeTimers();
    handlers.get('disconnect')();
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    vi.useRealTimers();

    expect(mockToast.loading).not.toHaveBeenCalled();
  });

  it('ignores a disconnect caused by a transient network blip (server still reachable)', async () => {
    render(<UpdateTab />);

    const button = await screen.findByRole('button', { name: 'Reconcile Now' });
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reconciling...' })).toBeTruthy());

    // PortOS is commonly used remotely over Tailscale — a socket 'disconnect'
    // can fire from a mobile network blip during the pre-pm2-stop steps, well
    // before the server actually dies. The health check right after the
    // disconnect still succeeds (server alive, same pre-update version), so
    // this must NOT be treated as proof of a restart.
    expect(handlers.has('disconnect')).toBe(true);
    await fireDisconnectAndConfirm();

    expect(screen.getByRole('button', { name: 'Reconciling...' })).toBeTruthy();
    expect(mockToast.loading).not.toHaveBeenCalled();
  });

  it('still confirms a real disconnect under StrictMode (mountedRef survives the dev-mode phantom mount→cleanup→remount)', async () => {
    // React 18 StrictMode (on app-wide in main.jsx) double-invokes effects on
    // mount: mount → cleanup → remount. A mountedRef implemented as a bare
    // `useRef(true)` + cleanup-only effect never resets to `true` on the
    // remount, so it reads permanently `false` for the rest of the
    // component's real lifetime — silently killing the disconnect
    // confirmation fallback in dev mode from the very first render. Plain
    // `render()` doesn't reproduce this; wrap in StrictMode explicitly.
    render(<StrictMode><UpdateTab /></StrictMode>);

    const button = await screen.findByRole('button', { name: 'Reconcile Now' });
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reconciling...' })).toBeTruthy());

    mockCheckHealth.mockResolvedValue(null);
    await fireDisconnectAndConfirm();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Restarting...' })).toBeTruthy());
  });

  it('ignores a disconnect that happens while no update is in progress', async () => {
    render(<UpdateTab />);
    await screen.findByRole('button', { name: 'Reconcile Now' });

    expect(handlers.has('disconnect')).toBe(true);
    await fireDisconnectAndConfirm();

    // No update was running, so disconnect must not fake-arm the restart flow.
    expect(screen.getByRole('button', { name: 'Reconcile Now' })).toBeTruthy();
    expect(mockToast.loading).not.toHaveBeenCalled();
  });

  it('surfaces stale pinned submodules as a reconcile action', async () => {
    mockGetUpdateStatus.mockResolvedValue({
      currentVersion: '2.24.0',
      installState: {
        outOfSync: true,
        submodules: { stale: true, paths: ['lib/example'] },
      },
    });

    render(<UpdateTab />);

    expect(await screen.findByText(/1 submodule checkout is out of sync with the revisions pinned by PortOS/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reconcile Now' })).toHaveAttribute(
      'title',
      expect.stringMatching(/sync pinned submodules/i),
    );
  });
});

describe('UpdateTab fork sync', () => {
  const forkStatus = {
    ...OUT_OF_SYNC_STATUS,
    updateAvailable: true,
    latestRelease: { version: '2.25.0' },
    remoteInfo: { isFork: true, hasOrigin: true, fullName: 'example/PortOS' },
    upstream: { fullName: 'upstream/PortOS' },
  };

  beforeEach(() => {
    handlers.clear();
    mockGetUpdateStatus.mockReset().mockResolvedValue(forkStatus);
    mockCheckHealth.mockReset().mockResolvedValue({ version: '2.24.0', uptime: 120 });
    mockExecutePortosUpdate.mockReset().mockResolvedValue({ restart: false });
    mockSyncPortosFork.mockReset();
    mockToast.success.mockClear();
  });

  it.each([
    ['Sync Fork Only', null],
    ['Sync Fork & Update', {}],
    ['Sync Fork & Reconcile', { reconcile: true }],
  ])('refreshes status after %s and runs only the requested action', async (name, options) => {
    mockSyncPortosFork.mockResolvedValue({ alreadyUpToDate: true });
    mockGetUpdateStatus.mockResolvedValueOnce(forkStatus)
      .mockResolvedValue({ ...forkStatus, currentVersion: '2.24.1' });
    render(<UpdateTab />);

    const button = await screen.findByRole('button', { name });
    await act(async () => { fireEvent.click(button); });

    expect(mockSyncPortosFork).toHaveBeenCalledExactlyOnceWith({}, { silent: true });
    expect(mockToast.success).toHaveBeenCalledExactlyOnceWith('Fork already up to date with upstream/PortOS');
    expect(await screen.findByText('v2.24.1')).toBeTruthy();
    if (options) {
      expect(mockExecutePortosUpdate).toHaveBeenCalledExactlyOnceWith(options);
    } else {
      expect(mockExecutePortosUpdate).not.toHaveBeenCalled();
    }
  });

  it.each(['Sync Fork Only', 'Sync Fork & Update'])('shows sync errors from %s and stops the action', async name => {
    mockSyncPortosFork.mockRejectedValue(new Error('Fork has diverged'));
    render(<UpdateTab />);

    fireEvent.click(await screen.findByRole('button', { name }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Fork has diverged');
    expect(screen.getByRole('button', { name })).toBeEnabled();
    expect(mockGetUpdateStatus).toHaveBeenCalledTimes(1);
    expect(mockExecutePortosUpdate).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
  });
});

describe('UpdateTab — active CoS manual update availability', () => {
  it('shows a maintenance refusal and leaves the regular update action available', async () => {
    mockGetUpdateStatus.mockReset().mockResolvedValue(OUT_OF_SYNC_STATUS);
    mockExecutePortosUpdate.mockResolvedValueOnce({ started: true });
    render(<UpdateTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconcile Now' }));
    await waitFor(() => expect(mockExecutePortosUpdate).toHaveBeenCalledOnce());

    const message = 'No update was started: another PortOS update or one of its install steps is still running. Wait for it to finish, then update again.';
    act(() => handlers.get('portos:update:error')({ code: 'MAINTENANCE_HELD', message }));

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByRole('button', { name: 'Reconcile Now' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Update now and interrupt active work' })).toBeNull();
  });

  it('offers late asynchronous continuation and retains reconcile, fork and image-backup acknowledgments', async () => {
    mockGetUpdateStatus.mockReset().mockResolvedValue({ ...OUT_OF_SYNC_STATUS,
      remoteInfo: { isFork: true, hasOrigin: true, fullName: 'example/PortOS' } });
    mockExecutePortosUpdate.mockRejectedValueOnce(Object.assign(new Error('Back up image work first'), { code: 'PERSISTENT_MIND_IMAGES_IN_FLIGHT' }))
      .mockResolvedValue({ started: true });
    render(<UpdateTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconcile from Fork As-Is' }));
    fireEvent.click(await screen.findByRole('button', { name: /I backed up image work/ }));
    await waitFor(() => expect(mockExecutePortosUpdate).toHaveBeenCalledTimes(2));
    act(() => handlers.get('portos:update:error')({ code: 'UPDATE_INTERRUPTION_REQUIRED', message: 'Active work may be interrupted. Save your work.' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Update now and interrupt active work' }));
    await waitFor(() => expect(mockExecutePortosUpdate).toHaveBeenLastCalledWith({ reconcile: true, acknowledgeFork: true,
      acknowledgePersistentMindImageBackup: true, acknowledgeInterruption: true }));
  });
  it('shows the risk and sends interruption acknowledgment only after explicit continuation', async () => {
    mockGetUpdateStatus.mockReset().mockResolvedValue({ ...OUT_OF_SYNC_STATUS, activeCosAgents: 1 });
    mockExecutePortosUpdate.mockRejectedValueOnce(Object.assign(new Error('Active work may lose unsaved progress. Save your work before continuing.'), { code: 'UPDATE_INTERRUPTION_REQUIRED' }))
      .mockResolvedValueOnce({ started: true });
    render(<UpdateTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconcile Now' }));
    const continueButton = await screen.findByRole('button', { name: 'Update now and interrupt active work' });
    expect(mockExecutePortosUpdate).toHaveBeenCalledWith({ reconcile: true });
    expect(screen.getByText(/Active work may lose unsaved progress/)).toBeTruthy();
    fireEvent.click(continueButton);
    await waitFor(() => expect(mockExecutePortosUpdate).toHaveBeenLastCalledWith({ reconcile: true, acknowledgeInterruption: true }));
  });
  beforeEach(() => {
    handlers.clear();
    mockCheckHealth.mockReset().mockResolvedValue({ version: '2.24.0', uptime: 120 });
    mockExecutePortosUpdate.mockReset();
    mockToast.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps reconcile available and shows interruption risks while agents are live', async () => {
    mockGetUpdateStatus.mockReset().mockResolvedValue({
      ...OUT_OF_SYNC_STATUS,
      activeCosAgents: 2,
    });
    render(<UpdateTab />);

    await screen.findByText(/Updating will interrupt active work/i);
    expect(screen.getByText(/2 agents are currently running/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reconcile Now' })).toBeTruthy();
  });

  it('shows reconcile without an interruption warning when no agents are running', async () => {
    mockGetUpdateStatus.mockReset().mockResolvedValue({
      ...OUT_OF_SYNC_STATUS,
      activeCosAgents: 0,
    });
    render(<UpdateTab />);

    await screen.findByRole('button', { name: 'Reconcile Now' });
    expect(screen.queryByText(/Updating will interrupt/i)).toBeNull();
  });

  it('keeps Update Now and Ignore available while agents run', async () => {
    mockGetUpdateStatus.mockReset().mockResolvedValue({
      currentVersion: '2.24.0',
      updateAvailable: true,
      latestRelease: { version: '2.25.0' },
      remoteInfo: { isFork: false, hasOrigin: true, fullName: 'atomantic/PortOS' },
      activeCosAgents: 1,
    });
    render(<UpdateTab />);

    await screen.findByText(/Updating will interrupt active work/i);
    expect(screen.queryByRole('button', { name: 'Update Now' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Ignore v2\.25\.0/i })).toBeTruthy();
  });

  it('keeps all fork update and sync actions available while agents run', async () => {
    mockGetUpdateStatus.mockReset().mockResolvedValue({
      currentVersion: '2.24.0',
      updateAvailable: true,
      latestRelease: { version: '2.25.0' },
      remoteInfo: { isFork: true, hasOrigin: true, fullName: 'alice/PortOS' },
      upstream: { fullName: 'atomantic/PortOS' },
      activeCosAgents: 1,
    });
    render(<UpdateTab />);

    await screen.findByText(/Updating will interrupt active work/i);
    expect(screen.queryByRole('button', { name: 'Sync Fork & Update' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Update from Fork As-Is' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sync Fork Only' })).toBeTruthy();
  });

  it('keeps restart buttons when an agent starts while the update surface is showing (activity event)', async () => {
    let agentCount = 0;
    mockGetUpdateStatus.mockReset().mockImplementation(async () => ({
      currentVersion: '2.24.0',
      updateAvailable: true,
      latestRelease: { version: '2.25.0' },
      remoteInfo: { isFork: false, hasOrigin: true, fullName: 'atomantic/PortOS' },
      activeCosAgents: agentCount,
    }));
    vi.useFakeTimers();
    render(<UpdateTab />);

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('button', { name: 'Update Now' })).toBeTruthy();
    expect(screen.queryByText(/Updating will interrupt/i)).toBeNull();

    agentCount = 1;
    await act(async () => { handlers.get('system:activity')({}); });
    vi.useRealTimers();

    expect(screen.queryByRole('button', { name: 'Update Now' })).toBeTruthy();
    expect(screen.getByText(/Updating will interrupt active work/i)).toBeTruthy();
  });

  it('clears the warning when the last agent finishes (activity event)', async () => {
    let agentCount = 1;
    mockGetUpdateStatus.mockReset().mockImplementation(async () => ({
      ...OUT_OF_SYNC_STATUS,
      activeCosAgents: agentCount,
    }));
    vi.useFakeTimers();
    render(<UpdateTab />);

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText(/Updating will interrupt active work/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reconcile Now' })).toBeTruthy();

    agentCount = 0;
    await act(async () => { handlers.get('system:activity')({}); });
    vi.useRealTimers();

    expect(screen.queryByText(/Updating will interrupt/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Reconcile Now' })).toBeTruthy();
  });
});

describe('UpdateTab — last update log', () => {
  beforeEach(() => {
    handlers.clear();
    mockCheckHealth.mockReset().mockResolvedValue({ version: '2.24.0', uptime: 120 });
    mockExecutePortosUpdate.mockReset();
    mockToast.mockClear();
  });

  it('wraps a long single-line update log so its tail stays reachable', async () => {
    // Real update logs contain long unbroken paths/URLs. The app shell is
    // `overflow-x-hidden`, so an unwrapped <pre> clips the tail with no
    // horizontal scrollbar to recover it — the wrap pair is the fix.
    const log = `error: ${'no-spaces-in-this-path/'.repeat(20)}done`;
    mockGetUpdateStatus.mockReset().mockResolvedValue({
      currentVersion: '2.24.0',
      lastUpdateResult: { success: false, version: '2.25.0', log },
    });

    render(<UpdateTab />);

    const pre = await screen.findByText(log);
    expect(pre.tagName).toBe('PRE');
    expect(pre.className).toContain('whitespace-pre-wrap');
    expect(pre.className).toContain('break-all');
    // A multi-thousand-line log must not push the rest of the tab off-screen.
    expect(pre.className).toContain('overflow-y-auto');
  });
});

it('never shows an unknown version: a failed first read has a Retry, a failed refresh keeps the last answer', async () => {
  handlers.clear();
  mockGetUpdateStatus.mockReset().mockRejectedValueOnce(new Error('status down'))
    .mockResolvedValueOnce(OUT_OF_SYNC_STATUS).mockRejectedValueOnce(new Error('status down'));
  render(<UpdateTab />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the update status — status down');
  expect(screen.queryByText('Current Version')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('v2.24.0')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();

  await act(async () => { handlers.get('portos:update:checked')({}); });
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the update status');
  expect(screen.getByText('v2.24.0')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Reconcile Now' })).toBeTruthy();
});

it('reads once per recovery, coalesces events, never polls, and releases listeners', async () => {
  vi.useFakeTimers();
  mockGetUpdateStatus.mockReset().mockResolvedValue(OUT_OF_SYNC_STATUS);
  const view = render(<UpdateTab />);
  await act(async () => {});
  expect(mockGetUpdateStatus).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(mockGetUpdateStatus).toHaveBeenCalledTimes(1);
  await act(async () => {
    handlers.get('portos:update:checked')({});
    handlers.get('portos:auto-update:changed')({});
  });
  expect(mockGetUpdateStatus).toHaveBeenCalledTimes(2);
  await act(async () => { handlers.get('connect')(); });
  expect(mockGetUpdateStatus).toHaveBeenCalledTimes(3);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(mockGetUpdateStatus).toHaveBeenCalledTimes(4);
  view.unmount();
  expect(handlers.size).toBe(0);
  vi.useRealTimers();
});

describe('UpdateTab — a self-update this page did not start', () => {
  const idle = {
    ...OUT_OF_SYNC_STATUS,
    updateAvailable: true,
    latestRelease: { version: '2.25.0' },
    remoteInfo: { isFork: true, hasOrigin: true, fullName: 'example/PortOS' },
    ignoredVersions: ['2.23.0'],
  };
  const running = { ...idle, updateInProgress: true, deferredUpdate: { phase: 'running' } };
  const waiting = { ...idle, updateInProgress: false, deferredUpdate: { phase: 'waiting' } };
  const CONTROLS = ['Check for Updates', 'Sync Fork & Reconcile', 'Reconcile from Fork As-Is', 'Sync Fork & Update',
    'Sync Fork Only', 'Update from Fork As-Is', /Ignore v2\.25\.0/, /Clear All/];
  const expectControls = enabled => {
    for (const name of CONTROLS) {
      const button = screen.getByRole('button', { name });
      if (enabled) expect(button).toBeEnabled();
      else expect(button).toBeDisabled();
    }
    expect(screen.getByTestId('node-runtime')).toHaveAttribute('data-busy', String(!enabled));
  };
  const emit = async (event, payload = {}) => { await act(async () => { handlers.get(event)(payload); }); };

  beforeEach(() => {
    handlers.clear();
    mockGetUpdateStatus.mockReset().mockResolvedValue(running);
    mockCheckHealth.mockReset().mockResolvedValue({ version: '2.24.0', uptime: 120 });
    mockExecutePortosUpdate.mockReset();
    mockToast.loading.mockClear();
    mockToast.success.mockClear();
  });

  afterEach(() => { vi.useRealTimers(); });

  it('locks the controls, says why, and watches the restart from a pm2-stop step', async () => {
    render(<UpdateTab />);

    expect(await screen.findByText('A PortOS update is running')).toBeInTheDocument();
    expectControls(false);

    await act(async () => {});
    await emit('portos:update:step', { step: 'pm2-stop', status: 'running' });
    expect(mockToast.loading).toHaveBeenCalledOnce();
    expect(mockExecutePortosUpdate).not.toHaveBeenCalled();
  });

  it.each(['starting', 'running'])('watches a confirmed disconnect when the deferred phase is %s', async phase => {
    mockGetUpdateStatus.mockResolvedValue({ ...idle, deferredUpdate: { phase } });
    render(<UpdateTab />);
    await screen.findByText('A PortOS update is running');

    mockCheckHealth.mockResolvedValue(null);
    await fireDisconnectAndConfirm();

    expect(mockToast.loading).toHaveBeenCalledOnce();
  });

  it('keeps the first restart baseline when a later read already reports the new version', async () => {
    render(<UpdateTab />);
    await screen.findByText('A PortOS update is running');

    mockGetUpdateStatus.mockResolvedValue({ ...running, currentVersion: '2.26.0' });
    await emit('maintenance:changed');
    expect(await screen.findByText('v2.26.0')).toBeInTheDocument();

    // Uptime has not dropped, so only the version difference can prove the restart.
    mockCheckHealth.mockResolvedValue({ version: '2.26.0', uptime: 500 });
    vi.useFakeTimers();
    await emit('portos:update:step', { step: 'restart', status: 'running' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(mockToast.success).toHaveBeenCalledWith('Updated to v2.26.0', expect.anything());
    vi.clearAllTimers();
  });

  it.each([
    ['settles without a restart', 'maintenance:changed', undefined],
    ['fails', 'portos:update:error', { message: 'Update failed at step "build"' }],
  ])('re-enables the controls once the run %s', async (_, event, payload) => {
    render(<UpdateTab />);
    await screen.findByText('A PortOS update is running');

    mockGetUpdateStatus.mockResolvedValue(idle);
    await emit(event, payload);

    await waitFor(() => expect(screen.queryByText('A PortOS update is running')).toBeNull());
    expectControls(true);
    if (payload) expect(screen.getByRole('alert')).toHaveTextContent(payload.message);
    mockCheckHealth.mockResolvedValue(null);
    await fireDisconnectAndConfirm();
    expect(mockToast.loading).not.toHaveBeenCalled();
  });

  it('shows a waiting update without locking the controls, then locks them when it starts', async () => {
    mockGetUpdateStatus.mockResolvedValue(waiting);
    render(<UpdateTab />);

    expect(await screen.findByText('A PortOS update is waiting')).toBeInTheDocument();
    expectControls(true);
    mockCheckHealth.mockResolvedValue(null);
    await fireDisconnectAndConfirm();
    expect(mockToast.loading).not.toHaveBeenCalled();

    mockGetUpdateStatus.mockResolvedValue(running);
    await emit('maintenance:changed');

    expect(await screen.findByText('A PortOS update is running')).toBeInTheDocument();
    expect(screen.queryByText('A PortOS update is waiting')).toBeNull();
    expectControls(false);
  });
});
