/**
 * Clear Agy image agent models that Agy no longer offers, so renders fall back to PortOS's cheap
 * shipped default (`AGY_IMAGEGEN_DEFAULT_MODEL`) instead of failing on Agy's model refusal.
 *
 * Touches `settings.imageGen.agy.model` and every `settings.renderDefaults[target].imageModel` whose
 * `imageMode` is `agy`. A model is retired when it is in a family the current Agy CLI dropped (the
 * old shipped default `gemini-3.8-flash-*`, which installs whose provider catalog predates the
 * change still list), or when the Antigravity provider's catalog in `data/providers.json` does not
 * list it. A model Agy still offers is kept, and without a catalog only the dropped families clear.
 *
 * Idempotent: once nothing names a retired model, nothing is written.
 */

import { join } from 'node:path';
import { readJsonOrNull, readProvidersDoc, writeJsonAtomic } from './_lib.js';

const SENTINEL = 'antigravity-configured-default';
const EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh)$/;
// Families the current Agy CLI no longer lists (`agy models`, agy 1.6.3).
const DROPPED_FAMILY_RE = /^gemini-3\.8-flash(?:-|$)/;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

async function readAntigravityCatalog(rootDir) {
  const doc = await readProvidersDoc({ rootDir });
  const models = doc.ok ? doc.providers['antigravity-cli']?.models : null;
  const catalog = Array.isArray(models) ? models.filter((m) => typeof m === 'string' && m && m !== SENTINEL) : [];
  return catalog.length ? catalog : null;
}

function isRetired(id, catalog) {
  if (typeof id !== 'string' || !id.trim()) return false;
  const model = id.trim();
  if (DROPPED_FAMILY_RE.test(model)) return true;
  if (!catalog) return false;
  const base = model.replace(EFFORT_SUFFIX_RE, '');
  return !catalog.some((entry) => entry === model || entry.replace(EFFORT_SUFFIX_RE, '') === base);
}

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'settings.json');
    const settings = await readJsonOrNull(path);
    if (!isPlainObject(settings)) return { settings: false, cleared: [] };
    const catalog = await readAntigravityCatalog(rootDir);
    const cleared = [];

    const agy = settings.imageGen?.agy;
    if (isPlainObject(agy) && isRetired(agy.model, catalog)) {
      cleared.push(`imageGen.agy.model (${agy.model})`);
      delete agy.model;
    }
    if (isPlainObject(settings.renderDefaults)) {
      for (const [target, pin] of Object.entries(settings.renderDefaults)) {
        if (!isPlainObject(pin) || pin.imageMode !== 'agy' || !isRetired(pin.imageModel, catalog)) continue;
        cleared.push(`renderDefaults.${target}.imageModel (${pin.imageModel})`);
        pin.imageModel = null;
      }
    }

    if (!cleared.length) return { settings: false, cleared };
    await writeJsonAtomic(path, settings);
    console.log(`🧹 Cleared Agy image models Agy no longer offers, now using the default: ${cleared.join(', ')}`);
    return { settings: true, cleared };
  },
};
