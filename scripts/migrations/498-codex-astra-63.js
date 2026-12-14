/** Make Astra 6.3 selectable without changing saved model choices. */
import { readProvidersDoc, writeJsonAtomic } from './_lib.js';

const model = 'gpt-6.3-astra';

export default {
  async up({ rootDir }) {
    const doc = await readProvidersDoc({ rootDir });
    if (!doc.ok) return { ok: false, reason: doc.reason, updated: 0 };
    let updated = 0;
    for (const id of ['codex', 'codex-tui']) {
      const models = doc.providers[id]?.models;
      if (!Array.isArray(models) || models.includes(model)) continue;
      models.push(model);
      updated++;
    }
    if (updated) await writeJsonAtomic(doc.path, doc.config);
    return { ok: true, reason: updated ? 'updated' : 'already-current', updated };
  },
};
