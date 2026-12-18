import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { documentDirectories, pruneDocumentAliases, remapDocumentDirectories, validateDocuments, validateGeneratedIndexes } from './documents.js';

const active = 'music-video/mv-source/composition/doc-active';
const draft = 'music-video/mv-source/composition/doc-draft';
const historical = 'music-video/mv-source/composition/doc-old';
const sha = 'a'.repeat(64);
const pointer = directory => ({ directory, entry: 'index.html', source: { kind: 'generated', name: null }, revisionNotes: [] });
const project = () => ({ composition: { mode: 'document', document: { ...pointer(active), revisionNotes: [{ directory: historical, parentDirectory: active,
  note: 'Earlier take', sections: [{ id: 's1', label: null, startSec: 0 }], providerId: null, model: null, createdAt: '2026-01-01' }] }, documentDraft: pointer(draft) } });
const doc = directory => ({ directory, directories: [], files: [{ path: 'index.html', size: 1, sha256: sha }, { path: 'manifest.json', size: 1, sha256: sha }] });

it('requires all active, draft and historical document trees and refuses unsafe paths', () => {
  const source = project(), docs = [doc(active), doc(draft), doc(historical)];
  expect([...documentDirectories(source).directories]).toEqual([active, historical, draft]);
  expect(() => validateDocuments(source, docs)).not.toThrow();
  expect(() => validateDocuments(source, docs.slice(0, 2))).toThrow(/version is missing/);
  expect(() => validateDocuments(source, [{ ...docs[0], files: [{ path: '../escape', size: 1, sha256: sha }] }, ...docs.slice(1)])).toThrow(/Unsafe/);
  expect(() => validateDocuments(source, [{ ...docs[0], directories: ['sub'], files: [...docs[0].files, { path: 'SUB', size: 1, sha256: sha }] }, ...docs.slice(1)])).toThrow(/Duplicate/);
  const mapping = new Map([[active, 'music-video/mv-target/composition/doc-a'], [draft, 'music-video/mv-target/composition/doc-b'], [historical, 'music-video/mv-target/composition/doc-c']]);
  const result = remapDocumentDirectories(source, mapping);
  expect(result.composition.document.directory).toBe(mapping.get(active));
  expect(result.composition.document.revisionNotes[0]).toMatchObject({ directory: mapping.get(historical), parentDirectory: mapping.get(active) });
});

it('checks generated indexes and refuses an unresolved source base without executing content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mv-doc-bundle-test-'));
  try {
    const file = join(root, 'index.json'), body = JSON.stringify({ version: 1, basis: 'example', sections: [], baseDocumentDirectory: active });
    await writeFile(file, body);
    const docs = [doc(active), doc(draft), doc(historical)].map(value => ({ ...value, files: value.files.map(item => ({ ...item, size: Buffer.byteLength(body) })) }));
    await expect(validateGeneratedIndexes(project(), docs, new Map([[sha, file]]))).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ basis: 'example' })]));
    await writeFile(file, JSON.stringify({ version: 1, basis: 'example', sections: [], baseDocumentDirectory: 'music-video/mv-other/composition/doc-missing' }));
    await expect(validateGeneratedIndexes(project(), docs, new Map([[sha, file]]))).rejects.toThrow(/base is missing/);
  } finally { await rm(root, { recursive: true, force: true }); }
});


it('prunes only aliases for unreferenced versions and still refuses a missing generated base', async () => {
  const source = project();
  source.composition.document.revisionNotes = [];
  source.bundleImport = { documentAliases: { [active]: active, [draft]: draft, [historical]: historical } };
  const exported = pruneDocumentAliases(source);
  expect(exported.bundleImport.documentAliases).toEqual({ [active]: active, [draft]: draft });
  expect(source.bundleImport.documentAliases[historical]).toBe(historical);
  const root = await mkdtemp(join(tmpdir(), 'mv-doc-prune-test-'));
  try {
    const file = join(root, 'index.json');
    const body = JSON.stringify({ version: 1, basis: 'example', sections: [], baseDocumentDirectory: historical });
    await writeFile(file, body);
    const docs = [doc(active), doc(draft)].map(value => ({ ...value, files: value.files.map(item => ({ ...item, size: Buffer.byteLength(body) })) }));
    await expect(validateGeneratedIndexes(exported, docs, new Map([[sha, file]]))).rejects.toThrow(/base is missing/);
    expect(() => pruneDocumentAliases({ ...source, bundleImport: { documentAliases: { [active]: '../unsafe' } } })).toThrow(/provenance/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
