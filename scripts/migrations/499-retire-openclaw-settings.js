/**
 * Drop the retired OpenClaw integration's settings keys.
 *
 * The OpenClaw data itself (`data/openclaw/config.json`, holding the runtime address and auth token) is deliberately left in place:
 * an upgrade never deletes a user's data. The user removes it from Data Manager → Retired feature data (`lib/retiredFeatures.js`).
 *
 * `instanceFeatures.openclaw` and `featurePriorities.overrides.openclaw` name an id the feature and area registries no longer list,
 * and both slices are strict, so a stale key would have every later save of that slice refused.
 *
 * Idempotent: with no OpenClaw key present nothing is written. Touches only the install's own data.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const RETIRED_ID = 'openclaw';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const dropKey = (container, key) => {
  if (!isPlainObject(container) || !Object.hasOwn(container, key)) return false;
  delete container[key];
  return true;
};

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'settings.json');
    const settings = await readJsonOrNull(path);
    if (!isPlainObject(settings)) return { settings: false };
    const removed = [
      dropKey(settings.instanceFeatures, RETIRED_ID),
      dropKey(settings.featurePriorities?.overrides, RETIRED_ID),
    ].some(Boolean);
    if (!removed) return { settings: false };
    await writeJsonAtomic(path, settings);
    console.log('🧹 Retired OpenClaw settings keys');
    return { settings: true };
  },
};
