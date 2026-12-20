import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

// Capture the socket handlers so a test can fire the 'disconnect' a dying
// server produces, and inspect what the hook emitted.
const socketHandlers = new Map();
const emitted = [];
vi.mock('../services/socket', () => ({
  default: {
    on: (event, fn) => { socketHandlers.set(event, fn); },
    off: (event, fn) => { if (socketHandlers.get(event) === fn) socketHandlers.delete(event); },
    emit: (event, payload) => { emitted.push({ event, payload }); },
  },
}));
const mockToast = vi.hoisted(() => Object.assign(vi.fn(), {
  success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn(),
}));
vi.mock('../components/ui/Toast', () => ({ default: mockToast }));
const mockCheckHealth = vi.fn();
vi.mock('../services/apiSystem.js', () => ({
  checkHealth: (...a) => mockCheckHealth(...a),
}));

import { useAppOperation } from './useAppOperation';
import { PORTOS_APP_ID } from '../lib/appIdentity';

// Fires 'disconnect' and advances past the unreachability-confirmation delay,
// flushing the checkHealth() microtask through it. The pending-effect flush
// first is what syncs the hook's `active` ref to the state a real dispatch
// would have reached over network time.
const disconnectAndConfirm = async () => {
  await act(async () => {});
  vi.useFakeTimers();
  socketHandlers.get('disconnect')();
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  vi.useRealTimers();
};

