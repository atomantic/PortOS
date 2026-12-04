/**
 * Assign the memory classifier to LM Studio for installs that relied on the retired hidden default.
 *
 * Until now an unassigned memory classifier POSTed straight to LM Studio with the model from `data/memory-classifier-config.json` (default `gptoss-20b`). That path is deleted: with no assignment the classifier is skipped and the extractor's pattern fallback runs. To keep an install that used the old default classifying, assign `settings.memoryClassifier` to the install's enabled `lmstudio` provider with the legacy model.
 *
 * Gates on its inputs — no `settings.memoryClassifier.providerId`, a legacy config that did not disable classification (absent file or `enabled !== false`), and an enabled `lmstudio` provider record that sends to the same chat-completions URL the retired path used (`endpoint` in the legacy config, else `LM_STUDIO_URL`, else localhost:1234) — agent output must not move to a different host. Anything else is left unassigned. The legacy config file is never modified, so `fallbackToPatterns` and the other keys stay readable. Writes only `settings.json`, which is an install's own store and ships no seed.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomic } from './_lib.js';

const LEGACY_DEFAULT_MODEL = 'gptoss-20b';

// Compare the effective chat-completions URLs, routing path and query included: a
// reverse proxy may send different paths (or loopback families) to different backends.
const chatUrl = (url) => {
  if (typeof url !== 'string' || !url.trim()) return null;
  const parsed = URL.parse(url.trim());
  if (!parsed) return null;
  const path = parsed.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  return `${parsed.protocol}//${parsed.host}${path}/chat/completions${parsed.search}`;
};

// Where the retired path sent output: config.endpoint (a full chat URL), else LM_STUDIO_URL
// (base, optionally ending /v1), else localhost:1234.
const legacyChatUrl = (legacy) => {
  if (legacy?.endpoint) return chatUrl(legacy.endpoint);
  const base = (process.env.LM_STUDIO_URL || 'http://localhost:1234').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  return chatUrl(`${base}/v1`);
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

    const legacyTarget = legacyChatUrl(legacy);
    if (!legacyTarget || legacyTarget !== chatUrl(lmStudio.endpoint)) {
      console.log('🧠 Memory classifier: left unassigned — the LM Studio provider targets a different instance than the retired default; assign one in Settings → AI assignments');
      return { assigned: false, reason: 'endpoint-mismatch' };
    }

    const model = typeof legacy?.model === 'string' && legacy.model.trim() ? legacy.model.trim() : LEGACY_DEFAULT_MODEL;
    await writeJsonAtomic(settingsPath, { ...(settings || {}), memoryClassifier: { ...(settings?.memoryClassifier || {}), providerId: 'lmstudio', model } });
    console.log(`🧠 Memory classifier: assigned to LM Studio (${model}) — the unassigned LM Studio default was retired; change it in Settings → AI assignments`);
    return { assigned: true };
  },
};
