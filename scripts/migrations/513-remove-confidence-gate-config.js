/**
 * Strip the removed CoS confidence gate (#25788) from `data/cos/config.json`,
 * which stores the whole merged config and so would carry the block forever.
 *
 * An install that had turned the gate on runs those task types unattended
 * again; "Require approval" on a task type's schedule is the replacement.
 *
 * Idempotent: a second run finds nothing to remove and writes nothing.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const CONFIG_PATH = 'cos/config.json';
export const OWNED_OUTPUT_PATHS = [CONFIG_PATH];

export default {
  async up({ rootDir }) {
    const configPath = join(rootDir, 'data', CONFIG_PATH);
    const config = await readJsonOrNull(configPath);
    if (!config || !Object.hasOwn(config, 'confidenceAutoApproval')) return { updated: false };

    const { confidenceAutoApproval, ...next } = config;
    await writeJsonAtomic(configPath, next);
    console.log(confidenceAutoApproval?.enabled === true
      ? '🔓 migration 513: removed the CoS confidence gate, which was on — mark a task type "Require approval" to keep holding it'
      : '🧹 migration 513: removed the unused CoS confidence gate settings');
    return { updated: true };
  },
};
