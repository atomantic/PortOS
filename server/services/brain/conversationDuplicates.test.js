// One memory per imported conversation across machines, on real stores in temp data roots. All text here is invented.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { uniteConversationCopies } from '../../lib/brain/conversationCopies.js';
import migration from '../../../scripts/migrations/535-merge-chatgpt-conversation-copies.js';

// Several PortOS installs in one process: each has its own module graph, its own
// data folder and its own instance id. `current` says whose code is running.
const { current } = vi.hoisted(() => {
  const { AsyncLocalStorage } = require('node:async_hooks');
  return { current: new AsyncLocalStorage() };
});
const rootOf = (id) => lazyTempDataRoot(`conversation-copies-${id}-`);
vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => join(rootOf(current.getStore() ?? 'none'), 'data'),
}));
vi.mock('../instanceIdentity.js', async (importOriginal) => ({
  ...await importOriginal(), getInstanceId: async () => current.getStore(),
}));

afterAll(cleanupTempDataRoots);
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

const conversation = (id, { updated = 1_600_000_100, more = [], title = 'Garden plans' } = {}) => {
  const texts = ['What grows in shade?', 'Ferns and hostas.', ...more];
  return {
    id, title, create_time: 1_600_000_000, update_time: updated, current_node: `${texts.length - 1}`,
    mapping: Object.fromEntries(texts.map((text, i) => [`${i}`, {
      id: `${i}`, parent: i ? `${i - 1}` : null,
      message: { id: `${id}-${i}`, author: { role: i % 2 ? 'assistant' : 'user' }, content: { parts: [text] } },
    }])),
  };
};

const overTheWire = (value) => JSON.parse(JSON.stringify(value));
let run = 0;
beforeEach(() => { run += 1; });

function startMachine(name) {
  const id = `${name}-${run}`;
  const inside = (fn) => (...args) => current.run(id, () => fn(...args));
  return inside(async () => {
    vi.resetModules();
    const chatgpt = await import('../chatgptImport.js');
    const storage = await import('./brainStorage.js');
    const sync = await import('./brainSync.js');
    const log = await import('./brainSyncLog.js');
    const reconcile = await import('./brainReconcile.js');
    const copies = await import('./conversationDuplicates.js');
    await log.initSyncLog();
    await copies.initConversationDuplicates();
    const cursors = new Map();
    const live = inside(() => storage.getAll('memories'));
    return {
      live,
      storage: (fn) => current.run(id, () => fn(storage)),
      importExport: inside(async (...conversations) => {
        const summary = await chatgpt.importConversations(chatgpt.parseExport(conversations));
        return { ...summary, ids: summary.results.map((r) => r.memoryId) };
      }),
      // What the importer stored before the id followed from the conversation.
      oldImport: inside(async (raw) => {
        const summary = chatgpt.summarizeConversation(raw);
        return storage.createMemoryEntry({
          title: summary.title, content: chatgpt.__test.buildContent(summary), tags: ['chatgpt-import'],
          source: 'chatgpt-import', sourceRef: `${summary.id}.json`,
          sourceCreatedAt: summary.createTime, sourceUpdatedAt: summary.updateTime,
        });
      }),
      edit: inside(async (memoryId, change) => {
        const entry = await storage.getMemoryEntryById(memoryId);
        return storage.updateMemoryEntry(memoryId, typeof change === 'function' ? change(entry) : change);
      }),
      note: inside(async (memoryId, line) => {
        const entry = await storage.getMemoryEntryById(memoryId);
        return storage.updateMemoryEntry(memoryId, { content: `${entry.content}\n\n${line}` });
      }),
      migrate: inside(() => migration.up({ rootDir: rootOf(id) })),
      settle: inside(() => copies.settleConversationDuplicates()),
      raw: inside(() => storage.getRawRecords('memories')),
      apply: inside((changes) => sync.applyRemoteChanges(overTheWire(changes))),
      changesSince: inside((seq) => log.getChangesSince(seq, 1000)),
      checksum: inside(() => reconcile.getBrainChecksum()),
      snapshot: inside(() => reconcile.getBrainSnapshot()),
      // What syncBrainFromPeer does: the new log entries, then the full comparison.
      pull: inside(async (peer) => {
        const { changes, maxSeq } = overTheWire(await peer.changesSince(cursors.get(peer) ?? 0));
        if (changes.length) await sync.applyRemoteChanges(changes);
        cursors.set(peer, maxSeq);
        if (await peer.checksum() !== await reconcile.getBrainChecksum()) {
          await reconcile.applyBrainSnapshot(overTheWire(await peer.snapshot()));
        }
        // The arrival of a copy starts a merge; this one runs after it.
        await new Promise((resolve) => setImmediate(resolve));
        await copies.settleConversationDuplicates();
      }),
    };
  })();
}

