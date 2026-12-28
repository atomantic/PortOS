import { readFile, unlink, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DIGITAL_TWIN_DIR, generateId, ensureSoulDir } from './digital-twin-helpers.js';
import { docContentCache } from './digital-twin-cache.js';
import { loadMeta, saveMeta, withMetaLock } from './digital-twin-meta.js';
import { atomicWrite } from '../../lib/fileUtils.js';
import { sha256Text } from '../../lib/fileCore.js';
import { documentFilenameSchema } from '../../lib/digitalTwinSchemas.js';
import { isPathInsideDir } from '../../lib/pathSafety.js';
import { ServerError } from '../../lib/errorHandler.js';
import { documentContentStamp } from '../../lib/digitalTwin/syncMerge.js';
import { enrichCategoryOf, withoutTextAnswers } from '../../lib/digitalTwin/enrichmentQuestions.js';
import { extractVersion } from './digital-twin-meta.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { recordTombstone, clearTombstone, tombstoneTimestamp, supersedingTimestamp } from '../../lib/tombstones.js';
import { purgeRunsAfterDelete } from '../privacy/runPurge.js';

// Legacy metadata may bypass schema parsing; reject individual bad records
// before any filename reaches the filesystem, without hiding valid neighbors.
const usableDocument = doc => doc && documentFilenameSchema.safeParse(doc.filename).success;
const documentRecords = meta => Array.isArray(meta.documents) ? meta.documents : [];

export async function getDocuments() {
  const meta = await loadMeta();
  const docs = documentRecords(meta).filter(usableDocument);
  const results = await Promise.all(
    docs.map(async (doc) => {
      const stats = await stat(join(DIGITAL_TWIN_DIR, doc.filename))
        .catch((err) => { if (err.code === 'ENOENT') return null; throw err; });
      if (!stats) return null;
      return {
        ...doc,
        lastModified: stats.mtime.toISOString(),
        size: stats.size
      };
    })
  );
  return results.filter(Boolean);
}

export async function getDocumentById(id) {
  const meta = await loadMeta();
  const docMeta = documentRecords(meta).find(d => usableDocument(d) && d.id === id);

  if (!docMeta) return null;

  const filePath = join(DIGITAL_TWIN_DIR, docMeta.filename);
  const [content, stats] = await Promise.all([
    readFile(filePath, 'utf-8').catch((err) => { if (err.code === 'ENOENT') return null; throw err; }),
    stat(filePath).catch((err) => { if (err.code === 'ENOENT') return null; throw err; }),
  ]);
  if (content === null || !stats) return null;
  const enrichCategory = enrichCategoryOf(docMeta.filename);

  return {
    ...docMeta,
    ...(enrichCategory && { enrichCategory }),
    content,
    lastModified: stats.mtime.toISOString(),
    size: stats.size
  };
}

// The document file and the meta row that names it are one workflow, so each
// mutation holds the backup lease from its first byte change through the meta
// write (#9982).
// `createOnly` refuses (409) any name that already has a file, listed in the metadata or not.
export const createDocument = (data, { operatorAuthored = false, createOnly = false } = {}) =>
  withBackupAssetPublication(() => withMetaLock(() => createDocumentLeased(data, operatorAuthored, createOnly)));
export const updateDocument = (id, updates, { operatorAuthored = false } = {}) =>
  withBackupAssetPublication(() => withMetaLock(() => updateDocumentLeased(id, updates, operatorAuthored)));
// One read-modify-write of a document by filename, so two overlapping edits both land. `edit(content)`
// returns the new content and gets '' when there is no file yet; `fields` name a document it creates.
export const editDocument = (filename, fields, edit) => withBackupAssetPublication(() => withMetaLock(async () => {
  const doc = documentRecords(await loadMeta()).find(d => d?.filename === filename);
  const current = await readFile(documentWritePath(filename), 'utf-8')
    .catch((err) => { if (err.code === 'ENOENT') return ''; throw err; });
  const content = edit(current);
  return doc ? updateDocumentLeased(doc.id, { content }, false) : createDocumentLeased({ ...fields, filename, content }, false);
}));
// Both kinds of prompt quote document text. Test history is kept in its own file and stays.
export const purgeDocumentRuns = () => purgeRunsAfterDelete(/^(digital-twin|taste-deep-question)$/, 'Digital Twin document');
export const deleteDocument = async (id) => {
  const deleted = await withBackupAssetPublication(() => withMetaLock(() => deleteDocumentLeased(id)));
  if (deleted) await purgeDocumentRuns();
  return deleted;
};

