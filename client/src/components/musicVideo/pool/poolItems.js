/** What the two contact sheets over a video's media pool (Assets, Swap) share about its items. */
import { mediaDeleteOutcome } from '../../../lib/mediaDeleteOutcome.js';
import toast from '../../ui/Toast';

export const CHIP = 'min-h-[44px] rounded border px-2 text-xs pointer-fine:sm:min-h-[28px]';
export const ACTION = 'inline-flex min-h-[44px] items-center gap-1 rounded border border-port-border px-3 text-xs disabled:opacity-50 pointer-fine:sm:min-h-[32px]';
/** `useSocketResource` options for a locally applied mutation that a later read still has to confirm. */
export const RECONCILE_PENDING = { reconcilePending: true };

export const poolKey = (item) => `${item.kind}:${item.assetId}`;
const batchKey = (targets) => targets.map(poolKey).sort().join('|');
/** The server's MEDIA_IN_USE refusal of a pool delete, remembered for the batch it refused; null for any other error. */
export const poolInUseRefusal = (err, targets) => (err?.code === 'MEDIA_IN_USE' ? { batch: batchKey(targets), message: err.message } : null);
/** The refusal text while it still describes this batch (so "Delete anyway" never forces a different pick), else null. */
export const poolInUseFor = (refusal, targets) => (refusal?.batch === batchKey(targets) ? refusal.message : null);
/**
 * What a pool delete response means for the listed targets: `gone` keys leave the
 * pool, `pending` maps a key to the marker an asset keeps while its owner is
 * unreachable. Notices other than plain success are toasted. A response without
 * per-item results (an older server) removes every target.
 */
export function settlePoolDelete(result, targets) {
  const gone = new Set();
  const pending = new Map();
  const results = new Map((result?.items || []).map((item) => [poolKey(item), item]));
  for (const target of targets) {
    const key = poolKey(target);
    const outcome = mediaDeleteOutcome(results.get(key) || { status: 'deleted' }, target.kind);
    if (outcome.remove) gone.add(key);
    else if (outcome.pendingDelete) pending.set(key, outcome.pendingDelete);
    if (outcome.tone !== 'success') toast(outcome.notice);
  }
  return { gone, pending };
}
// The pool after a delete: removed items drop out, pending ones carry their marker.
export const applyPoolDelete = (pool, { gone, pending }) => pool
  .filter((item) => !gone.has(poolKey(item)))
  .map((item) => (pending.has(poolKey(item)) ? { ...item, pendingDelete: pending.get(poolKey(item)) } : item));
/** "Used on #3, #12" for an item other shots (or this one) use now, else null. */
export const usedLabel = (item, shotNumbers) => {
  const numbers = (item.inUseBy || []).map((id) => shotNumbers.get(id)).filter(Boolean);
  return item.inUseBy?.length ? `Used on ${numbers.length ? numbers.map((n) => `#${n}`).join(', ') : 'a shot'}` : null;
};

/**
 * Items of one kind matching a search over their prompt, or a shot number ("12" or "#12").
 * `matches` holds the keys the server's prompt search found (the prompt each file was made from).
 */
export function filterPool(items, { kind, query, shotNumbers, matches = null }) {
  const needle = query.trim().toLowerCase().replace(/^#/, '');
  return items.filter((item) => item.kind === kind && (!needle
    || String(item.prompt || '').toLowerCase().includes(needle)
    || matches?.has(poolKey(item))
    || (item.sceneId && String(shotNumbers.get(item.sceneId) ?? '') === needle)));
}
