// Shared polling, cancellation and unsettled billing bookkeeping for paid remote media jobs.
import { maintenance } from '../maintenanceAdmission.js';
import { isPermanentReadRefusal } from './remoteResultRead.js';

// A wait that overran its timer by this much means the host was asleep.
const HOST_SUSPENDED_MS = 60_000;

export function createRemoteJobEntry(meta, signal) {
  const entry = { ...meta, remoteTerminal: false, cancelPromise: null };
  // Derived workers already own the signal. Other providers still own their request controller.
  if (signal) return { ...entry, signal, get aborted() { return signal.aborted; } };
  return { ...entry, controller: new AbortController(), aborted: false };
}

export function waitWithAbort(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Join an existing cancel even if a status read just latched the terminal state.
 * A provider without a cancel endpoint still marks a submitted job unsettled.
 * The transport handles its own failures so the local outcome can be finalized.
 */
export async function cancelRemoteJobOnce(entry, sendCancel) {
  if (!entry.cancelPromise && !entry.remoteTerminal && sendCancel) {
    entry.cancelPromise = sendCancel();
  }
  if (entry.cancelPromise) await entry.cancelPromise;
  // A cancel acknowledgment alone does not prove the paid render stopped.
  if (!entry.remoteTerminal) maintenance.markCurrentUnsettled();
}

/**
 * interpretStatus returns an outcome for terminal responses. A nonterminal
 * response can replace the deadline via onRunning before reporting progress.
 *
 * A status read is free and safe to repeat, and the render behind it is already
 * paid for, so an outage (no connection, a timeout, an unreadable body, 5xx) is
 * waited out until the deadline or a local cancel. Only a permanent refusal
 * counts toward maxStatusRetries.
 */
export async function pollRemoteJob({
  entry, deadline, timeoutMs, pollIntervalMs, maxStatusRetries, providerName,
  fetchStatus, interpretStatus, onRunning, onAbandon, onTerminal, onPoll, onStatus,
  timeoutReason = () => `${providerName} did not finish within ${Math.round(timeoutMs / 1000)}s`,
}) {
  const signal = entry.signal ?? entry.controller.signal;
  let refusals = 0;
  let failedReads = 0;
  let lastReadError = null;
  const waitForNextRead = async () => {
    const wakeAt = Date.now() + pollIntervalMs;
    await waitWithAbort(pollIntervalMs, signal);
    // Timers stop while the host sleeps but the clock does not. The provider kept
    // rendering, so a laptop waking past the deadline still gets to read the result.
    const overrun = Date.now() - wakeAt;
    if (overrun > HOST_SUSPENDED_MS) deadline += overrun;
  };
  while (Date.now() < deadline && !entry.aborted) {
    onPoll?.();
    let status;
    try {
      status = await fetchStatus();
    } catch (err) {
      failedReads += 1;
      lastReadError = err?.message || String(err);
      if (isPermanentReadRefusal(err)) refusals += 1;
      if (refusals > maxStatusRetries) {
        await onAbandon(entry);
        return { outcome: 'failed', reason: `${providerName} status checks failed ${refusals} times in a row: ${lastReadError}` };
      }
      if (failedReads === 1) console.log(`⏳ ${providerName} status is unavailable, still waiting for the render: ${lastReadError}`);
      await waitForNextRead();
      continue;
    }

    if (failedReads) console.log(`📡 ${providerName} status is available again after ${failedReads} failed read${failedReads === 1 ? '' : 's'}`);
    refusals = 0;
    failedReads = 0;
    lastReadError = null;
    const terminal = interpretStatus(status);
    if (terminal) {
      // A terminal response from a read started within budget counts even
      // if the response arrives after the deadline.
      entry.remoteTerminal = true;
      if (onTerminal) return onTerminal(terminal);
      return entry.aborted ? { outcome: 'canceled' } : terminal;
    }
    deadline = onRunning?.(status) ?? deadline;
    onStatus?.(status);
    await waitForNextRead();
  }

  // This also sends cancellation when the receipt arrived after a local abort.
  await onAbandon(entry);
  if (entry.aborted) return { outcome: 'canceled' };
  return { outcome: 'failed', reason: `${timeoutReason()}${lastReadError ? `; last status error: ${lastReadError}` : ''}` };
}