describe('useAppOperation — PortOS self-update handoff', () => {
  beforeEach(() => {
    socketHandlers.clear();
    emitted.length = 0;
    vi.clearAllMocks();
    mockCheckHealth.mockResolvedValue({ version: '2.24.0', uptime: 120 });
  });

  afterEach(() => { vi.useRealTimers(); });

  it('retains scope repair after the failed operation leaves the active set and clears it on retry', () => {
    const { result } = renderHook(() => useAppOperation({ appId: 'app-example' }));
    const context = { host: 'ghe.example.com', scopes: ['workflow'], command: 'gh auth refresh -h ghe.example.com -s workflow', refreshable: true };
    act(() => {
      result.current.startUpdate('app-example', 'Example', { syncFork: true });
      socketHandlers.get('app:update:step')({ appId: 'app-example', step: 'fork-sync', status: 'running', message: 'Syncing fork' });
      socketHandlers.get('app:update:error')({ appId: 'app-example', code: 'FORGE_TOKEN_SCOPE_MISSING', message: 'scope missing', context });
      socketHandlers.get('app:operations:active')({ operations: [] });
    });
    expect(result.current).toMatchObject({ isOperating: false, errorCode: 'FORGE_TOKEN_SCOPE_MISSING', errorContext: context });
    expect(result.current.steps).toEqual([expect.objectContaining({ step: 'fork-sync' })]);
    act(() => result.current.startUpdate('app-example', 'Example', { syncFork: true }));
    expect(result.current.errorContext).toBeNull();
    act(() => socketHandlers.get('app:update:error')({ appId: 'app-example', message: 'generic failure', context }));
    expect(result.current.errorContext).toBeNull();
  });

  it('records the running version before dispatching, without blocking the emit', () => {
    const { result } = renderHook(() => useAppOperation({ appId: PORTOS_APP_ID }));

    act(() => { result.current.startUpdate(PORTOS_APP_ID, 'PortOS'); });

    // Both in the same tick: the baseline probe must not sit between the click
    // and the dispatch, or every update pays a health round-trip of latency.
    expect(mockCheckHealth).toHaveBeenCalled();
    expect(emitted.some((e) => e.event === 'app:update' && e.payload.appId === PORTOS_APP_ID)).toBe(true);
  });

  it('reports `restarting` when the update takes the server down mid-run', async () => {
    // update.sh's `pm2 delete` kills the server — and this socket — during
    // pm2-stop, so `app:update:complete` never arrives and the operation stays
    // "in flight" forever. Every surface reading this hook would otherwise sit
    // on "Stopping PortOS apps..." indefinitely, even though the update
    // finishes fine in the background and the install comes back.
    const { result } = renderHook(() => useAppOperation({ appId: PORTOS_APP_ID }));
    act(() => { result.current.startUpdate(PORTOS_APP_ID, 'PortOS'); });
    expect(result.current.restarting).toBe(false);

    // A raw disconnect proves nothing on its own (PortOS is used remotely over
    // Tailscale) — the watch confirms the server is really unreachable first.
    mockCheckHealth.mockResolvedValue(null);
    await disconnectAndConfirm();

    await waitFor(() => expect(result.current.restarting).toBe(true));
    expect(mockToast.loading).toHaveBeenCalledWith(
      'PortOS is restarting...', expect.objectContaining({ id: 'portos-update-restart' }),
    );
  });

  it('ignores a blip that leaves the server reachable', async () => {
    const { result } = renderHook(() => useAppOperation({ appId: PORTOS_APP_ID }));
    act(() => { result.current.startUpdate(PORTOS_APP_ID, 'PortOS'); });

    // Health still answers — the socket dropped, the server did not.
    await disconnectAndConfirm();

    expect(result.current.restarting).toBe(false);
    expect(mockToast.loading).not.toHaveBeenCalled();
  });

  it('arms when the server already restarted before disconnect confirmation resolves, even after fast reconnect clears active operations', async () => {
    const { result } = renderHook(() => useAppOperation({ appId: PORTOS_APP_ID }));
    act(() => { result.current.startUpdate(PORTOS_APP_ID, 'PortOS'); });
    // Let captureBaseline settle at uptime 120 before disconnecting.
    await act(async () => {});

    // Server bounced back within the 1.5s confirmation delay (fresh uptime)
    // and its reconnect cleared the in-flight operation before the timer fired.
    mockCheckHealth.mockResolvedValue({ version: '2.24.0', uptime: 1 });
    vi.useFakeTimers();
    socketHandlers.get('disconnect')();
    act(() => { socketHandlers.get('app:operations:active')({ operations: [] }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    vi.useRealTimers();

    expect(mockToast.loading).toHaveBeenCalledWith(
      'PortOS is restarting...', expect.objectContaining({ id: 'portos-update-restart' }),
    );
  });

  it('does not arm on an unreachable health probe after an explicit app:update:error ended the update', async () => {
    const { result } = renderHook(() => useAppOperation({ appId: PORTOS_APP_ID }));
    act(() => { result.current.startUpdate(PORTOS_APP_ID, 'PortOS'); });
    await act(async () => {});

    mockCheckHealth.mockResolvedValue(null);
    vi.useFakeTimers();
    socketHandlers.get('disconnect')();
    act(() => {
      socketHandlers.get('app:update:error')({ appId: PORTOS_APP_ID, message: 'Preflight refused' });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    vi.useRealTimers();

    expect(result.current.restarting).toBe(false);
    expect(mockToast.loading).not.toHaveBeenCalled();
  });

  it('arms immediately when pm2-stop starts for a PortOS self-update', () => {
    const { result } = renderHook(() => useAppOperation({ appId: PORTOS_APP_ID }));
    act(() => { result.current.startUpdate(PORTOS_APP_ID, 'PortOS'); });

    act(() => {
      socketHandlers.get('app:update:step')({
        appId: PORTOS_APP_ID, step: 'pm2-stop', status: 'running', message: 'Stopping PortOS apps...',
      });
    });

    expect(result.current.restarting).toBe(true);
    expect(mockToast.loading).toHaveBeenCalledWith(
      'PortOS is restarting...', expect.objectContaining({ id: 'portos-update-restart' }),
    );
  });

  it('registers no restart listeners on a surface scoped to another app', async () => {
    // Another app's update never restarts PortOS, so that surface must neither
    // poll for a restart that is not coming nor hold dead handlers.
    renderHook(() => useAppOperation({ appId: 'example-managed-app' }));

    expect(socketHandlers.has('disconnect')).toBe(false);
    expect(socketHandlers.has('portos:update:step')).toBe(false);
  });

  it('ignores a PortOS restart frame on a surface scoped to another app', () => {
    // `app:update:step` is a BROADCAST, so a PortOS update running elsewhere
    // still reaches this surface's step handler. Arming off it would reload a
    // page that is watching an entirely different app's update.
    const { result } = renderHook(() => useAppOperation({ appId: 'example-managed-app' }));

    act(() => {
      socketHandlers.get('app:update:step')({
        appId: PORTOS_APP_ID, step: 'restart', status: 'running', message: 'Starting PortOS...',
      });
    });

    expect(result.current.restarting).toBe(false);
    expect(mockToast.loading).not.toHaveBeenCalled();
  });

  it('does not wait for a PortOS restart the update skipped', () => {
    // A skipped restart step means nothing is coming back up, so arming here
    // would leave the page waiting on a reload that never happens.
    const { result } = renderHook(() => useAppOperation({ appId: PORTOS_APP_ID }));

    act(() => {
      socketHandlers.get('app:update:step')({
        appId: PORTOS_APP_ID, step: 'restart', status: 'skipped', message: 'App is not running',
      });
    });

    expect(result.current.restarting).toBe(false);
    expect(mockToast.loading).not.toHaveBeenCalled();
  });

  it('does not seed a baseline for a non-PortOS update', () => {
    const { result } = renderHook(() => useAppOperation({ appId: 'example-managed-app' }));

    act(() => { result.current.startUpdate('example-managed-app', 'Example App'); });

    expect(mockCheckHealth).not.toHaveBeenCalled();
  });
});

describe('useAppOperation — scoped onComplete callback', () => {
  beforeEach(() => {
    socketHandlers.clear();
    emitted.length = 0;
    vi.clearAllMocks();
  });

  afterEach(() => { vi.useRealTimers(); });

  it('calls onComplete only for the scoped app, not for other apps', () => {
    const onCompleteA = vi.fn();
    const onCompleteB = vi.fn();

    renderHook(() => useAppOperation({ appId: 'app-a', onComplete: onCompleteA }));
    renderHook(() => useAppOperation({ appId: 'app-b', onComplete: onCompleteB }));

    act(() => {
      socketHandlers.get('app:update:complete')({
        appId: 'app-b',
        success: true,
        steps: [{ step: 'done', status: 'success' }],
      });
    });

    expect(onCompleteA).not.toHaveBeenCalled();
    expect(onCompleteB).toHaveBeenCalledTimes(1);
  });

  it('calls onComplete for scoped app on its completion frame', () => {
    const onComplete = vi.fn();

    renderHook(() => useAppOperation({ appId: 'app-a', onComplete }));

    act(() => {
      socketHandlers.get('app:update:complete')({
        appId: 'app-a',
        success: true,
        steps: [{ step: 'done', status: 'success' }],
      });
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('calls onComplete on a legacy frame for a scoped app', () => {
    const onComplete = vi.fn();

    renderHook(() => useAppOperation({ appId: 'app-a', onComplete }));

    act(() => {
      socketHandlers.get('app:update:complete')({
        success: true,
        steps: [{ step: 'done', status: 'success' }],
      });
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('calls onComplete for every completion on an unscoped consumer', () => {
    const onComplete = vi.fn();

    renderHook(() => useAppOperation({ onComplete }));

    act(() => {
      socketHandlers.get('app:update:complete')({
        appId: 'app-a',
        success: true,
        steps: [{ step: 'done', status: 'success' }],
      });
    });

    expect(onComplete).toHaveBeenCalledTimes(1);

    act(() => {
      socketHandlers.get('app:update:complete')({
        appId: 'app-b',
        success: true,
        steps: [{ step: 'done', status: 'success' }],
      });
    });

    expect(onComplete).toHaveBeenCalledTimes(2);
  });

  it('ignores scoped completion frames for apps with failed status', () => {
    const onComplete = vi.fn();

    renderHook(() => useAppOperation({ appId: 'app-a', onComplete }));

    act(() => {
      socketHandlers.get('app:update:complete')({
        appId: 'app-a',
        success: false,
        steps: [{ step: 'failed', status: 'error' }],
      });
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('forwards standardize options and exposes filesPreserved from the completion frame', () => {
    const { result } = renderHook(() => useAppOperation({ appId: 'app-a' }));
    act(() => result.current.startStandardize('app-a', 'Example', { overwriteEcosystem: true }));
    expect(emitted.find(e => e.event === 'app:standardize').payload).toEqual({ appId: 'app-a', overwriteEcosystem: true });
    expect(result.current.filesPreserved).toEqual([]);

    act(() => {
      socketHandlers.get('app:standardize:complete')({
        appId: 'app-a',
        success: true,
        result: { filesModified: [], filesPreserved: ['ecosystem.config.cjs'] },
      });
    });
    expect(result.current.completed).toBe(true);
    expect(result.current.filesPreserved).toEqual(['ecosystem.config.cjs']);
  });

  it('does not call onComplete for out-of-scope apps on standardize completion', () => {
    const onComplete = vi.fn();

    renderHook(() => useAppOperation({ appId: 'app-a', onComplete }));

    act(() => {
      socketHandlers.get('app:standardize:complete')({
        appId: 'app-b',
        success: true,
        steps: [{ step: 'done', status: 'success' }],
      });
    });

    expect(onComplete).not.toHaveBeenCalled();
  });

  it('calls onComplete for legacy frames on unscoped consumers', () => {
    const onComplete = vi.fn();

    renderHook(() => useAppOperation({ onComplete }));

    act(() => {
      socketHandlers.get('app:update:complete')({
        success: true,
        steps: [{ step: 'done', status: 'success' }],
      });
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
  });
});

describe('useAppOperation — deploy lifecycle', () => {
  beforeEach(() => {
    socketHandlers.clear();
    emitted.length = 0;
    vi.clearAllMocks();
  });

  afterEach(() => { vi.useRealTimers(); });

  const fire = (event, payload) => act(() => socketHandlers.get(event)(payload));
  const op = (result) => result.current.operations[0];

  it('tracks live deploy status as a deploy, even before the active snapshot arrives', () => {
    const { result } = renderHook(() => useAppOperation());
    fire('app:deploy:status', { appId: 'app-a', phase: 'build', message: 'Building' });
    expect(op(result)).toMatchObject({ type: 'deploy', steps: [expect.objectContaining({ step: 'build', status: 'running' })] });
    fire('app:deploy:status', { appId: 'app-a', phase: 'complete', message: 'Done' });
    expect(op(result).steps).toEqual([
      expect.objectContaining({ step: 'build', status: 'running' }),
      expect.objectContaining({ step: 'complete', status: 'done' }),
    ]);
  });

  it('keeps a successful deploy across the empty active snapshot, fires onComplete, then clears it', () => {
    vi.useFakeTimers();
    const onComplete = vi.fn();
    const { result } = renderHook(() => useAppOperation({ onComplete }));
    fire('app:operations:active', { operations: [{ appId: 'app-a', appName: 'A', type: 'deploy', steps: [] }] });
    fire('app:deploy:complete', { appId: 'app-a', success: true, code: 0, cancelled: false, timedOut: false });
    fire('app:operations:active', { operations: [] });
    expect(op(result)).toMatchObject({ type: 'deploy', completed: true, error: null });
    expect(onComplete).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(5000); });
    expect(result.current.operations).toEqual([]);
  });

  it.each([
    ['failure', { success: false, code: 1, error: 'exit 1' }, 'exit 1', false],
    ['timeout', { success: false, timedOut: true }, 'Deploy timed out', false],
    ['cancellation', { success: false, cancelled: true }, 'Deploy cancelled', true],
  ])('preserves a deploy %s across the empty active snapshot', (_n, payload, error, cancelled) => {
    const onComplete = vi.fn();
    const { result } = renderHook(() => useAppOperation({ onComplete }));
    fire('app:operations:active', { operations: [{ appId: 'app-a', appName: 'A', type: 'deploy', steps: [] }] });
    fire('app:deploy:complete', { appId: 'app-a', ...payload });
    fire('app:operations:active', { operations: [] });
    expect(op(result)).toMatchObject({ type: 'deploy', completed: false, error, cancelled });
    expect(result.current.isOperating).toBe(false);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('records a deploy error frame and re-syncs on a duplicate dispatch without failing the run', () => {
    const { result } = renderHook(() => useAppOperation());
    fire('app:operations:active', { operations: [{ appId: 'app-a', appName: 'A', type: 'deploy', steps: [] }] });
    fire('app:deploy:error', { appId: 'app-a', duplicate: true, message: 'already deploying' });
    expect(mockToast.error).toHaveBeenCalledWith('already deploying');
    expect(emitted.some(e => e.event === 'app:operations:list')).toBe(true);
    expect(op(result).error).toBeNull();
    fire('app:deploy:error', { appId: 'app-a', message: 'boom' });
    expect(op(result)).toMatchObject({ type: 'deploy', error: 'boom' });
  });
});
