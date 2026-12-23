/**
 * Drop the retired per-app `verifyRepoStateOnCompletion` setting.
 *
 * It switched the repository audit after each agent run, which was removed: branch reconcile
 * already takes a branch that a run leaves behind.
 *
 * Idempotent: with no app carrying the key nothing is written.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'apps.json');
    const registry = await readJsonOrNull(path);
    const carrying = Object.values(registry?.apps || {}).filter((app) => app && Object.hasOwn(app, 'verifyRepoStateOnCompletion'));
    if (!carrying.length) return { apps: 0 };
    for (const app of carrying) delete app.verifyRepoStateOnCompletion;
    await writeJsonAtomic(path, registry);
    console.log(`🧹 Removed the retired repository audit setting from ${carrying.length} app(s)`);
    return { apps: carrying.length };
  },
};
