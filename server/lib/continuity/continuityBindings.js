/** Resolve continuity ranges against the current ordered shot identities. */

import { normalizeSlugline } from '../scenePrompt.js';

const shotOrder = shotIds => new Map(shotIds.map((id, index) => [id, index]));

/** First and last plan index a binding covers, or null when its range no longer resolves. */
function bindingSpan({ shotId, range }, order, lastIndex) {
  const start = order.get(shotId);
  const end = range.kind === 'through' ? order.get(range.shotId) : range.kind === 'onward' ? lastIndex : start;
  return start === undefined || end === undefined || end < start ? null : { start, end };
}

// A direct binding (including a mute) shadows an inherited binding. Otherwise
// the most recent applicable start wins. An orphaned range is never extended.
export function resolveShotBindings(bindings, shotIds, shotId) {
  const order = shotOrder(shotIds);
  const target = order.get(shotId);
  if (target === undefined) return [];
  const selected = new Map();
  for (const binding of bindings) {
    const span = bindingSpan(binding, order, shotIds.length - 1);
    if (!span || target < span.start || target > span.end) continue;
    const previous = selected.get(binding.entityId);
    if (!previous || span.start > order.get(previous.shotId)) selected.set(binding.entityId, binding);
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
  const order = shotOrder(shotIds);
  return bindings.flatMap(({ entityId, shotId, range }) => {
    const start = order.get(shotId);
    if (start === undefined) return [{ entityId, shotId, reason: 'start-missing' }];
    if (range.kind !== 'through') return [];
    const end = order.get(range.shotId);
    if (end === undefined) return [{ entityId, shotId, endShotId: range.shotId, reason: 'end-missing' }];
    return end < start ? [{ entityId, shotId, endShotId: range.shotId, reason: 'end-before-start' }] : [];
  });
}

// Physical things that stay in a scene until something moves them. A spatial lock (heading, travel
// axis, light) changes with the camera setup, and a state ends when the next one replaces it, so
// neither is expected to last the scene.
const SCENE_LONG_TYPES = new Set(['prop', 'rig_or_wardrobe']);

const words = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// The binding in effect at each plan index (undefined where none is), by the rules of `resolveShotBindings`.
function effectiveBindings(bindings, order, count) {
  const effective = new Array(count).fill(undefined);
  bindings.flatMap(binding => {
    const span = bindingSpan(binding, order, count - 1);
    return span ? [{ ...span, binding }] : [];
  }).sort((a, b) => a.start - b.start).forEach(({ start, end, binding }) => effective.fill(binding, start, end + 1));
  return effective;
}

function entityCoverageGaps(entityId, effective, shotIds, scenes, changes) {
  const gaps = [];
  // Per scene: where the entity was last in effect, and the gap still collecting shots.
  const seen = new Map();
  let block = 0;
  for (const [index, shotId] of shotIds.entries()) {
    const scene = scenes[index];
    if (scene !== scenes[index - 1]) block += 1;
    if (!scene) continue;
    const binding = effective[index];
    const last = seen.get(scene);
    if (binding) {
      const muted = binding.muted && binding.shotId === shotId;
      if (!muted) seen.set(scene, { ...last, index, block, from: binding.shotId });
    } else if (last && changes.some(change => change >= last.index && change <= index)) {
      seen.delete(scene);
    } else if (last) {
      if (last.gapBlock !== block) {
        const gap = { entityId, shotId: last.block === block ? last.from : shotId, endShotId: shotId, missingShotIds: [] };
        gaps.push(gap);
        Object.assign(last, { gap, gapBlock: block });
      }
      last.gap.missingShotIds.push(shotId);
      last.gap.endShotId = shotId;
    }
  }
  return gaps;
}

/**
 * Advisory: props and wardrobe in effect in a scene and then unbound in a later shot of it, where
 * they can vanish from the picture. `shotScenes` holds each shot's scene heading in plan order, or
 * null when it has none; the same heading is the same scene even when it is repeated or the film
 * cuts away and back. Saving a range from `shotId` through `endShotId` covers `missingShotIds`
 * and never reaches a shot of another scene that was not already covered.
 *
 * Not reported: a muted shot, a suggestion (it is sent nowhere), and a departure the ledger
 * explains: from the start of a state transition that names the entity ("Parcel handed over"), at or
 * after the last shot with it, later shots are not expected to have it.
 */
export function continuityCoverageGaps({ entities, bindings, shotIds, shotScenes = [] }) {
  const order = shotOrder(shotIds);
  const scenes = shotIds.map((_id, index) => normalizeSlugline(shotScenes[index]));
  const accepted = entities.filter(entity => entity.status !== 'suggested');
  const boundTo = entity => bindings.filter(binding => binding.entityId === entity.id);
  const transitions = accepted.filter(entity => entity.type === 'state_transition').map(entity => ({
    named: new Set(words(`${entity.name} ${entity.description}`)),
    starts: boundTo(entity).filter(binding => !binding.muted && order.has(binding.shotId)).map(binding => order.get(binding.shotId)),
  }));
  return accepted.filter(entity => SCENE_LONG_TYPES.has(entity.type)).flatMap(entity => {
    // The last word is the thing itself: "Canvas bag" is the bag in "Bag set down".
    const noun = words(entity.name).at(-1);
    const changes = transitions.flatMap(({ named, starts }) => (named.has(noun) ? starts : []));
    return entityCoverageGaps(entity.id, effectiveBindings(boundTo(entity), order, shotIds.length), shotIds, scenes, changes);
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
