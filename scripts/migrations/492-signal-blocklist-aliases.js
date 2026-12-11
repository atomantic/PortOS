/** Extend existing Signal blocklists without opening the Desktop database at startup. */
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

export const OWNED_OUTPUT_PATHS = ['signal-blocklist.json'];

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'signal-blocklist.json');
    const stored = await readJsonOrNull(path);
    if (!stored || !Array.isArray(stored.conversationIds) || Object.hasOwn(stored, 'conversationAliases')) return { updated: 0 };
    // The Signal privacy service resolves old UUIDs during the next import or privacy write.
    await writeJsonAtomic(path, { ...stored, conversationAliases: {} }, { mode: 0o600 });
    return { updated: 1 };
  },
};
