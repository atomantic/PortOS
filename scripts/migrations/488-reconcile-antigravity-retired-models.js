/**
 * Repair retired Antigravity tier pins (such as `gemini-3.1-pro-high`) that
 * remained in `data/providers.json` after `agy models` retired them, and
 * upgrade any remaining sentinel pins once Gemini 4 Neon is present in the
 * provider's catalog. Valid user-selected pins still offered by the catalog
 * are preserved.
 */

import { readProvidersDoc, writeJsonAtomic } from './_lib.js';

const TARGET_IDS = ['antigravity-cli', 'antigravity-tui'];
const SENTINEL = 'antigravity-configured-default';
const EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh)$/;
const TIER_DEFAULTS = {
  defaultModel: 'gemini-4-neon-medium',
  lightModel: 'gemini-3.8-flash-medium',
  mediumModel: 'gemini-4-neon-medium',
  heavyModel: 'gemini-4-neon-high',
  ultraModel: 'gemini-4-neon-xhigh',
};

function catalogListsModel(id, catalog, available) {
  if (available.has(id)) return true;
  const base = id.replace(EFFORT_SUFFIX_RE, '');
  return catalog.some((entry) => entry !== SENTINEL && entry.replace(EFFORT_SUFFIX_RE, '') === base);
}

function replacementFor(field, catalog, available) {
  const target = TIER_DEFAULTS[field];
  if (available.has(target)) return target;
  return catalog.find((entry) => entry !== SENTINEL) || (available.has(SENTINEL) ? SENTINEL : null);
}

export default {
  async up({ rootDir }) {
    const doc = await readProvidersDoc({ rootDir });
    if (!doc.ok) {
      if (doc.reason === 'no-file') console.log('📄 data/providers.json not present — skipping (fresh install seeds from data.reference)');
      else console.log(`⚠️ data/providers.json: ${doc.reason}, skipping Antigravity retired-model reconciliation`);
      return { ok: false, reason: doc.reason, updated: 0 };
    }

    const { config, providers, path } = doc;
    const touched = [];

    for (const id of TARGET_IDS) {
      if (!Object.hasOwn(providers, id)) continue;
      const provider = providers[id];
      if (!provider || !Array.isArray(provider.models)) continue;
      const catalog = provider.models.filter((m) => typeof m === 'string' && m.length > 0);
      if (catalog.length === 0) continue;
      const available = new Set(catalog);
      let changed = false;

      for (const [field, target] of Object.entries(TIER_DEFAULTS)) {
        const current = provider[field];
        const isSentinel = current === SENTINEL;
        const isUnset = current == null || current === '';
        const isRetired = typeof current === 'string' && current !== '' && !isSentinel
          && !catalogListsModel(current, catalog, available);

        if (isRetired) {
          const next = replacementFor(field, catalog, available);
          if (next && next !== current) {
            provider[field] = next;
            changed = true;
          }
          continue;
        }

        if ((isSentinel || (field === 'ultraModel' && isUnset)) && available.has(target)) {
          provider[field] = target;
          changed = true;
        }
      }

      if (changed) touched.push(id);
    }

    if (touched.length === 0) {
      console.log('✅ data/providers.json: Antigravity tier pins already current — no change');
      return { ok: true, reason: 'already-current', updated: 0 };
    }

    await writeJsonAtomic(path, config);
    console.log(`📝 data/providers.json: reconciled retired Antigravity tier pins on ${touched.join(', ')}`);
    return { ok: true, reason: 'updated', updated: touched.length };
  },
};
