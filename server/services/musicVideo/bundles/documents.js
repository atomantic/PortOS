/** Snapshot, validate and remap immutable Music Video document versions without running them. */
import { isUtf8 } from 'node:buffer';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from '../../../lib/schema/index.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { treeEntryPath, walkTree } from '../../../lib/walkTree.js';
import { MUSIC_VIDEO_DOCUMENT_DIRECTORY, musicVideoCompositionSchema } from '../../../lib/musicVideo/musicVideoValidation.js';
import { isPortableFilmWorkspacePath, snapshotFilmWorkspace } from '../../film/bundleWorkspaceSnapshot.js';
import { assertInsideWithoutSymlinks } from '../../film/workspace.js';

const MAX_VERSIONS = 256, MAX_ENTRIES = 1024, MAX_BYTES = 128 * 1024 * 1024;
const fail = message => new ServerError(message, { status: 400, code: 'MUSIC_VIDEO_BUNDLE_INVALID' });
const documentFile = z.strictObject({ path: z.string(), size: z.number().int().min(0).max(MAX_BYTES), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
export const documentBundleSchema = z.strictObject({ directory: z.string().regex(MUSIC_VIDEO_DOCUMENT_DIRECTORY),
  directories: z.array(z.string()).max(MAX_ENTRIES), files: z.array(documentFile).max(MAX_ENTRIES) });

/** Include each version the active pointer, draft or revision history can open. */
export function documentDirectories(project) {
  const directories = new Set(), generated = new Set();
  for (const key of ['document', 'documentDraft']) {
    const pointer = project?.composition?.[key];
    if (!pointer) continue;
    const parsed = musicVideoCompositionSchema.shape[key].safeParse(pointer);
    if (!parsed.success) throw fail('Invalid Music Video document pointer or revision history');
    directories.add(pointer.directory);
    if (pointer.source?.kind === 'generated') generated.add(pointer.directory);
    for (const note of pointer.revisionNotes || []) {
      directories.add(note.directory); generated.add(note.directory);
      if (note.parentDirectory) directories.add(note.parentDirectory);
    }
  }
  if (directories.size > MAX_VERSIONS) throw fail('Too many Music Video document revisions');
  return { directories, generated };
}

/** Exclude aliases to pruned versions from the exported copy, not the stored project. */
export function pruneDocumentAliases(project) {
  const aliases = project.bundleImport?.documentAliases;
  if (aliases === undefined) return project;
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases) || Object.keys(aliases).length > 4096
    || Object.entries(aliases).some(([source, destination]) => !MUSIC_VIDEO_DOCUMENT_DIRECTORY.test(source) || typeof destination !== 'string' || !MUSIC_VIDEO_DOCUMENT_DIRECTORY.test(destination))) throw fail('Invalid Music Video document provenance');
  const { directories } = documentDirectories(project);
  return { ...project, bundleImport: { ...project.bundleImport, documentAliases: Object.fromEntries(Object.entries(aliases).filter(([, destination]) => directories.has(destination))) } };
}

/** Reject unsafe names, missing parents, duplicate identities and incomplete version trees. */
export function validateDocuments(project, documents) {
  const { directories: expected, generated } = documentDirectories(project);
  if (!Array.isArray(documents) || documents.length !== expected.size) throw fail('A Music Video document version is missing');
  const seen = new Set();
  for (const raw of documents) {
    const parsed = documentBundleSchema.safeParse(raw);
    if (!parsed.success) throw fail('Invalid Music Video document workspace');
    const doc = parsed.data;
    if (!expected.has(doc.directory) || seen.has(doc.directory) || doc.files.length + doc.directories.length > MAX_ENTRIES) throw fail('Unexpected or duplicate Music Video document version');
    seen.add(doc.directory);
    const names = new Map(); let bytes = 0;
    for (const [kind, values] of [['directory', doc.directories], ['file', doc.files.map(file => file.path)]]) for (const path of values) {
      if (!isPortableFilmWorkspacePath(path)) throw fail('Unsafe Music Video document path');
      const folded = path.normalize('NFC').toLowerCase();
      if (names.has(folded)) throw fail('Duplicate Music Video document path');
      names.set(folded, { kind, path });
    }
    for (const { path } of names.values()) {
      const parts = path.split('/');
      for (let index = 1; index < parts.length; index++) {
        const parent = parts.slice(0, index).join('/'), found = names.get(parent.normalize('NFC').toLowerCase());
        if (!found || found.kind !== 'directory' || found.path !== parent) throw fail('Music Video document parent directory is missing');
      }
    }
    if (names.get('index.html')?.kind !== 'file' || names.get('index.html')?.path !== 'index.html') throw fail('A Music Video document entry is missing');
    for (const file of doc.files) bytes += file.size;
    if (!Number.isSafeInteger(bytes) || bytes > MAX_BYTES) throw fail('Music Video document exceeds its size limit');
    if (generated.has(doc.directory) && !doc.files.some(file => file.path === 'manifest.json')) throw fail('A generated Music Video document manifest is missing');
  }
  const aliases = project.bundleImport?.documentAliases ?? {};
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases) || Object.keys(aliases).length > 4096
    || Object.entries(aliases).some(([source, destination]) => !MUSIC_VIDEO_DOCUMENT_DIRECTORY.test(source) || !expected.has(destination))) throw fail('Invalid Music Video document provenance');
  return { generated, directories: expected };
}