function documentWritePath(filename) {
  documentFilenameSchema.parse(filename);
  const filePath = resolve(DIGITAL_TWIN_DIR, filename);
  if (!isPathInsideDir(DIGITAL_TWIN_DIR, filePath)) {
    throw new ServerError('Invalid document destination', { status: 400, code: 'VALIDATION_ERROR' });
  }
  return filePath;
}

const statIfPresent = (filePath) => stat(filePath)
  .catch((err) => { if (err.code === 'ENOENT') return null; throw err; });

// What saving under `filename` would overwrite: null when there is no file.
// macOS and Windows open VALUES.md for values.md, so a row spelled differently
// is returned when both names reach the same file. A case-sensitive disk holds
// two files there, and the requested name is kept.
export async function findExistingDocument(filename) {
  const file = await statIfPresent(documentWritePath(filename));
  if (!file) return null;
  const docs = documentRecords(await loadMeta()).filter(usableDocument);
  let doc = docs.find(d => d.filename === filename);
  if (!doc) {
    const other = docs.find(d => d.filename.toLowerCase() === filename.toLowerCase());
    const otherFile = other && await statIfPresent(documentWritePath(other.filename));
    if (otherFile && otherFile.ino === file.ino && otherFile.dev === file.dev) doc = other;
  }
  return { filename: doc?.filename ?? filename, title: doc?.title };
}

async function createDocumentLeased(data, operatorAuthored, createOnly = false) {
  // Validate before even creating the document directory or initializing metadata.
  const filePath = documentWritePath(data.filename);
  await ensureSoulDir();

  // loadMeta shares its cached object; publish these changes only after saveMeta succeeds.
  const meta = structuredClone(await loadMeta());

  // A file with no meta entry is an orphan from a failed earlier create; adopt it.
  const fileExisted = Boolean(await statIfPresent(filePath));
  if (fileExisted && (createOnly || documentRecords(meta).some(d => d?.filename === data.filename))) {
    throw new ServerError(`Document ${data.filename} already exists`, { status: 409, code: 'CONFLICT' });
  }

  await atomicWrite(filePath, data.content, { mode: 0o600, dirMode: 0o700 });

  // Re-creating a filename that was previously deleted must clear its tombstone
  // and stamp a creation time that STRICTLY supersedes the deletion — otherwise
  // a peer that still holds the old tombstone would reap the new document on the
  // next sync (#3530).
  const deletedAt = tombstoneTimestamp(meta.deletedDocuments, data.filename, 'filename');

  // Add to meta
  const docMeta = {
    id: generateId(),
    filename: data.filename,
    title: data.title,
    category: data.category,
    version: extractVersion(data.content),
    ...(operatorAuthored ? { operatorContentSha: sha256Text(data.content) } : {}),
    enabled: data.enabled !== false,
    priority: data.priority || 50,
    weight: data.weight || 5,
    createdAt: supersedingTimestamp(deletedAt)
  };
  // A peer that has not seen the delete still holds the dated settings of the old document.
  if (deletedAt !== null) docMeta.settingsUpdatedAt = docMeta.createdAt;

  // A row already under this name has no file (checked above), so it is replaced, not doubled.
  meta.documents = documentRecords(meta).filter(d => d?.filename !== data.filename);
  meta.documents.push(docMeta);
  meta.documents.sort((a, b) => a.priority - b.priority);
  meta.deletedDocuments = clearTombstone(meta.deletedDocuments, data.filename, 'filename');
  // Remove only the file this attempt created; preserve a pre-existing orphan.
  await saveMeta(meta).catch(async (err) => {
    if (!fileExisted) await unlink(filePath).catch(() => {});
    throw err;
  });

  console.log(`🧬 Created soul document: ${docMeta.id}`);
  return { ...docMeta, content: data.content };
}

