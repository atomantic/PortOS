// Shared polling, cancellation and unsettled billing bookkeeping for paid remote media jobs.
import { maintenance } from '../maintenanceAdmission.js';

export const createRemoteJobEntry = (meta) => ({
  ...meta,
  controller: new AbortController(),
  aborted: false,
  remoteTerminal: false,
  cancelPromise: null,
});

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
 */
export async function pollRemoteJob({
  entry, deadline, timeoutMs, pollIntervalMs, maxStatusRetries, providerName,
  fetchStatus, interpretStatus, onRunning, onAbandon, onTerminal, onPoll, onStatus,
  timeoutReason = () => `${providerName} did not finish within ${Math.round(timeoutMs / 1000)}s`,
}) {
  let statusFailures = 0;
  while (Date.now() < deadline && !entry.aborted) {
    onPoll?.();
    let status;
    try {
      status = await fetchStatus();
    } catch (err) {
      statusFailures += 1;
      if (statusFailures > maxStatusRetries) {
        await onAbandon(entry);
        return { outcome: 'failed', reason: `${providerName} status checks failed ${statusFailures} times in a row: ${err?.message || err}` };
      }
      await waitWithAbort(pollIntervalMs, entry.controller.signal);
      continue;
    }

    statusFailures = 0;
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
    await waitWithAbort(pollIntervalMs, entry.controller.signal);
  }

  // This also sends cancellation when the receipt arrived after a local abort.
  await onAbandon(entry);
  return entry.aborted ? { outcome: 'canceled' } : { outcome: 'failed', reason: timeoutReason() };
}