/** Sync until both machines agree, as repeated sync cycles do. */
async function exchange(a, b) {
  for (let round = 0; round < 6; round += 1) {
    await a.pull(b);
    await b.pull(a);
    if (await a.checksum() === await b.checksum()) return;
  }
  throw new Error('The machines did not converge');
}

async function oneMemoryOnBoth(a, b) {
  const [left, right] = [await a.live(), await b.live()];
  expect(left).toHaveLength(1);
  expect(right).toEqual(left);
  return left[0];
}

describe('the same export imported on two machines', () => {
  it('gives one memory on both, and a newer export updates it', async () => {
    const a = await startMachine('a');
    const b = await startMachine('b');
    const first = await a.importExport(conversation('c1'));
    const second = await b.importExport(conversation('c1'));
    expect(second.ids).toEqual(first.ids);

    await exchange(a, b);
    const memory = await oneMemoryOnBoth(a, b);
    expect(memory.id).toBe(first.ids[0]);
    expect(memory.content.match(/Ferns and hostas\./g)).toHaveLength(1);

    expect(await a.importExport(conversation('c1'))).toMatchObject({ unchanged: 1, imported: 0 });
    expect(await b.importExport(conversation('c1', { updated: 1_600_000_900, more: ['And in sun?', 'Lavender.'] }))).toMatchObject({ updated: 1 });
    await exchange(a, b);
    expect((await oneMemoryOnBoth(a, b)).content).toContain('Lavender.');
  });

  it('keeps what the user wrote on either machine before the sync', async () => {
    const a = await startMachine('a');
    const b = await startMachine('b');
    const [id] = (await a.importExport(conversation('c2'))).ids;
    await a.note(id, 'My note from the desk.');
    await b.importExport(conversation('c2'));
    await b.note(id, 'My note from the sofa.');

    await exchange(a, b);
    const { content } = await oneMemoryOnBoth(a, b);
    expect(content).toContain('My note from the desk.');
    expect(content).toContain('My note from the sofa.');
    expect(content.match(/Ferns and hostas\./g)).toHaveLength(1);
  });

  it('is written again after a delete, on both machines', async () => {
    const a = await startMachine('a');
    const b = await startMachine('b');
    const [id] = (await a.importExport(conversation('c3'))).ids;
    await exchange(a, b);
    await a.storage((storage) => storage.deleteMemoryEntry(id));
    await exchange(a, b);
    expect(await b.live()).toEqual([]);

    expect(await a.importExport(conversation('c3'))).toMatchObject({ imported: 1, ids: [id] });
    await exchange(a, b);
    expect((await oneMemoryOnBoth(a, b)).id).toBe(id);
  });
});