/** Verify generated indexes as bounded JSON and require every base to be packaged. */
export async function validateGeneratedIndexes(project, documents, sources) {
  const { generated, directories } = validateDocuments(project, documents), aliases = project.bundleImport?.documentAliases || {};
  const manifests = [];
  for (const doc of documents.filter(value => generated.has(value.directory))) {
    const index = doc.files.find(file => file.path === 'manifest.json');
    if (index.size > 4 * 1024 * 1024) throw fail('Music Video document index exceeds 4 MiB');
    const bytes = await readFile(sources.get(index.sha256));
    let value;
    try { if (!isUtf8(bytes)) throw new Error('utf8'); value = JSON.parse(bytes.toString('utf8')); } catch { throw fail('Invalid generated Music Video document index'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 || !Array.isArray(value.sections) || typeof value.basis !== 'string' || !value.basis || value.basis.length > 256
      || (value.structuralBasis != null && (typeof value.structuralBasis !== 'string' || value.structuralBasis.length > 256))) throw fail('Invalid generated Music Video document index');
    const pending = [{ value, depth: 0 }]; let count = 0;
    while (pending.length) {
      const node = pending.pop(); if (++count > 100000 || node.depth > 64) throw fail('Music Video document index exceeds nesting limits');
      if (!node.value || typeof node.value !== 'object') continue;
      for (const key of Object.keys(node.value)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) throw fail('Unsafe Music Video document index key');
        pending.push({ value: node.value[key], depth: node.depth + 1 });
        if (count + pending.length > 100000) throw fail('Music Video document index exceeds nesting limits');
      }
    }
    if (value.baseDocumentDirectory != null && (!MUSIC_VIDEO_DOCUMENT_DIRECTORY.test(value.baseDocumentDirectory)
      || !directories.has(aliases[value.baseDocumentDirectory] || value.baseDocumentDirectory))) throw fail('A generated Music Video document base is missing');
    manifests.push(value);
  }
  return manifests;
}

export async function snapshotDocuments(project, snapshot, { signal } = {}) {
  const { directories } = documentDirectories(project), documents = [], contents = new Map();
  for (const directory of directories) {
    const root = join(PATHS.data, ...directory.split('/'));
    await assertInsideWithoutSymlinks(PATHS.data, root);
    const info = await lstat(root).catch(error => { if (error.code === 'ENOENT') throw fail('A Music Video document revision is missing'); throw error; });
    if (!info.isDirectory() || info.isSymbolicLink()) throw fail('Unsafe Music Video document directory');
    const staged = await snapshotFilmWorkspace(root, snapshot, { signal, maxEntries: MAX_ENTRIES });
    const files = staged.files.map(({ path, size, sha256 }) => ({ path, size, sha256 }));
    for (const file of staged.files) contents.set(file.sha256, file.stagedPath);
    documents.push({ directory, directories: staged.directories, files });
  }
  validateDocuments(project, documents);
  await validateGeneratedIndexes(project, documents, contents);
  return { documents, contents };
}

/** Path and size of every file in the versions a project exports. */
export async function documentFileSizes(project) {
  const files = [];
  for (const directory of documentDirectories(project).directories) {
    const root = join(PATHS.data, ...directory.split('/'));
    const info = await lstat(root).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info?.isDirectory()) throw fail('A Music Video document revision is missing');
    for (const entry of await walkTree(root)) {
      if (!entry.isFile()) continue;
      const path = treeEntryPath(entry);
      files.push({ path, size: (await lstat(path)).size });
    }
  }
  return files;
}

/** Rewrite exact known directory pointers, preserving source records in bundleImport. */
export function remapDocumentDirectories(project, mapping) {
  const walk = (value, key = '', depth = 0) => {
    if (depth > 64) throw fail('Music Video document pointer nesting exceeds its limit');
    if (key === 'bundleImport') return value;
    if (typeof value === 'string') return mapping.get(value) || value;
    if (Array.isArray(value)) return value.map(item => walk(item, '', depth + 1));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([child, item]) => [child, walk(item, child, depth + 1)]));
    return value;
  };
  return walk(project);
}
