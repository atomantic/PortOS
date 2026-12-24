/**
 * Waiting for the machine-wide accelerator claim (`heavyJobClaim.js`).
 *
 * A release in this process is announced on `heavyJobClaimEvents`. A claim held by
 * another process (a worktree server, a CLI) has no push signal, so a waiter also
 * looks again on a bounded timer.
 */

import { claimHeavyLocalJob, heavyJobClaimEvents } from './heavyJobClaim.js';

export const HEAVY_CLAIM_RECHECK_MS = 30_000;

/** The user-facing reason a job waits, given the claim's holder (absent while a trainer recovers). */
export const heavyClaimWaitMessage = (holder) => (holder
  ? `Waiting for ${holder.kind} to finish`
  : 'Waiting for the local accelerator to free up');

/**
 * Claim the accelerator, waiting for as long as another job holds it. Resolves
 * with the held claim, or `{ ok: false, aborted: true }` once `signal` aborts.
 * `onWait(message)` runs after each refusal. Other claim errors reject.
 */
export async function claimHeavyLocalJobWhenFree({ kind, id, signal, onWait }) {
  for (;;) {
    // Listen before trying, so a release that lands during the attempt is not lost.
    let released = false;
    let wake = () => { released = true; };
    const onSignal = () => wake();
    heavyJobClaimEvents.on('released', onSignal);
    signal?.addEventListener('abort', onSignal);
    let timer;
    try {
      const claim = await claimHeavyLocalJob({ kind, id, signal });
      if (claim.ok || claim.aborted) return claim;
      await onWait?.(heavyClaimWaitMessage(claim.holder));
      if (!released && !signal?.aborted) {
        await new Promise((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, HEAVY_CLAIM_RECHECK_MS);
          timer.unref?.();
        });
      }
    } finally {
      clearTimeout(timer);
      heavyJobClaimEvents.off('released', onSignal);
      signal?.removeEventListener('abort', onSignal);
    }
  }
}
