/**
 * Add the Learn module to saved POST session composition (issue #25482).
 *
 * `sessionModules` is persisted whole, so an install that saved its POST config
 * before Learn existed would keep it out of Quick and Full sessions. Learn adds
 * nothing to a session until the user has added cards, so listing it changes no
 * existing session. A deliberate empty list ("no composed sessions") stays empty.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from '../../server/lib/fileUtils.js';

const REL_PATH = 'data/meatspace/post-config.json';

export default {
  async up({ rootDir }) {
    const configPath = join(rootDir, REL_PATH);
    const raw = await readFile(configPath, 'utf-8').catch((err) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (raw == null) return { updated: 0, reason: 'no-file' };

    let config;
    try {
      config = JSON.parse(raw);
    } catch (err) {
      console.log(`⚠️ ${REL_PATH}: invalid JSON, skipping (${err.message})`);
      return { updated: 0, reason: 'invalid-json' };
    }
    const modules = config?.sessionModules;
    if (!Array.isArray(modules) || !modules.length || modules.includes('learn')) {
      return { updated: 0, reason: 'nothing-to-add' };
    }

    await atomicWrite(configPath, { ...config, sessionModules: [...modules, 'learn'] }, { mode: 0o600, dirMode: 0o700 });
    console.log(`📝 ${REL_PATH}: added learn to sessionModules`);
    return { updated: 1 };
  },
};
