/**
 * Preserve the PNG-only coverage of saved image library reports from peers
 * that predate the explicit extensions declaration.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

export const OWNED_OUTPUT_PATHS = ['media-holders.json'];

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'media-holders.json');
    const store = await readJsonOrNull(path);
    let updated = 0;
    for (const peer of Object.values(store?.reports ?? {})) {
      const report = peer?.image?.imageLibrary;
      if (!report || !Array.isArray(report.checked) || Object.hasOwn(report, 'extensions')) continue;
      report.extensions = ['.png'];
      updated += 1;
    }
    if (updated > 0) await writeJsonAtomic(path, store);
    return { updated };
  },
};