async function updateDocumentLeased(id, updates, operatorAuthored) {
  // loadMeta shares its cached object; publish these changes only after saveMeta succeeds.
  const meta = structuredClone(await loadMeta());
  const docIndex = documentRecords(meta).findIndex(d => usableDocument(d) && d.id === id);

  if (docIndex === -1) return null;

  const docMeta = meta.documents[docIndex];
  const filePath = documentWritePath(docMeta.filename);

  // Keep the previous body so a failed meta write can put it back. The new
  // bytes must not stay on disk under the old updatedAt: a peer tombstone newer
  // than that stamp would reap the edit (#3530, #14158).
  let previousContent = null;
  let wroteContent = false;
  // `updatedAt` moves on every change below. Sync decides on the text by its own time, or switching a document
  // off here would put this machine's old text over a later edit made on another one.
  if (updates.content) delete docMeta.contentUpdatedAt;
  else docMeta.contentUpdatedAt = documentContentStamp(docMeta) ?? new Date(0).toISOString();
  if (updates.content) {
    previousContent = await readFile(filePath, 'utf-8')
      .catch((err) => { if (err.code === 'ENOENT') return null; throw err; });
    await atomicWrite(filePath, updates.content, { mode: 0o600, dirMode: 0o700 });
    docContentCache.delete(filePath);
    wroteContent = true;
    docMeta.version = extractVersion(updates.content);
    if (operatorAuthored) docMeta.operatorContentSha = sha256Text(updates.content);
    else delete docMeta.operatorContentSha;
  }

  // Update metadata
  if (updates.title && updates.title !== docMeta.title
    || updates.category && updates.category !== docMeta.category
    || ['enabled', 'priority', 'weight'].some((key) => updates[key] !== undefined && updates[key] !== docMeta[key])) {
    docMeta.settingsUpdatedAt = supersedingTimestamp(docMeta.settingsUpdatedAt);
  }
  if (updates.title) docMeta.title = updates.title;
  if (updates.category) docMeta.category = updates.category;
  if (updates.enabled !== undefined) docMeta.enabled = updates.enabled;
  if (updates.priority !== undefined) {
    docMeta.priority = updates.priority;
    // Sort the same objects in place. Writing docMeta back at the pre-sort
    // index would duplicate it and drop whichever document moved there.
    meta.documents.sort((a, b) => a.priority - b.priority);
  }
  if (updates.weight !== undefined) docMeta.weight = updates.weight;

  // Stamp the edit so a delete performed on ANOTHER machine before this edit
  // reached it can't reap the document and destroy the edit with it: the sync
  // merge keeps whichever of create/edit/delete happened last (#3530).
  docMeta.updatedAt = new Date().toISOString();

  await saveMeta(meta).catch(async (err) => {
    if (wroteContent) {
      if (previousContent === null) await unlink(filePath).catch(() => {});
      else {
        await atomicWrite(filePath, previousContent, { mode: 0o600, dirMode: 0o700 }).catch(() => {
          console.error('❌ Digital twin document restore failed');
        });
      }
    }
    throw err;
  });

  console.log('🧬 Updated soul document');
  return await getDocumentById(id);
}

async function deleteDocumentLeased(id) {
  // loadMeta shares its cached object; publish these changes only after saveMeta succeeds.
  const meta = structuredClone(await loadMeta());
  const docIndex = documentRecords(meta).findIndex(d => usableDocument(d) && d.id === id);

  if (docIndex === -1) return false;

  const docMeta = meta.documents[docIndex];
  const filePath = join(DIGITAL_TWIN_DIR, docMeta.filename);

  // Tombstone before unlinking, same order as peer apply. A crash between them
  // leaves the delete durable; the leftover file is hidden because meta no
  // longer lists it, and reapTombstonedDocuments can remove it later (#14158).
  meta.documents.splice(docIndex, 1);
  meta.deletedDocuments = recordTombstone(meta.deletedDocuments, docMeta.filename, { keyField: 'filename' });
  const enrichCategory = enrichCategoryOf(docMeta.filename);
  if (enrichCategory && meta.enrichment) meta.enrichment = withoutTextAnswers(meta.enrichment, enrichCategory);
  await saveMeta(meta);

  await unlink(filePath).catch((err) => {
    if (err.code !== 'ENOENT') throw err;
  });
  docContentCache.delete(filePath);

  console.log('🧬 Deleted soul document');
  return true;
}
