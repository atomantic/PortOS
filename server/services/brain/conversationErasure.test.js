// Deleting an imported conversation, here and on another machine, on real stores in a temp data root. All text here is invented.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeerSync, mockTestIdentity, savedRunSources, seedRuns } from '../../lib/mockPathsDataRoot.js';
import { PATHS } from '../../lib/fileUtils.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('conversation-erasure-'),
}));
vi.mock('../instanceIdentity.js', () => mockTestIdentity());
vi.mock('../sharing/peerSync.js', async (importOriginal) => mockNoPeerSync(await importOriginal()));

import { _backupSnapshotWaitersForTests, acquireBackupSnapshotCut } from '../../lib/backupSnapshotBoundary.js';
import { importConversations, parseExport } from '../chatgptImport.js';
import { importChatgptZip, listStoredAssets, makeAssetResolver } from '../chatgptZipImport.js';
import { createWork } from '../writersRoom/local.js';
import { deleteMemoryEntry } from './brain.js';
import { applyBrainSnapshot, getBrainSnapshot } from './brainReconcile.js';
import * as storage from './brainStorage.js';
import { applyRemoteChanges } from './brainSync.js';
import { getChangesSince } from './brainSyncLog.js';
import { sweepBrainTombstones } from './brainTombstoneGc.js';
import { eraseDeletedConversations, initConversationErasure, whileImporting } from './conversationErasure.js';
import { openConversationStory } from './conversationStory.js';

const root = () => lazyTempDataRoot('conversation-erasure-');
const assets = () => join(root(), 'brain', 'imports', 'assets');
const link = (name) => `![a drawing](/data/brain-imports/${name}.png)`;
const later = (ms = 60_000) => new Date(Date.now() + ms).toISOString();

