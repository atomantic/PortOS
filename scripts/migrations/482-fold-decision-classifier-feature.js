/**
 * Fold the `jev` and `laya-mlx` instance features, and their feature-area priority pins, into `decision-classifiers`.
 *
 * The two features became one (#21693). `instanceFeatureSettingsSchema` and `featurePrioritySettingsSchema` are strict over the registered ids, so a settings file that still carries an old key would have every later save of that slice refused.
 *
 * - `instanceFeatures.jev.enabled` (a boolean) is copied to `instanceFeatures['decision-classifiers'].enabled` unless a boolean is already stored there. A stored `laya-mlx` value is dropped, not copied: it gated manual scoring only, and carrying it over
 *   would start automated scoring the operator never turned on.
 * - A feature-priority pin on either old area moves to the merged area unless one is already stored there. When both old areas were pinned, the higher priority wins: the operator ranked at least one of them that high.
 *
 * Idempotent: with no old key present nothing is written. Writes only `data/settings.json`, an install's own store.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomic } from './_lib.js';

const RETIRED_IDS = ['jev', 'laya-mlx'];
const MERGED_ID = 'decision-classifiers';
// Highest priority first, frozen here as shipped when the areas merged.
const TIERS = ['P0', 'P1', 'P2', 'P3'];

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const carriesRetiredId = (value) => isPlainObject(value) && RETIRED_IDS.some((id) => Object.hasOwn(value, id));
const withoutRetiredIds = (value) => Object.fromEntries(Object.entries(value).filter(([id]) => !RETIRED_IDS.includes(id)));

function foldFeatures(features) {
  const next = withoutRetiredIds(features);
  const enabled = features.jev?.enabled;
  if (typeof enabled === 'boolean' && typeof next[MERGED_ID]?.enabled !== 'boolean') {
    next[MERGED_ID] = { ...(isPlainObject(next[MERGED_ID]) ? next[MERGED_ID] : {}), enabled };
  }
  return next;
}

function foldPins(overrides) {
  const next = withoutRetiredIds(overrides);
  const pinned = RETIRED_IDS.map((id) => overrides[id]).filter((tier) => TIERS.includes(tier))
    .sort((a, b) => TIERS.indexOf(a) - TIERS.indexOf(b))[0];
  if (pinned && !TIERS.includes(next[MERGED_ID])) next[MERGED_ID] = pinned;
  return next;
}

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'settings.json');
    const raw = await readFile(path, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (raw === null) return { features: false, pins: false };

    const settings = JSON.parse(raw);
    const features = carriesRetiredId(settings?.instanceFeatures);
    const pins = carriesRetiredId(settings?.featurePriorities?.overrides);
    if (!features && !pins) return { features, pins };

    await writeJsonAtomic(path, {
      ...settings,
      ...(features ? { instanceFeatures: foldFeatures(settings.instanceFeatures) } : {}),
      ...(pins ? { featurePriorities: { ...settings.featurePriorities, overrides: foldPins(settings.featurePriorities.overrides) } } : {}),
    });
    console.log(`🧮 Decision classifiers: folded the jev and laya-mlx ${[features && 'features', pins && 'priority pins'].filter(Boolean).join(' and ')} into ${MERGED_ID}`);
    return { features, pins };
  },
};
