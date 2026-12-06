/**
 * Drop the retired Beeper integration's settings keys.
 *
 * The Beeper data itself (`data/beeper/` attachments and the `beeper_*` / `tribe_identities` tables) is deliberately left in place:
 * an upgrade never deletes a user's data. The user removes it from Data Manager → Retired feature data (`lib/retiredFeatures.js`).
 *
 * `data/settings.json` kept Beeper under four keys. The settings store validates each slice against a strict schema, so a
 * stale key would make the slice invalid:
 *
 * - `beeper` (sync settings) and `beeperSavedScopes` (saved conversation filters) no longer have a slice.
 * - `instanceFeatures.beeper` and `featurePriorities.overrides.beeper` name an id the feature and area registries no longer list.
 *
 * Idempotent: with no Beeper key present nothing is written. Touches only the install's own data.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const RETIRED_ID = 'beeper';
const RETIRED_SLICES = ['beeper', 'beeperSavedScopes'];

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const dropKey = (container, key) => {
  if (!isPlainObject(container) || !Object.hasOwn(container, key)) return false;
  delete container[key];
  return true;
};

async function dropSettings(rootDir) {
  const path = join(rootDir, 'data', 'settings.json');
  const settings = await readJsonOrNull(path);
  if (!isPlainObject(settings)) return false;
  const removed = [
    ...RETIRED_SLICES.map((key) => dropKey(settings, key)),
    dropKey(settings.instanceFeatures, RETIRED_ID),
    dropKey(settings.featurePriorities?.overrides, RETIRED_ID),
  ].some(Boolean);
  if (removed) await writeJsonAtomic(path, settings);
  return removed;
}

export default {
  async up({ rootDir }) {
    const settings = await dropSettings(rootDir);
    if (settings) console.log('🧹 Retired Beeper settings keys');
    return { settings };
  },
};
