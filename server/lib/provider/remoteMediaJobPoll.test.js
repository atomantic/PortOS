import { afterEach, describe, expect, it, vi } from 'vitest';
import { maintenance } from '../maintenanceAdmission.js';
import { cancelRemoteJobOnce, createRemoteJobEntry, pollRemoteJob } from './remoteMediaJobPoll.js';

vi.mock('../maintenanceAdmission.js', () => ({ maintenance: { markCurrentUnsettled: vi.fn() } }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('pollRemoteJob', () => {
  const MINUTE = 60_000;
  const startPoll = (fetchStatus, overrides = {}) => {
    vi.useFakeTimers();
    const entry = createRemoteJobEntry({ requestId: 'request-7' });
    const onAbandon = vi.fn();
    const poll = pollRemoteJob({
      entry, deadline: Date.now() + 20 * MINUTE, timeoutMs: 20 * MINUTE, pollIntervalMs: 5000, readTimeoutMs: 15_000,
      maxStatusRetries: 2, providerName: 'Example', fetchStatus, onAbandon,
      interpretStatus: status => (status === 'done' ? { outcome: 'completed', outputUrl: 'https://example.com/out.mp4' } : undefined),
      ...overrides,
    });
    return { entry, onAbandon, poll };
  };
  const inAccount = '. This render may be billed: look for request-7 in your Example account before you render it again';
  const offline = () => Promise.reject(new TypeError('fetch failed'));
  const answered = (status) => Promise.reject(Object.assign(new Error(`HTTP ${status}`), { upstreamStatus: status }));

  it.each([['no connection', offline], ['HTTP 503', () => answered(503)], ['HTTP 429', () => answered(429)]])(
    'waits out several minutes of %s and returns the finished render without a cancel', async (_name, fail) => {
      const recoversAt = Date.now() + 8 * MINUTE;
      const { onAbandon, poll } = startPoll(vi.fn(() => (Date.now() < recoversAt ? fail() : Promise.resolve('done'))));
      await vi.advanceTimersByTimeAsync(9 * MINUTE);
      await expect(poll).resolves.toEqual({ outcome: 'completed', outputUrl: 'https://example.com/out.mp4' });
      expect(onAbandon).not.toHaveBeenCalled();
    });

  it.each([
    [401, 'status checks failed 3 times in a row', true],
    [404, 'no longer has this request', false],
  ])('gives up on a permanent HTTP %i after the retry count and cancels once', async (status, problem, outcomeUnknown) => {
    const fetchStatus = vi.fn(() => answered(status));
    const { entry, onAbandon, poll } = startPoll(fetchStatus);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(poll).resolves.toEqual({
      outcome: 'failed', reason: `Example ${problem}: HTTP ${status}${inAccount}`,
    });
    expect(entry.outcomeUnknown).toBe(outcomeUnknown);
    expect(fetchStatus).toHaveBeenCalledTimes(3);
    expect(onAbandon).toHaveBeenCalledExactlyOnceWith(entry);
  });

  it.each([['refused reads', () => answered(401)], ['an outage', offline]])(
    'does not cancel a render that can be checked again after %s', async (_name, fail) => {
      const { entry, onAbandon, poll } = startPoll(vi.fn(fail));
      entry.canCheckAgain = true;
      await vi.advanceTimersByTimeAsync(21 * MINUTE);
      await expect(poll).resolves.toMatchObject({ outcome: 'failed' });
      expect(onAbandon).not.toHaveBeenCalled();
      expect(maintenance.markCurrentUnsettled).toHaveBeenCalledOnce();
    });

  it('forgets refusals once a read succeeds', async () => {
    const fetchStatus = vi.fn()
      .mockImplementationOnce(() => answered(404)).mockImplementationOnce(() => answered(404))
      .mockResolvedValueOnce('running')
      .mockImplementationOnce(() => answered(404)).mockImplementationOnce(() => answered(404))
      .mockResolvedValue('done');
    const { poll } = startPoll(fetchStatus);
    await vi.advanceTimersByTimeAsync(25_000);
    await expect(poll).resolves.toMatchObject({ outcome: 'completed' });
  });

  it('fails once at the deadline of a longer outage, naming the last read error and where to look', async () => {
    const { entry, onAbandon, poll } = startPoll(vi.fn(offline));
    await vi.advanceTimersByTimeAsync(21 * MINUTE);
    await expect(poll).resolves.toEqual({
      outcome: 'failed', reason: `Example did not finish within 1200s; last status error: fetch failed${inAccount}`,
    });
    expect(onAbandon).toHaveBeenCalledExactlyOnceWith(entry);
  });

  it('ends on a local cancel during an outage without waiting for the next read', async () => {
    const { entry, onAbandon, poll } = startPoll(vi.fn(offline));
    await vi.advanceTimersByTimeAsync(12_000);
    entry.aborted = true;
    entry.controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    await expect(poll).resolves.toEqual({ outcome: 'canceled' });
    expect(onAbandon).toHaveBeenCalledExactlyOnceWith(entry);
  });

  it('sends the cancel of a render that could be checked again when the user cancels it during an outage', async () => {
    const { entry, onAbandon, poll } = startPoll(vi.fn(offline));
    entry.canCheckAgain = true;
    await vi.advanceTimersByTimeAsync(12_000);
    entry.aborted = true;
    entry.controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    await expect(poll).resolves.toEqual({ outcome: 'canceled' });
    expect(onAbandon).toHaveBeenCalledExactlyOnceWith(entry);
  });

  it('reads a render that finished while the computer slept past the deadline', async () => {
    const fetchStatus = vi.fn().mockResolvedValueOnce('running').mockImplementationOnce(offline).mockResolvedValue('done');
    const { onAbandon, poll } = startPoll(fetchStatus);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(poll).resolves.toMatchObject({ outcome: 'completed' });
    expect(onAbandon).not.toHaveBeenCalled();
  });

  it('keeps waiting after the computer slept past the deadline in the middle of a read', async () => {
    const fetchStatus = vi.fn()
      .mockImplementationOnce(async () => { vi.setSystemTime(Date.now() + 60 * MINUTE); return offline(); })
      .mockResolvedValue('done');
    const { poll } = startPoll(fetchStatus);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(poll).resolves.toMatchObject({ outcome: 'completed' });
  });

  it('gives reads that hang until their own limit no extra time', async () => {
    const hang = () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('timed out')), 15_000));
    const { poll } = startPoll(vi.fn(hang));
    await vi.advanceTimersByTimeAsync(21 * MINUTE);
    await expect(poll).resolves.toMatchObject({ outcome: 'failed' });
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
