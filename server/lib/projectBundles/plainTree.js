/** Bounded walk over a bundle's parsed JSON that refuses prototype-polluting key names. */
import { POLLUTING_KEYS } from '../objects.js';

const MAX_DEPTH = 64;

/** `visited` carries a count across several values. Returns the new count; `tooLarge` and `unsafeKey` build the errors. */
export function walkPlainTree(value, { maxNodes, visited = 0, tooLarge, unsafeKey }) {
  const pending = [{ value, depth: 0 }];
  let count = visited;
  while (pending.length) {
    const node = pending.pop();
    if (++count > maxNodes || node.depth > MAX_DEPTH) throw tooLarge();
    if (!node.value || typeof node.value !== 'object') continue;
    for (const key of Object.keys(node.value)) {
      if (POLLUTING_KEYS.has(key)) throw unsafeKey();
      pending.push({ value: node.value[key], depth: node.depth + 1 });
      // Counted while queueing, so one very wide node cannot grow the queue past the limit.
      if (count + pending.length > maxNodes) throw tooLarge();
    }
  }
  return count;
}
