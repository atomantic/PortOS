import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const stageTiers = {
  'memory-evaluate': 'light',
  'brain-classifier': 'light',
  'brain-daily-digest': 'default',
  'brain-weekly-review': 'default',
};

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'prompts', 'stage-config.json');
    const config = await readJsonOrNull(path);
    let updated = 0;
    for (const [id, tier] of Object.entries(stageTiers)) {
      const stage = config?.stages?.[id];
      // Both fields must match the shipped assignment. Preserve other stage settings.
      if (stage?.provider !== 'lmstudio' || stage.model !== 'lmstudio:gptoss-20b') continue;
      delete stage.provider;
      stage.model = tier;
      updated += 1;
    }
    if (updated) await writeJsonAtomic(path, config);
    return { updated };
  },
};
