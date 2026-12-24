/**
 * World Builder: hold a run's next AI call while its provider is paused after an error.
 *
 * PortOS pauses a provider for minutes when a call to it fails, whoever made that call. A build runs for
 * long and others wait behind it, so a short pause is waited out instead of failing them all.
 */
import { getProviderStatus, providerStatusEvents } from '../provider/providerStatus.js';

// A longer pause (a used-up plan, a broken sign-in) is the person's to settle: the call goes ahead and is refused with its reason.
const LONGEST_WAIT_MS = 20 * 60 * 1000;

const pauseLeft = (providerId) => {
  const { available, estimatedRecovery } = getProviderStatus(providerId);
  return available || !estimatedRecovery ? 0 : Date.parse(estimatedRecovery) - Date.now();
};

/** Resolves when the provider takes calls again, at once when it does; rejects when `signal` aborts. */
export async function waitForProvider(provider, signal) {
  let left = pauseLeft(provider.id);
  if (left > 0 && left <= LONGEST_WAIT_MS) console.log(`⏳ World Builder waits up to ${Math.ceil(left / 60_000)}m for ${provider.name || provider.id}, paused after an error`);
  while (left > 0 && left <= LONGEST_WAIT_MS) {
    await statusChangeOr(left + 50, signal);
    signal.throwIfAborted();
    left = pauseLeft(provider.id);
  }
}

/** Resolves at the next provider status change, after `ms`, or when `signal` aborts. */
function statusChangeOr(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      providerStatusEvents.off('status:changed', done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    providerStatusEvents.on('status:changed', done);
    signal.addEventListener('abort', done, { once: true });
  });
}
