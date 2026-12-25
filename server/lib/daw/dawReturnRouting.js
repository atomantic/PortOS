/** Share the DAW's post-fader send ordering and return solo rules across both renderers. */

export const sendEntries = (owner) => Object.entries(owner.sends ?? {}).filter(([, gain]) => gain > 0);

/** Return upstream buses first, or null when a send would make the graph invalid. */
export function orderDawReturns({ lanes, groups, returns = [] }) {
  const indices = new Map(returns.map((bus, index) => [bus.id, index]));
  if (indices.size !== returns.length) return null;
  for (const owner of [...lanes, ...groups, ...returns]) {
    if (Object.keys(owner.sends ?? {}).some((id) => !indices.has(id))) return null;
  }
  const edges = returns.map(sendEntries);
  const incoming = returns.map(() => 0);
  for (const outgoing of edges) {
    for (const [id] of outgoing) incoming[indices.get(id)] += 1;
  }
  const queue = incoming.flatMap((count, index) => count === 0 ? [index] : []);
  for (const index of queue) {
    for (const [id] of edges[index]) {
      const target = indices.get(id);
      incoming[target] -= 1;
      if (incoming[target] === 0) queue.push(target);
    }
  }
  return queue.length === returns.length ? queue.map((index) => returns[index]) : null;
}

/** Soloing a return auditions it and its downstream wet paths. Upstream strips still feed them. */
export function dawReturnMonitor(ordered) {
  const dry = !ordered.some((bus) => bus.solo);
  const wet = new Set();
  for (const bus of ordered) {
    if (!bus.muted && (dry || bus.solo || wet.has(bus.id))) {
      wet.add(bus.id);
      for (const [id] of sendEntries(bus)) wet.add(id);
    } else {
      wet.delete(bus.id);
    }
  }
  return { dry, wet };
}
