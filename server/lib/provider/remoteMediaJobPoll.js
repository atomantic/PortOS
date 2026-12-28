// Shared polling, cancellation and unsettled billing bookkeeping for paid remote media jobs.
import { maintenance } from '../maintenanceAdmission.js';
import { hostSleptMs, isPermanentReadRefusal } from './remoteResultRead.js';

export function createRemoteJobEntry(meta, signal) {
  const entry = { ...meta, remoteTerminal: false, cancelPromise: null };
  // Derived workers already own the signal. Other providers still own their request controller.
  if (signal) return { ...entry, signal, get aborted() { return signal.aborted; } };
  return { ...entry, controller: new AbortController(), aborted: false };
}

function waitWithAbort(ms, signal) {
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

/** Add where to look to the failure of a submitted render whose result never arrived here. */
export function withAccountHint(reason, entry, providerName) {
  const id = String(entry.requestId || entry.taskId || entry.operationName || 'it').split('/').at(-1);
  return `${reason}. This render may be billed: look for ${id} in your ${providerName} account before you render it again`;
}

/** Appended to a failure that keeps the accepted request with its queue job. */
export const CHECK_AGAIN = 'Retry in the Render Queue checks this render again and does not pay for a new one';

/** The failure of a run after its submit: a result the provider has, but that was not saved here, says where to look. */
export const unsavedResultReason = (reason, err, entry, providerName) => (
  entry.remoteTerminal && !err?.renderFailed ? withAccountHint(reason, entry, providerName) : reason);

/** True for a failure that leaves open whether the provider rendered and billed the job: ask before paying again. */
export const isUncertainRenderError = (message) => /interrupted|after restart|timeout|timed out|may be billed/i.test(message || '');

/**
 * interpretStatus returns an outcome for terminal responses. A nonterminal
 * response can replace the deadline via onRunning before reporting progress.
 *
 * A status read is free and safe to repeat, and the render behind it is already
 * paid for, so an outage (no connection, a timeout, an unreadable body, 5xx) is
 * waited out until the deadline or a local cancel. Only a permanent refusal
 * counts toward maxStatusRetries. `readTimeoutMs` is fetchStatus's own limit.
 *
 * `entry.outcomeUnknown` records an end without a verdict from the provider. An entry with `canCheckAgain` (its
 * request id is saved with the queue job) is then not canceled when the last reads failed: the render may go on.
 */
export async function pollRemoteJob({
  entry, deadline, timeoutMs, pollIntervalMs, readTimeoutMs, maxStatusRetries, providerName,
  fetchStatus, interpretStatus, onRunning, onAbandon, onTerminal, onPoll, onStatus,
  timeoutReason = () => `${providerName} did not finish within ${Math.round(timeoutMs / 1000)}s`,
}) {
  const signal = entry.signal ?? entry.controller.signal;
  let refusals = 0;
  let failedReads = 0;
  let lastReadError = null;
  let readStartedAt;
  const giveUp = async ({ requestGone = false } = {}) => {
    entry.outcomeUnknown = !requestGone;
    if (entry.canCheckAgain && !entry.aborted && lastReadError && !requestGone) maintenance.markCurrentUnsettled();
    else await onAbandon(entry);
  };
  const waitForNextRead = async () => {
    await waitWithAbort(pollIntervalMs, signal);
    // The provider kept rendering while the host slept, so a laptop waking past
    // the deadline still gets to read the result.
    deadline += hostSleptMs(readStartedAt, readTimeoutMs + pollIntervalMs);
  };
  while (Date.now() < deadline && !entry.aborted) {
    onPoll?.();
    readStartedAt = Date.now();
    let status;
    try {
      status = await fetchStatus();
    } catch (err) {
      // A cancel can end the read itself; that is not an outage.
      if (entry.aborted) break;
      failedReads += 1;
      lastReadError = err?.message || String(err);
      if (isPermanentReadRefusal(err)) refusals += 1;
      if (refusals > maxStatusRetries) {
        const requestGone = err.upstreamStatus === 404 || err.upstreamStatus === 410;
        await giveUp({ requestGone });
        const problem = requestGone ? `${providerName} no longer has this request` : `${providerName} status checks failed ${refusals} times in a row`;
        return { outcome: 'failed', reason: withAccountHint(`${problem}: ${lastReadError}`, entry, providerName) };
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
  await giveUp();
  if (entry.aborted) return { outcome: 'canceled' };
  return { outcome: 'failed', reason: withAccountHint(`${timeoutReason()}${lastReadError ? `; last status error: ${lastReadError}` : ''}`, entry, providerName) };
}
