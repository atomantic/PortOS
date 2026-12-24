/**
 * Strip the Persistent Mind's `manageSkills` permission, which went with the Agent Skills library (#25791).
 *
 * The capability schema is strict, so a client that echoed the stored grants back would have the save
 * refused. The grants live in `data/cos/config.json`, and in `data/cos/state.json` on an install that has
 * not saved its config since migration 339. `data/skills` is the user's data and is not touched: it stays
 * until they delete it under Data Manager → Retired feature data.
 *
 * Idempotent: a second run finds nothing to change and writes nothing.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const CONFIG_PATH = 'cos/config.json';
export const OWNED_OUTPUT_PATHS = [CONFIG_PATH];

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function strip(path, grantsOf) {
  const document = await readJsonOrNull(path);
  const grants = grantsOf(document);
  if (!isRecord(grants) || !Object.hasOwn(grants, 'manageSkills')) return false;
  delete grants.manageSkills;
  await writeJsonAtomic(path, document);
  return true;
}

export default {
  async up({ rootDir }) {
    const config = await strip(join(rootDir, 'data', CONFIG_PATH), doc => doc?.persistentMindCapabilities);
    const state = await strip(join(rootDir, 'data', 'cos', 'state.json'), doc => doc?.config?.persistentMindCapabilities);
    if (config || state) console.log('🧹 Removed the retired manageSkills permission from the Persistent Mind');
    return { config, state };
  },
};
