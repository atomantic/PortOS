/**
 * MeatSpace profile (`meatspace/config.json`): shipped defaults, per-field write stamps and the federation merge.
 *
 * A shipped default with no `fieldUpdatedAt` stamp is a question nobody answered.
 */

import { canonicalStringify, isPlainObject, POLLUTING_KEYS } from './objects.js';
import { parseTsMs } from './lwwTimestamp.js';
import { fieldStampSchema, storedProfileFieldsSchema } from './meatspaceValidation.js';

export const DEFAULT_MEATSPACE_CONFIG = {
  birthDate: null,
  sex: null,
  sexSource: null,
  lifestyle: {
    smokingStatus: 'never',
    exerciseMinutesPerWeek: 150,
    sleepHoursPerNight: 7.5,
    dietQuality: 'good',
    stressLevel: 'moderate',
    bmi: null,
    chronicConditions: []
  },
  updatedAt: null
};

/** Stamp of a value that counts as an answer but has no known time: older than any real write. */
export const UNTIMED_STAMP = new Date(0).toISOString();

const LIFESTYLE_PREFIX = 'lifestyle.';
const MERGED_BY_FIELD = new Set(['birthDate', 'sex', 'sexSource', 'lifestyle', 'fieldUpdatedAt', 'updatedAt']);

// How much a copy of a field says. A higher rank wins whatever the times are.
const MISSING = 0;
const INVALID = 1;
const UNANSWERED = 2;
const ANSWERED = 3;

const isOwnKey = (object, key) => isPlainObject(object) && Object.hasOwn(object, key);

// The properties one field key covers, as an object holding only those present. `sexSource` travels with `sex`.
const readField = (config, key) => {
  const lifestyle = key.startsWith(LIFESTYLE_PREFIX);
  const source = lifestyle ? config?.lifestyle : config;
  const props = lifestyle ? [key.slice(LIFESTYLE_PREFIX.length)] : key === 'sex' ? ['sex', 'sexSource'] : [key];
  return Object.fromEntries(props
    .filter((prop) => isOwnKey(source, prop) && source[prop] !== undefined)
    .map((prop) => [prop, source[prop]]));
};

const fieldKeys = (config) => {
  const lifestyle = [
    ...[DEFAULT_MEATSPACE_CONFIG.lifestyle, config?.lifestyle]
      .flatMap((held) => (isPlainObject(held) ? Object.keys(held) : []))
      .map((prop) => `${LIFESTYLE_PREFIX}${prop}`),
    ...Object.keys(isPlainObject(config?.fieldUpdatedAt) ? config.fieldUpdatedAt : {})
      .filter((key) => key.startsWith(LIFESTYLE_PREFIX)),
  ].filter((key) => !POLLUTING_KEYS.has(key.slice(LIFESTYLE_PREFIX.length)));
  return [...new Set(['birthDate', 'sex', ...lifestyle])];
};

const isShippedDefault = (value) => Object.entries(value).every(([prop, held]) => {
  const shipped = Object.hasOwn(DEFAULT_MEATSPACE_CONFIG.lifestyle, prop) ? DEFAULT_MEATSPACE_CONFIG.lifestyle[prop] : null;
  return canonicalStringify(held) === canonicalStringify(shipped);
});

/** True when `config` holds nothing but the shipped default for the field. */
export const isDefaultProfileField = (config, key) => isShippedDefault(readField(config, key));

