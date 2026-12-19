// Computes conditional inverses of committed Pipeline repair writes.

import { isDeepStrictEqual } from 'node:util';
import { characterIdentityKey } from '../../lib/characterEvolution.js';
import { CHARACTER_ARC_LIMITS } from '../../lib/seriesCharacterArc.js';
import { ARC_LIMITS } from '../../lib/story/storyArcLimits.js';

const identity = (entry) => entry.id;

export const SERIES_REPAIR_LISTS = {
  seasons: { key: identity, limit: ARC_LIMITS.SEASONS_PER_SERIES_MAX },
  characterArcs: {
    key: (arc) => characterIdentityKey(arc.characterId, arc.characterName),
    limit: CHARACTER_ARC_LIMITS.ARCS_PER_SERIES_MAX,
  },
};

function rewindList(current = [], before = [], written = [], { key, limit = Infinity, canRemove }, skipped, field) {
  const prior = new Map(before.map((entry) => [key(entry), entry]));
  const after = new Map(written.map((entry) => [key(entry), entry]));
  const live = new Map(current.map((entry) => [key(entry), entry]));
  const reinsert = [];
  for (const id of new Set([...after.keys(), ...prior.keys()])) {
    const old = prior.get(id);
    const changed = after.get(id);
    const now = live.get(id);
    if (isDeepStrictEqual(old, changed) || isDeepStrictEqual(now, old)) continue;
    if (!isDeepStrictEqual(now, changed) || (!old && canRemove && !canRemove(id))) {
      skipped.add(`${field}.${id}`);
    } else if (!old) {
      live.delete(id);
    } else if (!now) {
      reinsert.push(id);
    } else {
      live.set(id, old);
    }
  }
  const next = [...live.values()];
  for (const id of reinsert) {
    if (next.length >= limit) {
      skipped.add(`${field}.${id}`);
      continue;
    }
    next.splice(before.indexOf(prior.get(id)), 0, prior.get(id));
  }
  // A repair can reorder its own entries (e.g. canon-linking an arc). When
  // the written sequence still stands, restore its old ordering too.
  return isDeepStrictEqual(current, written) && next.length === before.length
    && next.every((entry) => isDeepStrictEqual(entry, prior.get(key(entry))))
    ? before
    : next;
}

function rewindFields(current, before, written, { fields, lists, compare, skipped, prefix }) {
  const next = { ...current };
  for (const field of fields) {
    const old = before?.[field];
    const changed = written?.[field];
    if (isDeepStrictEqual(compare(field, old), compare(field, changed))) continue;
    const name = `${prefix}${field}`;
    if (lists[field]) {
      next[field] = rewindList(current[field], old, changed, lists[field], skipped, name);
    } else if (isDeepStrictEqual(compare(field, current[field]), compare(field, changed))) {
      next[field] = old;
    } else if (!isDeepStrictEqual(compare(field, current[field]), compare(field, old))) {
      skipped.add(name);
    }
  }
  return next;
}

/**
 * Reverse writes newest first. The before image comes from inside the owner
 * mutator and the written image comes from its persisted return value.
 */
export function rewindRepairFields(current, writes, {
  fields, lists = {}, compare = unchangedField, skipped, prefix = '',
}) {
  const options = { fields, lists, compare, skipped, prefix };
  const next = writes.reduceRight((state, { before, written }) => (
    rewindFields(state, before, written, options)
  ), current);
  return Object.fromEntries(fields
    .filter((field) => !isDeepStrictEqual(compare(field, current[field]), compare(field, next[field])))
    .map((field) => [field, next[field]]));
}

function unchangedField(_field, value) {
  return value;
}
