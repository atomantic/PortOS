/**
 * Assign the memory classifier to LM Studio for installs that relied on the retired hidden default.
 *
 * Until now an unassigned memory classifier POSTed straight to LM Studio with the model from `data/memory-classifier-config.json` (default `gptoss-20b`). That path is deleted: with no assignment the classifier is skipped and the extractor's pattern fallback runs. To keep an install that used the old default classifying, assign `settings.memoryClassifier` to the install's enabled `lmstudio` provider with the legacy model.
 *
 * Gates on its inputs — no `settings.memoryClassifier.providerId`, a legacy config that did not disable classification (absent file or `enabled !== false`), and an enabled `lmstudio` provider record that targets the same LM Studio instance the retired path used (`endpoint` in the legacy config, else `LM_STUDIO_URL`, else localhost:1234) — agent output must not move to a different host. Anything else is left unassigned. The legacy config file is never modified, so `fallbackToPatterns` and the other keys stay readable. Writes only `settings.json`, which is an install's own store and ships no seed.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomic } from './_lib.js';

const LEGACY_DEFAULT_MODEL = 'gptoss-20b';

// Where the retired path actually sent output: config.endpoint, else LM_STUDIO_URL, else localhost.
const normalizeHost = (url) => {
  if (typeof url !== 'string' || !url.trim()) return null;
  const parsed = URL.parse(url.trim());
  if (!parsed) return null;
  const host = ['localhost', '::1', '[::1]'].includes(parsed.hostname) ? '127.0.0.1' : parsed.hostname;
  return `${parsed.protocol}//${host}:${parsed.port || (parsed.protocol === 'https:' ? '443' : '80')}`;
};

const readJsonOrAbsent = async (path) => {
  const raw = await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return raw === null ? null : JSON.parse(raw);
};

export default {
  async up({ rootDir }) {
    const dataDir = join(rootDir, 'data');
    const settingsPath = join(dataDir, 'settings.json');
    const settings = await readJsonOrAbsent(settingsPath);
    if (settings?.memoryClassifier?.providerId) return { assigned: false, reason: 'already-assigned' };

    const legacy = await readJsonOrAbsent(join(dataDir, 'memory-classifier-config.json'));
    if (legacy?.enabled === false) return { assigned: false, reason: 'legacy-disabled' };

    const providers = await readJsonOrAbsent(join(dataDir, 'providers.json'));
    const lmStudio = providers?.providers?.lmstudio;
    if (!lmStudio || lmStudio.enabled === false) return { assigned: false, reason: 'no-lmstudio-provider' };

    const legacyTarget = normalizeHost(legacy?.endpoint || process.env.LM_STUDIO_URL || 'http://localhost:1234');
    if (!legacyTarget || legacyTarget !== normalizeHost(lmStudio.endpoint)) {
      console.log('🧠 Memory classifier: left unassigned — the LM Studio provider targets a different instance than the retired default; assign one in Settings → AI assignments');
      return { assigned: false, reason: 'endpoint-mismatch' };
    }

    const model = typeof legacy?.model === 'string' && legacy.model.trim() ? legacy.model.trim() : LEGACY_DEFAULT_MODEL;
    await writeJsonAtomic(settingsPath, { ...(settings || {}), memoryClassifier: { ...(settings?.memoryClassifier || {}), providerId: 'lmstudio', model } });
    console.log(`🧠 Memory classifier: assigned to LM Studio (${model}) — the unassigned LM Studio default was retired; change it in Settings → AI assignments`);
    return { assigned: true };
  },
};