// One config's copy of a field, with its rank and time.
const fieldCopy = (config, key) => {
  const value = readField(config, key);
  const recorded = isOwnKey(config?.fieldUpdatedAt, key) && fieldStampSchema.safeParse(config.fieldUpdatedAt[key]).success
    ? config.fieldUpdatedAt[key]
    : null;
  const copy = (rank, stamp) => ({ value, rank, stamp, ms: stamp === null ? 0 : parseTsMs(stamp) });
  const present = Object.keys(value).length > 0;
  if (present && !storedProfileFieldsSchema.safeParse(value).success) return copy(INVALID, recorded);
  // A stamp with no value is a deliberate removal.
  if (recorded !== null) return copy(ANSWERED, recorded);
  if (!present) return copy(MISSING, null);
  if (isShippedDefault(value)) return copy(UNANSWERED, null);
  // Written before stamps existed: the document clock, except for a genome detection, which the person never gave.
  const timed = value.sexSource !== 'genome' && parseTsMs(config.updatedAt) !== null;
  return copy(ANSWERED, timed ? config.updatedAt : UNTIMED_STAMP);
};

// Total order over values, so every machine picks the same winner whichever copy is its own.
const compareText = (a, b) => {
  const left = canonicalStringify(a) ?? '';
  const right = canonicalStringify(b) ?? '';
  if (left === right) return 0;
  return left > right ? 1 : -1;
};

const preferFieldCopy = (a, b) => {
  const diff = (a.rank - b.rank) || (a.ms - b.ms) || compareText(a.value, b.value) || compareText(a.stamp, b.stamp);
  return diff < 0 ? b : a;
};

/**
 * Record that a local writer set `keys` (`birthDate`, `sex`, `lifestyle.<field>`) at `at`. Every other answered field
 * is first pinned to its own time, so the new document `updatedAt` cannot make an older answer look newer. Mutates.
 */
export function stampProfileFields(config, keys, at = new Date().toISOString()) {
  const pinned = fieldKeys(config)
    .map((key) => [key, fieldCopy(config, key).stamp])
    .filter(([, stamp]) => stamp !== null);
  config.fieldUpdatedAt = Object.fromEntries([...pinned, ...keys.map((key) => [key, at])]);
  config.updatedAt = new Date().toISOString();
}

/** The field keys a patch in the config's own shape sets. */
export const patchedProfileFields = (patch) => fieldKeys(patch).filter((key) => Object.keys(readField(patch, key)).length > 0);

/**
 * Stamp for a machine-derived change (genome detection or its removal): just after the value it replaces, so it never
 * outranks an answer a person gave later. Read it before changing the field.
 */
export const derivedProfileStamp = (config, key) => {
  const { stamp, ms } = fieldCopy(config, key);
  return stamp === null ? UNTIMED_STAMP : new Date(ms + 1).toISOString();
};

/**
 * Merge two whole `config.json` documents field by field. Pure, commutative and idempotent: both machines end with the
 * same document. Each field keeps the higher-ranked, then newer, copy (`fieldCopy`).
 */
export function mergeMeatspaceConfig(local, remote) {
  const sides = [local, remote].map((side) => (isPlainObject(side) ? side : {}));
  const merged = {};
  for (const side of sides) {
    for (const [key, value] of Object.entries(side)) {
      if (MERGED_BY_FIELD.has(key) || POLLUTING_KEYS.has(key)) continue;
      if (!Object.hasOwn(merged, key) || compareText(value, merged[key]) > 0) merged[key] = value;
    }
  }

  const lifestyle = {};
  const stamps = {};
  for (const key of new Set(sides.flatMap(fieldKeys))) {
    const winner = sides.map((side) => fieldCopy(side, key)).reduce(preferFieldCopy);
    if (winner.stamp !== null) stamps[key] = winner.stamp;
    Object.assign(key.startsWith(LIFESTYLE_PREFIX) ? lifestyle : merged, winner.value);
  }
  if (sides.some((side) => isPlainObject(side.lifestyle))) merged.lifestyle = lifestyle;
  if (Object.keys(stamps).length > 0) merged.fieldUpdatedAt = stamps;

  const clocks = sides.map((side) => side.updatedAt).filter((clock) => clock !== undefined);
  if (clocks.length > 0) {
    merged.updatedAt = clocks.reduce((a, b) => (
      (((parseTsMs(a) ?? -1) - (parseTsMs(b) ?? -1)) || compareText(a, b)) < 0 ? b : a
    ));
  }
  return merged;
}
