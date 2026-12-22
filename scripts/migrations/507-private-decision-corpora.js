/**
 * Decision example corpora hold private text word for word (#25316).
 *
 * The `github-notification-sort` rows written so far name no account, so no account removal can erase them: the
 * corpus is dropped and traffic refills it. The other corpora are tightened to owner-only here, because one that
 * gets no more traffic is never rewritten.
 */
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { repairPrivateStores } from './469-private-personal-stores.js';

const CORPUS_FILES = /^(train\.jsonl|gold\.jsonl|manifest\.json)$/;

export default {
  async up({ rootDir, platform, uid }) {
    const corporaDir = join(rootDir, 'data', 'jev', 'decision-corpora');
    await rm(join(corporaDir, 'github-notification-sort'), { recursive: true, force: true });
    const entries = await readdir(corporaDir, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const dirs = Object.fromEntries(entries.filter((entry) => entry.isDirectory())
      .map((entry) => [entry.name, { files: CORPUS_FILES }]));
    if (!Object.keys(dirs).length) return;
    // `(?!)` matches no file: only the corpus directories' own files are touched.
    const none = /(?!)/;
    await repairPrivateStores({ rootDir, platform, uid }, {
      files: none, dirs: { jev: { files: none, dirs: { 'decision-corpora': { files: none, dirs } } } },
    });
  },
};
