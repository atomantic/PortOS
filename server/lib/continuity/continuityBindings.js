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

export function compileContinuity(ledger) {
  const byId = new Map(ledger.entities.map(entity => [entity.id, entity]));
  return ledger.bindings.filter(binding => !binding.muted).map(binding => {
    const entity = { ...byId.get(binding.entityId), ...binding.override };
    const timing = binding.fromSeconds == null ? '' : ` (from ${binding.fromSeconds}s)`;
    const negatives = entity.negatives.map(row => ({ ...row, text: `Must be absent: ${row.text}` }));
    return {
      id: entity.id, label: `Continuity: ${entity.name}`.slice(0, 120),
      text: [`${entity.name}${timing}: ${entity.description}`, entity.dimensions && `Dimensions: ${entity.dimensions}`, ...negatives.map(row => row.text)].filter(Boolean).join('\n'),
      referenceImages: entity.referenceImages,
      invariants: [{ id: entity.id, text: [entity.description, entity.dimensions].filter(Boolean).join(' · ') }, ...negatives],
      fromSeconds: binding.fromSeconds,
    };
  });
}
