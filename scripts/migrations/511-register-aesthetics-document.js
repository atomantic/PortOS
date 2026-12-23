/**
 * List an existing `data/digital-twin/AESTHETICS.md` in the twin's `meta.json`. The briefing reads
 * only listed documents, and a `meta.json` written before the taste questionnaire started
 * registering the file never picked it up, so the stated taste reached no creative prompt.
 *
 * The entry is what `ensureDocumentInMeta` writes, except that `createdAt` is the file's own age.
 * Peer sync keeps the text with the newer stamp and lets a delete reap an older document, so "now"
 * would push an old file over a peer's later answers or undo a delete made there. A blank file, a
 * listed file, a file the user deleted (`deletedDocuments` tombstone) and a missing or unreadable
 * `meta.json` are left alone.
 *
 * Idempotent: once the file is listed, nothing is written.
 */

import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const FILENAME = 'AESTHETICS.md';

export default {
  async up({ rootDir }) {
    const dir = join(rootDir, 'data', 'digital-twin');
    const metaPath = join(dir, 'meta.json');
    const meta = await readJsonOrNull(metaPath);
    if (!Array.isArray(meta?.documents)) return { registered: false };
    const named = (entry) => entry?.filename === FILENAME;
    const deleted = Array.isArray(meta.deletedDocuments) && meta.deletedDocuments.some(named);
    if (deleted || meta.documents.some(named)) return { registered: false };
    const path = join(dir, FILENAME);
    const content = await readFile(path, 'utf-8').catch((err) => {
      if (err.code === 'ENOENT') return '';
      throw err;
    });
    if (!content.trim()) return { registered: false };

    meta.documents.push({
      id: randomUUID(),
      filename: FILENAME,
      title: 'Aesthetic Preferences',
      category: 'creative',
      enabled: true,
      priority: 30,
      createdAt: (await stat(path)).mtime.toISOString(),
    });
    await writeJsonAtomic(metaPath, meta);
    console.log('🎨 Listed AESTHETICS.md in the digital twin so creative work reads it');
    return { registered: true };
  },
};
