import { sha256Text } from '../../lib/fileCore.js';
/**
 * Update and delete must not let document bytes and meta.json disagree (#14158).
 * A failed saveMeta restores the previous markdown and leaves the cached meta
 * untouched. A delete records its tombstone before unlink, so a crash in
 * between still stops a peer that has the file from resurrecting it.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { existsSync, rmSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-dt-doc-persist-');
const twinDir = join(tempRoot, 'digital-twin');
const state = vi.hoisted(() => ({ failMetaWrite: false, failUnlink: false }));

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  const proxied = makePathsProxy(actual, { dataRoot: tempRoot });
  return new Proxy(proxied, {
    get(target, prop, receiver) {
      if (prop === 'atomicWrite') {
        return async (path, data, options) => {
          if (state.failMetaWrite && basename(String(path)) === 'meta.json') {
            throw new Error('injected meta failure');
          }
          return actual.atomicWrite(path, data, options);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
});

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual('node:fs/promises');
  return {
    ...actual,
    unlink: async (path, ...args) => {
      if (state.failUnlink && basename(String(path)) === 'EXAMPLE_NOTE.md') {
        throw new Error('injected unlink failure');
      }
      return actual.unlink(path, ...args);
    },
  };
});

const { createDocument, updateDocument, deleteDocument } = await import('./digital-twin-documents.js');
const { loadMeta, saveMeta, cache } = await import('./digital-twin-meta.js');
const { applyDigitalTwinRemote } = await import('./digital-twin-sync.js');

const FILENAME = 'EXAMPLE_NOTE.md';
const CONTENT = '# Example note\n\nExample content.\n';
const docPath = join(twinDir, FILENAME);
const metaPath = join(twinDir, 'meta.json');

const newDoc = () => createDocument({
  filename: FILENAME,
  title: 'Example note',
  category: 'lifestyle',
  content: CONTENT,
});

beforeEach(async () => {
  state.failMetaWrite = false;
  state.failUnlink = false;
  rmSync(twinDir, { recursive: true, force: true });
  cache.meta.data = null;
  cache.meta.timestamp = 0;
  await saveMeta({ version: '1.0.0', documents: [], deletedDocuments: [] });
});

afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

describe('digital twin document metadata before bytes (#14158)', () => {
  it.skipIf(process.platform === 'win32')('creates Markdown documents in an owner-only directory', async () => {
    await newDoc();
    expect(statSync(docPath).mode & 0o777).toBe(0o600);
    expect(statSync(twinDir).mode & 0o777).toBe(0o700);
  });

  it.skipIf(process.platform === 'win32')('keeps a first federated autobiography write owner-only', async () => {
    await applyDigitalTwinRemote({
      autobiography: { stories: { stories: [{ id: 'example-story', content: 'Example story' }] } },
    });

    const directory = join(twinDir, 'autobiography');
    expect(statSync(join(directory, 'stories.json')).mode & 0o777).toBe(0o600);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
  });

  it('replaces a row that has no file, and still refuses a document that has both', async () => {
    // What installs seeded with a fileless row hold.
    await saveMeta({ version: '1.0.0', documents: [
      { id: 'seeded', filename: FILENAME, title: 'Seeded', category: 'core', enabled: true, priority: 1 },
    ], deletedDocuments: [] });

    const created = await newDoc();

    expect((await loadMeta()).documents.map(d => d.id)).toEqual([created.id]);
    await expect(newDoc()).rejects.toMatchObject({ status: 409 });
  });

  it('binds local operator authorship to saved content and omits a peer attestation', async () => {
    const local = await newDoc();
    await updateDocument(local.id, { content: CONTENT }, { operatorAuthored: true });
    expect((await loadMeta()).documents[0].operatorContentSha).toBe(sha256Text(CONTENT));

    const remote = { id: 'foreign', filename: 'REMOTE.md', title: 'Imported', category: 'core',
      operatorContentSha: sha256Text(CONTENT) };
    await applyDigitalTwinRemote({ meta: { documents: [remote] }, documents: { 'REMOTE.md': CONTENT } });
    expect((await loadMeta()).documents.find(d => d.id === 'foreign')).not.toHaveProperty('operatorContentSha');

    await updateDocument(local.id, { title: 'Title edit' });
    expect((await loadMeta()).documents.find(d => d.id === local.id).operatorContentSha).toBe(sha256Text(CONTENT));
    await updateDocument(local.id, { content: 'Imported replacement' });
    expect((await loadMeta()).documents.find(d => d.id === local.id)).not.toHaveProperty('operatorContentSha');
  });

  it('leaves the markdown and meta.json unchanged when a delete cannot save metadata', async () => {
    const created = await newDoc();
    const before = structuredClone(await loadMeta());
    const cached = cache.meta.data;
    const persisted = readFileSync(metaPath, 'utf8');
    state.failMetaWrite = true;
    try {
      await expect(deleteDocument(created.id)).rejects.toThrow('injected meta failure');
    } finally {
      state.failMetaWrite = false;
    }

    expect(readFileSync(docPath, 'utf8')).toBe(CONTENT);
    expect(readFileSync(metaPath, 'utf8')).toBe(persisted);
    expect(cache.meta.data).toBe(cached);
    expect(cache.meta.data).toEqual(before);
    expect((await loadMeta()).deletedDocuments).toEqual([]);
  });

  it('restores the previous markdown when an update cannot save metadata', async () => {
    const created = await newDoc();
    const before = structuredClone(await loadMeta());
    const cached = cache.meta.data;
    const persisted = readFileSync(metaPath, 'utf8');
    state.failMetaWrite = true;
    try {
      await expect(updateDocument(created.id, {
        content: '# Example note\n\nReplacement.\n',
        title: 'Replacement',
      })).rejects.toThrow('injected meta failure');
    } finally {
      state.failMetaWrite = false;
    }

    expect(readFileSync(docPath, 'utf8')).toBe(CONTENT);
    expect(readFileSync(metaPath, 'utf8')).toBe(persisted);
    expect(cache.meta.data).toBe(cached);
    expect(cache.meta.data).toEqual(before);
    expect((await loadMeta()).documents.find((doc) => doc.id === created.id).updatedAt).toBeUndefined();
  });

  it('does not publish a metadata-only edit when saveMeta fails', async () => {
    const created = await newDoc();
    const before = structuredClone(await loadMeta());
    const cached = cache.meta.data;
    state.failMetaWrite = true;
    try {
      await expect(updateDocument(created.id, { title: 'Replacement' })).rejects.toThrow('injected meta failure');
    } finally {
      state.failMetaWrite = false;
    }

    expect(readFileSync(docPath, 'utf8')).toBe(CONTENT);
    expect(cache.meta.data).toBe(cached);
    expect(cache.meta.data).toEqual(before);
    expect((await loadMeta()).documents.find((doc) => doc.id === created.id).title).toBe('Example note');
  });

  it('keeps a durable tombstone when unlink does not run, so a peer file cannot resurrect the document', async () => {
    const created = await newDoc();
    const peer = {
      meta: structuredClone(await loadMeta()),
      documents: { [FILENAME]: CONTENT },
    };
    peer.meta.deletedDocuments = [];
    state.failUnlink = true;
    try {
      await expect(deleteDocument(created.id)).rejects.toThrow('injected unlink failure');
    } finally {
      state.failUnlink = false;
    }

    expect(readFileSync(docPath, 'utf8')).toBe(CONTENT);
    const afterDelete = JSON.parse(readFileSync(metaPath, 'utf8'));
    expect(afterDelete.documents.map((doc) => doc.filename)).not.toContain(FILENAME);
    expect(afterDelete.deletedDocuments.map((tombstone) => tombstone.filename)).toEqual([FILENAME]);
    expect(cache.meta.data.deletedDocuments.map((tombstone) => tombstone.filename)).toEqual([FILENAME]);

    await applyDigitalTwinRemote(peer);

    const afterSync = await loadMeta();
    expect(afterSync.documents.map((doc) => doc.filename)).not.toContain(FILENAME);
    expect(afterSync.deletedDocuments.map((tombstone) => tombstone.filename)).toEqual([FILENAME]);
    expect(existsSync(docPath)).toBe(false);
  });
});

it('keeps the new category of a document, and its text and file', async () => {
  const doc = await createDocument({ filename: 'SORTED.md', title: 'Sorted', category: 'core', content: '# Sorted' });
  await updateDocument(doc.id, { category: 'creative' });
  cache.meta.data = null;
  const row = (await loadMeta()).documents.find(({ id }) => id === doc.id);
  expect(row).toMatchObject({ filename: 'SORTED.md', title: 'Sorted', category: 'creative' });
  expect(readFileSync(join(twinDir, 'SORTED.md'), 'utf-8')).toBe('# Sorted');
});