describe('pairs from earlier imports', () => {
  async function pairOnBoth() {
    const a = await startMachine('a');
    const b = await startMachine('b');
    const old = { a: await a.oldImport(conversation('p1')), b: await b.oldImport(conversation('p1')) };
    await a.note(old.a.id, 'My note from the desk.');
    await a.edit(old.a.id, { title: 'My shade list' });
    await b.note(old.b.id, 'My note from the sofa.');
    // A memory that no import made is not touched, also when it looks alike.
    await a.storage((storage) => storage.createMemoryEntry({ title: 'Garden plans', content: 'By hand.', sourceRef: 'p1.json' }));
    return { a, b, old };
  }
  const expectBothTexts = (memories) => {
    const imported = memories.filter((m) => m.source === 'chatgpt-import');
    expect(imported).toHaveLength(1);
    // The rename is the title, or is noted in the text when the other copy was edited later.
    expect(`${imported[0].title}\n${imported[0].content}`).toContain('My shade list');
    expect(imported[0].content).toContain('My note from the desk.');
    expect(imported[0].content).toContain('My note from the sofa.');
    expect(imported[0].content.match(/Ferns and hostas\./g)).toHaveLength(1);
    return imported[0];
  };

  it('become one memory when each machine upgrades before the first sync', async () => {
    const { a, b } = await pairOnBoth();
    expect(await a.migrate()).toEqual({ merged: 0 });
    expect(await b.migrate()).toEqual({ merged: 0 });
    await exchange(a, b);
    expect(expectBothTexts(await b.live())).toEqual(expectBothTexts(await a.live()));
    expect((await b.live()).filter((m) => m.content === 'By hand.')).toHaveLength(1);
  });

  it('become the same memory when both machines migrate on their own after a sync', async () => {
    // An older PortOS synced the pair: plain copies of each other's record.
    const { a, b, old } = await pairOnBoth();
    const rawA = await a.raw();
    const rawB = await b.raw();
    const put = (machine, id, record) => machine.storage(async (storage) => {
      await storage.applyRemoteRecord('memories', id, overTheWire(record), 'update');
    });
    await put(a, old.b.id, rawB[old.b.id]);
    await put(b, old.a.id, rawA[old.a.id]);

    expect(await a.migrate()).toEqual({ merged: 1 });
    expect(await b.migrate()).toEqual({ merged: 1 });
    const survivor = expectBothTexts(await a.live());
    expect(expectBothTexts(await b.live())).toEqual(survivor);
    expect(await a.migrate()).toEqual({ merged: 0 });

    await exchange(a, b);
    expect(expectBothTexts(await a.live())).toEqual(survivor);
  });

  it('finish a merge that stopped after the survivor was written, and move thread and deep links to it', async () => {
    const { a, b, old } = await pairOnBoth();
    await a.apply([{ op: 'create', type: 'memories', id: old.b.id, record: (await b.raw())[old.b.id] }]);
    const thread = await a.storage((storage) => storage.create('threads', {
      title: 'Plant them', status: 'open', refs: [{ kind: 'brain.memory', id: old.b.id, label: 'Garden' }],
    }));
    const before = await a.raw();
    await a.settle();
    const survivor = expectBothTexts(await a.live());
    // As after a stop between the survivor's write and the deletes.
    await a.storage(async (storage) => {
      for (const id of [old.a.id, old.b.id]) {
        const revived = { ...before[id], updatedAt: new Date(Date.parse((await a.raw())[id].updatedAt) + 1).toISOString() };
        await storage.applyRemoteRecord('memories', id, revived, 'update');
      }
    });

    expect(await a.migrate()).toEqual({ merged: 1 });
    expect(expectBothTexts(await a.live())).toMatchObject({ id: survivor.id, content: survivor.content });
    await a.settle();
    const { refs } = await a.storage((storage) => storage.getById('threads', thread.id));
    expect(refs).toEqual([{ kind: 'brain.memory', id: survivor.id, label: 'Garden' }]);
    expect((await a.live()).find((m) => m.id === survivor.id).conversationMerge.ids).toEqual([old.a.id, old.b.id].sort());
  });

  it('do not come back from a late record of an old id, and a later edit of one is kept', async () => {
    const { a, b, old } = await pairOnBoth();
    const stale = { op: 'update', type: 'memories', id: old.b.id, record: (await b.raw())[old.b.id] };
    await exchange(a, b);
    const survivor = expectBothTexts(await a.live());

    await a.apply([stale]);
    await a.settle();
    expect(expectBothTexts(await a.live())).toEqual(survivor);

    // An older PortOS that had not received the merge yet edits its copy.
    const record = { ...stale.record, content: `${stale.record.content}\n\nWritten late.`, updatedAt: new Date(Date.now() + 1000).toISOString() };
    await a.apply([{ ...stale, record }]);
    await a.settle();
    expect(expectBothTexts(await a.live()).content).toContain('Written late.');
    await exchange(a, b);
    expect(expectBothTexts(await b.live()).content).toContain('Written late.');
  });
});

describe('a merged record that meets one of its copies again', () => {
  const at = (minute) => `2026-01-01T00:0${minute}:00.000Z`;
  const copy = (origin, { title, note, edited }) => ({
    title, content: `What grows in shade?\n\n${note}`, source: 'chatgpt-import', sourceRef: 'm1.json', tags: [],
    sourceUpdatedAt: at(0), originInstanceId: origin, createdAt: at(1), updatedAt: at(edited),
  });
  const renamed = copy('a', { title: 'My shade list', note: 'From the desk.', edited: 3 });
  const plain = copy('b', { title: 'Garden plans', note: 'From the sofa.', edited: 2 });

  it('keeps its title and gains no second note when the copy was edited later', () => {
    const merged = uniteConversationCopies(renamed, plain);
    expect(merged).toMatchObject({ title: 'My shade list', content: expect.stringContaining('Other title: Garden plans') });
    const again = uniteConversationCopies(merged, { ...plain, updatedAt: at(5) });
    expect(again).toMatchObject({ title: merged.title, content: merged.content });
    expect(uniteConversationCopies({ ...plain, updatedAt: at(5) }, merged)).toEqual(again);
  });

  it('does not take back text that the user deleted since the merge', () => {
    const merged = uniteConversationCopies(renamed, plain);
    const trimmed = { ...merged, content: merged.content.replace('From the sofa.', ''), updatedAt: at(6) };
    expect(uniteConversationCopies(plain, trimmed).content).toBe(trimmed.content);
  });
});
