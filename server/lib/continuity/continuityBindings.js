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

/**
 * Bindings whose range no longer resolves after a reorder or deletion: a start shot that left
 * the plan, a `through` end that left it, or an end now ordered before its start. Such a
 * binding applies nowhere (see `resolveShotBindings`); the author decides how to repair it.
 */
export function continuityRangeIssues(bindings, shotIds) {
  const order = new Map(shotIds.map((id, index) => [id, index]));
  return bindings.flatMap(({ entityId, shotId, range }) => {
    const start = order.get(shotId);
    if (start === undefined) return [{ entityId, shotId, reason: 'start-missing' }];
    if (range.kind !== 'through') return [];
    const end = order.get(range.shotId);
    if (end === undefined) return [{ entityId, shotId, endShotId: range.shotId, reason: 'end-missing' }];
    return end < start ? [{ entityId, shotId, endShotId: range.shotId, reason: 'end-before-start' }] : [];
  });
}

/** The shots where an entity is in effect and not muted, in plan order: what an edit to it changes. */
export function continuityAffectedShots(bindings, shotIds, entityId) {
  return shotIds.filter(shotId => resolveShotBindings(bindings, shotIds, shotId)
    .some(binding => binding.entityId === entityId && !binding.muted));
}

const OPPOSITE = { left: 'right', right: 'left' };

// The body's own side never flips with the camera; only its screen position does.
export function continuitySideText(side) {
  if (!side) return '';
  return side.frame === 'anatomical'
    ? `Side: the subject's own ${side.value} (anatomical side, not screen direction). It stays on the subject's ${side.value} in every view: `
      + `screen ${OPPOSITE[side.value]} when the subject faces the camera, screen ${side.value} when seen from behind.`
    : `Side: screen ${side.value} (frame direction, whichever way the subject faces).`;
}

export function compileContinuity(ledger) {
  const byId = new Map(ledger.entities.map(entity => [entity.id, entity]));
  // A suggestion stays out of model input and audits until the author accepts it.
  return ledger.bindings.filter(binding => !binding.muted && byId.get(binding.entityId)?.status !== 'suggested').map(binding => {
    const entity = { ...byId.get(binding.entityId), ...binding.override };
    const timing = binding.fromSeconds == null ? '' : ` (from ${binding.fromSeconds}s)`;
    const negatives = entity.negatives.map(row => ({ ...row, text: `Must be absent: ${row.text}` }));
    const side = continuitySideText(entity.side);
    return {
      id: entity.id, label: `Continuity: ${entity.name}`.slice(0, 120),
      text: [`${entity.name}${timing}: ${entity.description}`, entity.dimensions && `Dimensions: ${entity.dimensions}`, side, ...negatives.map(row => row.text)].filter(Boolean).join('\n'),
      referenceImages: entity.referenceImages,
      invariants: [{ id: entity.id, text: [entity.description, entity.dimensions, side].filter(Boolean).join(' · ') }, ...negatives],
      fromSeconds: binding.fromSeconds,
    };
  });
}