// Every file that an erasure could take, and the ones that name them.
const filesNow = async () => (await readdir(root(), { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile() && !entry.parentPath.includes('backup-admission'))
  .map((entry) => join(entry.parentPath, entry.name).slice(root().length + 1).split(sep).join('/'));
const missingFrom = async (before) => {
  const now = new Set(await filesNow());
  return before.filter((path) => !now.has(path)).sort();
};
const filesOf = (id, ...images) => [...images.map((name) => `brain/imports/assets/${name}.png`), `brain/imports/chatgpt/${id}.json`].sort();

async function importConversation(id, images) {
  await mkdir(assets(), { recursive: true });
  await Promise.all(images.map((name) => writeFile(join(assets(), `${name}.png`), name)));
  const parts = [`Secret words of ${id}.`, ...images.map((name) => ({ content_type: 'image_asset_pointer', asset_pointer: `file-service://${name}` }))];
  const parsed = parseExport([{
    id, title: `Secret title of ${id}`, create_time: 1_600_000_000, update_time: 1_600_000_100, current_node: 'b',
    mapping: {
      a: { id: 'a', parent: null, message: { id: `${id}-pictures`, author: { role: 'user' }, content: { parts } } },
      b: { id: 'b', parent: 'a', message: { id: `${id}-words`, author: { role: 'assistant' }, content: { parts: ['More secret words.'] } } },
    },
  }], { assetResolver: makeAssetResolver(await listStoredAssets()) });
  const { results } = await importConversations(parsed);
  return results[0].memoryId;
}

const deleteOp = (id, updatedAt = later()) => ({ op: 'delete', type: 'memories', id, record: { updatedAt }, originInstanceId: 'peer-instance' });
const syncedDelete = (id, updatedAt) => applyRemoteChanges([deleteOp(id, updatedAt)]);
const settled = () => eraseDeletedConversations();

let printed;
beforeAll(() => initConversationErasure());
beforeEach(() => {
  printed = [];
  for (const level of ['log', 'warn', 'error']) vi.spyOn(console, level).mockImplementation((...args) => printed.push(args.join(' ')));
});
afterEach(() => {
  vi.restoreAllMocks();
  // Conversations are private: no title, no text and no file name in a log.
  expect(printed.filter((line) => /secret|\.png|\.json/i.test(line))).toEqual([]);
});
afterAll(cleanupTempDataRoots);

describe('deleting an imported conversation', () => {
  it.each([
    ['here', (id) => deleteMemoryEntry(id)],
    ['on another machine, through the change log', (id) => syncedDelete(id)],
    ['on another machine, through a snapshot', (id) => applyBrainSnapshot({ records: { memories: { [id]: { _deleted: true, updatedAt: later(), deletedAt: later(), originInstanceId: 'peer-instance' } } } })],
  ])('removes its archive and its images, and no other file: %s', async (where, remove) => {
    const name = `way-${where.length}`;
    await importConversation(`${name}-other`, [`${name}-theirs`]);
    const id = await importConversation(name, [`${name}-1`, `${name}-2`]);
    seedRuns(PATHS.runs, ['memory-embedding-summary', 'ask']);
    const before = await filesNow().then((paths) => paths.filter((path) => !path.startsWith('runs/')));

    await remove(id);

    await vi.waitFor(() => expect(savedRunSources(PATHS.runs)).toEqual(['ask']));
    await vi.waitFor(async () => expect(await missingFrom(before)).toEqual(filesOf(name, `${name}-1`, `${name}-2`)));
    await settled();
    expect(await missingFrom(before)).toEqual(filesOf(name, `${name}-1`, `${name}-2`));
    expect(await storage.listErasures()).toEqual([]);
  });

  it('keeps every image that something else still links', async () => {
    const images = ['conversation', 'damaged', 'note', 'journal', 'draft', 'archive', 'own'].map((user) => `used-by-${user}`);
    const id = await importConversation('shared', images);
    await importConversation('user', ['used-by-conversation']);
    // A record that is not readable JSON any more, and an archive whose memory is gone.
    const damaged = await storage.createMemoryEntry({ title: 'Damaged', content: '' });
    await writeFile(join(root(), 'brain', 'memories', damaged.id, 'index.json'), `{ "content": "${link('used-by-damaged')}`);
    await writeFile(join(root(), 'brain', 'imports', 'chatgpt', 'alone.json'), JSON.stringify({ transcript: link('used-by-archive') }));
    await storage.createMemoryEntry({ title: 'A note', content: '_See http://portos.example/data/brain-imports/used-by-note.png_' });
    await storage.createIdea({ title: 'An idea', notes: '/data/brain-imports/used-by-journal.png?size=2' });
    await createWork({ title: 'A draft', kind: 'short-story', body: `Once.\n\n${link('used-by-draft')}` });
    const before = await filesNow();

    await syncedDelete(id);
    await settled();

    expect(await missingFrom(before)).toEqual(filesOf('shared', 'used-by-own'));
  });

  it('keeps the images, not the archive, when a Writers Room work was opened from it', async () => {
    const id = await importConversation('told', ['told-1']);
    // The chosen message has no image; another version of the draft can.
    await openConversationStory(id, { messageIds: ['told-words'] });
    const before = await filesNow();

    await syncedDelete(id);
    await settled();

    expect(await missingFrom(before)).toEqual(filesOf('told'));
  });

  it('removes no file for a note that links one, or for names that lead out of the import folders', async () => {
    await mkdir(assets(), { recursive: true });
    await writeFile(join(assets(), 'pasted.png'), 'x');
    await writeFile(join(root(), 'brain', 'victim.json'), '{}');
    const note = await storage.createMemoryEntry({ title: 'A note', content: link('pasted') });
    const crafted = await storage.createMemoryEntry({
      title: 'Crafted', source: 'chatgpt-import', sourceRef: '../../victim.json', content: '/data/brain-imports/.. /data/brain-imports/../../victim.json',
    });
    const before = await filesNow();

    await deleteMemoryEntry(note.id);
    await deleteMemoryEntry(crafted.id);
    await settled();

    expect(await missingFrom(before)).toEqual([]);
    expect(await storage.listErasures()).toEqual([]);
  });

  it('keeps an archive that a second memory of the same conversation names', async () => {
    const id = await importConversation('twice', ['twice-1']);
    const { id: _id, ...copy } = await storage.getMemoryEntryById(id);
    const secondId = (await storage.createMemoryEntry(copy)).id;
    const before = await filesNow();

    await syncedDelete(id);
    await settled();
    expect(await missingFrom(before)).toEqual([]);

    await syncedDelete(secondId);
    await settled();
    expect(await missingFrom(before)).toEqual(filesOf('twice', 'twice-1'));
  });

  it('removes nothing for a delete that loses against a newer edit, before or after it was applied', async () => {
    const id = await importConversation('edited', ['edited-1']);
    const memory = await storage.getMemoryEntryById(id);
    const before = await filesNow();

    expect(await syncedDelete(id, new Date(0).toISOString())).toMatchObject({ deleted: 0, skipped: 1 });
    await settled();
    // Both arrive together: the edit was made after the delete, so it brings the conversation back.
    await applyRemoteChanges([
      deleteOp(id, later(1000)),
      { op: 'update', type: 'memories', id, record: { ...memory, title: 'Kept', updatedAt: later(2000) }, originInstanceId: 'peer-instance' },
    ]);
    await settled();

    expect((await storage.getMemoryEntryById(id)).title).toBe('Kept');
    expect(await missingFrom(before)).toEqual([]);
  });

  it('is harmless when it is replayed after the conversation was imported again', async () => {
    const id = await importConversation('again', ['again-1']);
    const deletedAt = later();
    await syncedDelete(id, deletedAt);
    await settled();
    // The id follows from the conversation, so the import outranks the tombstone it replaces.
    expect(await importConversation('again', ['again-1'])).toBe(id);
    const before = await filesNow();

    await syncedDelete(id, deletedAt);
    await settled();

    expect(await missingFrom(before)).toEqual([]);
  });

  it('leaves alone what a restore of an older backup put back, until the delete is synced again', async () => {
    const id = await importConversation('restored', ['restored-1']);
    const paths = [`brain/memories/${id}/index.json`, ...filesOf('restored', 'restored-1')];
    const backup = await Promise.all(paths.map((path) => readFile(join(root(), path))));
    const restore = (from) => Promise.all(paths.map((path, i) => i >= from && writeFile(join(root(), path), backup[i])));
    const deletedAt = later();
    await syncedDelete(id, deletedAt);
    await settled();

    // Only the files, then the whole backup.
    for (const from of [1, 0]) {
      await restore(from);
      const before = await filesNow();
      await initConversationErasure();
      expect(await missingFrom(before)).toEqual([]);
    }
    expect(await storage.getMemoryEntryById(id)).not.toBeNull();

    const before = await filesNow();
    await applyBrainSnapshot({ records: { memories: { [id]: { _deleted: true, updatedAt: deletedAt, deletedAt, originInstanceId: 'peer-instance' } } } });
    await settled();
    expect(await missingFrom(before)).toEqual(filesOf('restored', 'restored-1'));
  });
});

describe('a removal that could not run at once', () => {
  // Between the tombstone and the removal, without the listener that would start it.
  const deletedOnly = async (id) => {
    await storage.applyRemoteRecord('memories', id, { updatedAt: later() }, 'delete');
    expect(await storage.listErasures([id])).toEqual([id]);
  };

  it.each([
    ['nothing was removed', async () => {}],
    ['an image was removed', () => rm(join(assets(), 'stopped-2.png'))],
    ['a newer delete of it arrived', (id) => storage.applyRemoteRecord('memories', id, { updatedAt: later(120_000) }, 'delete')],
  ])('is finished by the next start when PortOS stopped after %s', async (_, stopAfter) => {
    const id = await importConversation('stopped', ['stopped-1', 'stopped-2']);
    const before = await filesNow();
    await deletedOnly(id);
    await stopAfter(id);

    await initConversationErasure();

    expect(await missingFrom(before)).toEqual(filesOf('stopped', 'stopped-1', 'stopped-2'));
  });

  it('stays out of the checksum and of all that a peer reads', async () => {
    const id = await importConversation('pending', ['pending-1']);
    const deletedAt = later();
    await storage.applyRemoteRecord('memories', id, { updatedAt: deletedAt }, 'delete');

    const snapshot = await getBrainSnapshot();
    expect(Object.keys(snapshot.records.memories[id]).sort()).toEqual(['_deleted', 'deletedAt', 'originInstanceId', 'updatedAt']);
    // The delete is served again, and relayed from our copy.
    await syncedDelete(id, deletedAt);
    const { changes } = await getChangesSince(0, 10_000);
    const relayed = changes.filter((change) => change.op === 'delete' && change.id === id);
    expect(relayed.map(({ record }) => Object.keys(record).sort())).toEqual([['originInstanceId', 'updatedAt']]);

    await settled();
    expect((await getBrainSnapshot()).checksum).toBe(snapshot.checksum);
  });

  it('keeps the tombstone of a delete from long ago until its files are gone', async () => {
    const id = await importConversation('late', ['late-1']);
    const before = await filesNow();
    await deletedOnly(id);
    const now = Date.now() + 2 * storage.BRAIN_TOMBSTONE_GRACE_MS;

    await sweepBrainTombstones({ now });
    await settled();
    expect(await missingFrom(before)).toEqual(expect.arrayContaining(filesOf('late', 'late-1')));

    await sweepBrainTombstones({ now });
    expect(await storage.hasStoredRecord('memories', id)).toBe(false);
  });

  it('removes nothing while a file that could link an image cannot be read, and tries again', async () => {
    const id = await importConversation('blocked', ['blocked-1']);
    const unreadable = join(root(), 'brain', 'ideas', 'blocked-idea', 'index.json');
    await mkdir(unreadable, { recursive: true });
    const before = await filesNow();

    await expect(deleteMemoryEntry(id)).resolves.toBe(true);
    await vi.waitFor(() => expect(printed.filter((line) => line.startsWith('❌ Files of a deleted conversation'))).toHaveLength(1));
    expect(await missingFrom(before)).toEqual([]);

    await rm(unreadable, { recursive: true });
    await settled();
    expect(await missingFrom(before)).toEqual(filesOf('blocked', 'blocked-1'));
  });

  it('waits for a running import, which can write the archive again, and lets the delete answer meanwhile', async () => {
    const id = await importConversation('during', ['during-1']);
    const before = await filesNow();

    await whileImporting(async () => {
      expect(await deleteMemoryEntry(id)).toBe(true);
      expect(await storage.getMemoryEntryById(id)).toBeNull();
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(await missingFrom(before)).toEqual([]);
    });

    await settled();
    expect(await missingFrom(before)).toEqual(filesOf('during', 'during-1'));
  });

  it('is dropped when a newer edit brings the conversation back meanwhile', async () => {
    const id = await importConversation('back', ['back-1']);
    const memory = await storage.getMemoryEntryById(id);
    const before = await filesNow();

    await whileImporting(async () => {
      await syncedDelete(id, later(1000));
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      await applyRemoteChanges([{ op: 'update', type: 'memories', id, record: { ...memory, updatedAt: later(2000) }, originInstanceId: 'peer-instance' }]);
    });
    await whileImporting(async () => {});

    expect(await storage.getMemoryEntryById(id)).toMatchObject({ title: memory.title });
    expect(await missingFrom(before)).toEqual([]);
  });

  it('finishes beside a local delete, and after a backup', async () => {
    const here = await importConversation('here', ['here-1', 'both']);
    const there = await importConversation('there', ['there-1', 'both']);
    const before = await filesNow();
    const release = await acquireBackupSnapshotCut();

    await deleteMemoryEntry(here);
    await syncedDelete(there);
    await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBe(1));
    expect((await storage.listErasures()).sort()).toEqual([here, there].sort());
    expect(await missingFrom(before)).toEqual([]);

    release();
    await settled();
    expect(await missingFrom(before)).toEqual([...filesOf('here', 'here-1', 'both'), ...filesOf('there', 'there-1')].sort());
  });

  describe('overlapping imports', () => {
    const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const CONVERSATION_IDS = ['same-1', 'same-2'];
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(8).fill(0)]);

    const conversationJson = (id) => ({
      id, title: `Title ${id}`, create_time: 1_600_000_000, update_time: 1_600_000_100, current_node: 'b',
      mapping: {
        a: { id: 'a', parent: null, message: { id: `${id}-pictures`, author: { role: 'user' }, content: { parts: [`Words of ${id}.`, { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-img' }] } } },
        b: { id: 'b', parent: 'a', message: { id: `${id}-reply`, author: { role: 'assistant' }, content: { parts: ['A reply.'] } } },
      },
    });

    const importJson = () => whileImporting(async () => {
      const parsed = parseExport(CONVERSATION_IDS.map(conversationJson), { assetResolver: makeAssetResolver(await listStoredAssets()) });
      return importConversations(parsed);
    });

    // A stored (non-compressed) ZIP with the given members, built here so the test needs no fixture file.
    const buildZip = (entries) => {
      const parts = [];
      const central = [];
      let offset = 0;
      for (const [name, payload] of entries) {
        const nameBuf = Buffer.from(name, 'utf-8');
        const header = Buffer.alloc(30);
        header.writeUInt32LE(0x04034b50, 0);
        header.writeUInt16LE(20, 4);
        header.writeUInt32LE(payload.length, 18);
        header.writeUInt32LE(payload.length, 22);
        header.writeUInt16LE(nameBuf.length, 26);
        const record = Buffer.concat([header, nameBuf, payload]);
        const dir = Buffer.alloc(46);
        dir.writeUInt32LE(0x02014b50, 0);
        dir.writeUInt16LE(20, 4);
        dir.writeUInt16LE(20, 6);
        dir.writeUInt32LE(payload.length, 20);
        dir.writeUInt32LE(payload.length, 24);
        dir.writeUInt16LE(nameBuf.length, 28);
        dir.writeUInt32LE(offset, 42);
        central.push(Buffer.concat([dir, nameBuf]));
        parts.push(record);
        offset += record.length;
      }
      const centralBuf = Buffer.concat(central);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(centralBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...parts, centralBuf, eocd]);
    };

    // The data root is shared by the file's tests, so count only the memories these exports titled.
    const savedOverlapMemories = async () => (await storage.query('memories', { source: 'chatgpt-import' }))
      .filter(({ title }) => CONVERSATION_IDS.some((id) => title === `Title ${id}`));

    const writeExportZip = async (name) => {
      const zipPath = join(root(), `${name}.zip`);
      await writeFile(zipPath, buildZip([
        ['conversations.json', Buffer.from(JSON.stringify(CONVERSATION_IDS.map(conversationJson)))],
        ['file-img.dat', PNG],
      ]));
      return zipPath;
    };

    it('stores one memory per JSON conversation when two imports overlap', async () => {
      const [first, second] = await Promise.all([importJson(), importJson()]);

      expect([first.imported, second.imported]).toEqual([CONVERSATION_IDS.length, 0]);
      expect(second.unchanged).toBe(CONVERSATION_IDS.length);
      expect(await savedOverlapMemories()).toHaveLength(CONVERSATION_IDS.length);
    });

    it('stores both ZIP imports of one export whole when they overlap', async () => {
      const zipA = await writeExportZip('overlap-a');
      const zipB = await writeExportZip('overlap-b');

      const [first, second] = await Promise.all([
        whileImporting(() => importChatgptZip(zipA)),
        whileImporting(() => importChatgptZip(zipB)),
      ]);

      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(await readFile(join(assets(), 'file-img.png'))).toEqual(PNG);
      expect(await savedOverlapMemories()).toHaveLength(CONVERSATION_IDS.length);
    });

    it('lets the next import run after one fails', async () => {
      await expect(whileImporting(async () => { throw new Error('a failed import'); })).rejects.toThrow('a failed import');
      await expect(whileImporting(async () => 'next')).resolves.toBe('next');
    });

    it('erases a deleted conversation after a queued import too, without deadlock', async () => {
      const id = await importConversation('queued', ['queued-1']);
      const before = await filesNow();

      const running = whileImporting(async () => {
        expect(await deleteMemoryEntry(id)).toBe(true);
        await pause(50);
      });
      const queued = whileImporting(async () => {
        await pause(50);
        expect(await missingFrom(before)).toEqual([]);
      });
      await Promise.all([running, queued]);

      await settled();
      expect(await missingFrom(before)).toEqual(filesOf('queued', 'queued-1'));
    });
  });
});
