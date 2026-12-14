/** Backfill the local-runtime markers the shipped `lmstudio` and `mtplx` API providers were missing (#23111). */

import { readProvidersDoc, writeJsonAtomic } from './_lib.js';

const MARKERS_BY_ID = { lmstudio: 'lmstudioBacked', mtplx: 'mtplxBacked' };

export default {
  async up({ rootDir }) {
    const doc = await readProvidersDoc({ rootDir });
    if (!doc.ok) {
      if (doc.reason !== 'no-file') throw new Error('Cannot backfill local-runtime markers in an unreadable providers.json');
      return { updated: 0 };
    }

    let updated = 0;
    for (const [id, marker] of Object.entries(MARKERS_BY_ID)) {
      const record = doc.providers[id];
      if (record?.type !== 'api' || record[marker] === true) continue;
      record[marker] = true;
      updated += 1;
    }
    if (updated > 0) {
      await writeJsonAtomic(doc.path, doc.config);
      console.log(`📝 providers.json: added local-runtime markers to ${updated} provider record(s)`);
    }
    return { updated };
  },
};
