/** Resolve continuity ranges against the current ordered shot identities. */

// A direct binding (including a mute) shadows an inherited binding. Otherwise
// the most recent applicable start wins. An orphaned range is never extended.
export function resolveShotBindings(bindings, shotIds, shotId) {
  const order = new Map(shotIds.map((id, index) => [id, index]));
  const target = order.get(shotId);
  if (target === undefined) return [];
  const selected = new Map();
  for (const binding of bindings) {
    const start = order.get(binding.shotId);
    const end = binding.range.kind === 'through'
      ? order.get(binding.range.shotId)
      : binding.range.kind === 'onward' ? shotIds.length - 1 : start;
    if (start === undefined || end === undefined || target < start || target > end) continue;
    const previous = selected.get(binding.entityId);
    if (!previous || start > order.get(previous.shotId)) selected.set(binding.entityId, binding);
  }
  return [...selected.values()].map(binding => binding.shotId === shotId
    ? binding
    : { ...binding, muted: false, override: null, fromSeconds: null });
}
