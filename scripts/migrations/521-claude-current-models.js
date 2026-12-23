/**
 * Offer the current Claude models on the shipped Claude Code CLI/TUI providers.
 *
 * `setup-data.js` never updates existing provider records, so installs keep their prior `models` list until this
 * runs. It only appends missing ids: no default or tier pin changes and no id is removed (#25904). An empty list
 * is left alone, since it means "nothing to validate against" and adding ids would start restricting it.
 */

import { readProvidersDoc, writeJsonAtomic } from './_lib.js';

const TARGET_IDS = ['claude-code', 'claude-code-tui'];
const NEW_IDS = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'];

export default {
  async up({ rootDir }) {
    const doc = await readProvidersDoc({ rootDir });
    if (!doc.ok) {
      if (doc.reason === 'no-file') console.log('📄 data/providers.json not present — skipping (fresh install seeds catalog from data.reference)');
      else console.warn(`⚠️ data/providers.json: ${doc.reason}, skipping current Claude model add`);
      return { ok: false, reason: doc.reason, updated: 0 };
    }

    const { config, providers, path } = doc;
    const touched = [];
    for (const id of TARGET_IDS) {
      const provider = providers[id];
      if (!Array.isArray(provider?.models) || provider.models.length === 0) continue;
      const missing = NEW_IDS.filter((model) => !provider.models.includes(model));
      if (missing.length === 0) continue;
      provider.models.push(...missing);
      touched.push(id);
    }

    if (touched.length === 0) {
      console.log('✅ data/providers.json: current Claude models already listed — no change');
      return { ok: true, reason: 'already-current', updated: 0 };
    }
    await writeJsonAtomic(path, config);
    console.log(`📝 data/providers.json: added current Claude models to ${touched.join(', ')}`);
    return { ok: true, reason: 'updated', updated: touched.length };
  },
};
