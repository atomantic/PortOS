/**
 * Strip the retired `gsd` feature id (#25786) from stored configuration.
 *
 * `instanceFeatureSettingsSchema`, `featurePrioritySettingsSchema` and the app `featureOverrides` schema are strict over the registered ids, so a document that still carries `gsd` would have every later save of that slice refused.
 *
 * Idempotent: with no `gsd` key present nothing is written. Writes only PortOS's own `data/settings.json` and `data/apps.json`; it never touches an app repository or its `.planning/` folder.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const RETIRED_ID = 'gsd';
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const drop = (holder) => {
  if (!isRecord(holder) || !Object.hasOwn(holder, RETIRED_ID)) return false;
  delete holder[RETIRED_ID];
  return true;
};

export default {
  async up({ rootDir }) {
    const settingsPath = join(rootDir, 'data', 'settings.json');
    const settings = await readJsonOrNull(settingsPath);
    const features = drop(settings?.instanceFeatures);
    const pins = drop(settings?.featurePriorities?.overrides);
    if (features || pins) await writeJsonAtomic(settingsPath, settings);

    const appsPath = join(rootDir, 'data', 'apps.json');
    const registry = await readJsonOrNull(appsPath);
    const apps = isRecord(registry?.apps) ? Object.values(registry.apps) : [];
    const overridden = apps.filter((app) => drop(app?.featureOverrides)).length;
    if (overridden) await writeJsonAtomic(appsPath, registry);

    if (features || pins || overridden) console.log('🧹 Removed the retired gsd feature from stored settings and app overrides');
    return { features, pins, apps: overridden };
  },
};
