import { afterEach, describe, expect, it, vi } from 'vitest';
import { maintenance } from '../maintenanceAdmission.js';
import { cancelRemoteJobOnce, createRemoteJobEntry, pollRemoteJob } from './remoteMediaJobPoll.js';

vi.mock('../maintenanceAdmission.js', () => ({ maintenance: { markCurrentUnsettled: vi.fn() } }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('pollRemoteJob', () => {
  it('resets the retry count after a successful read and abandons on consecutive failures', async () => {
    vi.useFakeTimers();
    const fetchStatus = vi.fn()
      .mockRejectedValueOnce(new Error('temporary error'))
      .mockResolvedValueOnce('running')
      .mockRejectedValue(new Error('status unavailable'));
    const onAbandon = vi.fn();
    const onPoll = vi.fn();
    const onStatus = vi.fn();
    const entry = createRemoteJobEntry();
    const poll = pollRemoteJob({
      entry, deadline: Date.now() + 100, timeoutMs: 100, pollIntervalMs: 10,
      maxStatusRetries: 2, providerName: 'Example',
      fetchStatus, interpretStatus: () => undefined, onAbandon, onPoll, onStatus,
    });

    await vi.advanceTimersByTimeAsync(39);
    expect(fetchStatus).toHaveBeenCalledTimes(4);
    expect(onAbandon).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(poll).resolves.toEqual({
      outcome: 'failed',
      reason: 'Example status checks failed 3 times in a row: status unavailable',
    });
    expect(onPoll).toHaveBeenCalledTimes(5);
    expect(onStatus).toHaveBeenCalledExactlyOnceWith('running');
    expect(onAbandon).toHaveBeenCalledExactlyOnceWith(entry);
  });
});

describe('cancelRemoteJobOnce', () => {
  it('joins the same transport and checks remote settlement after it finishes', async () => {
    const entry = createRemoteJobEntry();
    const { promise, resolve } = Promise.withResolvers();
    const sendCancel = vi.fn(() => promise);
    const first = cancelRemoteJobOnce(entry, sendCancel);
    entry.remoteTerminal = true;
    const joined = vi.fn();
    const second = cancelRemoteJobOnce(entry, sendCancel).then(joined);
    await Promise.resolve();
    expect(joined).not.toHaveBeenCalled();

    resolve();
    await Promise.all([first, second]);
    expect(joined).toHaveBeenCalledOnce();
    expect(sendCancel).toHaveBeenCalledOnce();
    expect(maintenance.markCurrentUnsettled).not.toHaveBeenCalled();
  });

  it('marks a job unsettled when no cancel endpoint is available', async () => {
    const entry = createRemoteJobEntry();
    await cancelRemoteJobOnce(entry);
    expect(maintenance.markCurrentUnsettled).toHaveBeenCalledOnce();
    entry.remoteTerminal = true;
    const sendCancel = vi.fn();
    await cancelRemoteJobOnce(entry, sendCancel);
    expect(sendCancel).not.toHaveBeenCalled();
    expect(maintenance.markCurrentUnsettled).toHaveBeenCalledOnce();
  });
});
