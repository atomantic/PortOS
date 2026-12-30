import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { usePortosRestartWatch } from './usePortosRestartWatch.js';
import { checkHealth } from '../services/apiSystem.js';
import toast from '../components/ui/Toast';

const socket = vi.hoisted(() => ({ handlers: new Map() }));
vi.mock('./useSocketEvent', () => ({
  subscribeSocketEvent: (event, handler) => {
    socket.handlers.set(event, handler);
    return () => socket.handlers.delete(event);
  },
}));
vi.mock('../services/apiSystem.js', () => ({ checkHealth: vi.fn() }));
vi.mock('../components/ui/Toast', () => ({
  default: { loading: vi.fn(), success: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
}));

let health;
let reload;
const up = (version, uptime) => { health = { version, uptime }; };
const down = () => { health = null; };
const advance = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
const pm2Stop = () => act(async () => {
  socket.handlers.get('portos:update:step')({ step: 'pm2-stop', status: 'running' });
});

// `currentVersion` is what an update status read from disk would pass in.
async function armedWatch(currentVersion) {
  const view = renderHook(() => usePortosRestartWatch({ active: true }));
  await act(() => view.result.current.captureBaseline(currentVersion));
  await pm2Stop();
  return view;
}

describe('usePortosRestartWatch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    socket.handlers.clear();
    checkHealth.mockImplementation(async () => {
      if (!health) throw new Error('unreachable');
      return { ...health };
    });
    reload = vi.fn();
    vi.stubGlobal('location', { reload });
    up('1.0.0', 500);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not reload while the old server is still answering after pm2-stop', async () => {
    await armedWatch('1.0.0');
    up('1.0.0', 504);
    await advance(10_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads after health goes down and comes back', async () => {
    await armedWatch('1.0.0');
    down();
    await advance(4000);
    expect(reload).not.toHaveBeenCalled();
    up('1.0.0', 600);
    await advance(4000);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('reloads when the uptime drops', async () => {
    await armedWatch('1.0.0');
    up('1.0.0', 2);
    await advance(4000);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('reloads when the running version changes', async () => {
    await armedWatch('1.0.0');
    up('2.0.0', 600);
    await advance(4000);
    expect(reload).toHaveBeenCalledOnce();
    expect(toast.success).toHaveBeenCalledWith('Updated to v2.0.0', expect.anything());
  });

  it('does not reload early when the page adopts an update after the pull', async () => {
    await armedWatch('2.0.0');
    await advance(10_000);
    expect(reload).not.toHaveBeenCalled();
    up('2.0.0', 2);
    await advance(4000);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('falls back to the caller version when the baseline health read fails', async () => {
    down();
    const view = renderHook(() => usePortosRestartWatch({ active: true }));
    await act(() => view.result.current.captureBaseline('1.0.0'));
    up('2.0.0', 2);
    await pm2Stop();
    await advance(4000);
    expect(reload).toHaveBeenCalledOnce();
  });
});
