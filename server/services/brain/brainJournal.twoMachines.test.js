import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeDailyLogVersions } from '../../lib/brain/dailyLogVersions.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

// Several PortOS installs in one process: each has its own module graph, its own
// data folder and its own instance id. `current` says whose code is running.
const { current } = vi.hoisted(() => {
  const { AsyncLocalStorage } = require('node:async_hooks');
  return { current: new AsyncLocalStorage() };
});
vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot(`daily-log-${current.getStore() ?? 'none'}-`),
}));
vi.mock('../instanceIdentity.js', async (importOriginal) => ({
  ...await importOriginal(), getInstanceId: async () => current.getStore(),
}));

const DAY = '2026-04-17';
const DIGEST = { start: '<!-- portos:activity-digest:start -->', end: '<!-- portos:activity-digest:end -->' };
const SCORECARD = { start: '<!-- portos:goal-scorecard:start -->', end: '<!-- portos:goal-scorecard:end -->' };
const block = (body, { start, end } = DIGEST) => `${start}\n${body}\n${end}`;
const at = (time) => vi.setSystemTime(new Date(`${DAY}T${time}:00.000Z`));
const overTheWire = (value) => JSON.parse(JSON.stringify(value));

let run = 0;

function startMachine(name) {
  const id = `${name}-${run}`;
  const inside = (fn) => (...args) => current.run(id, () => fn(...args));
  return inside(async () => {
    vi.resetModules();
    const journal = await import('./brainJournal.js');
    const storage = await import('./brainStorage.js');
    const sync = await import('./brainSync.js');
    const log = await import('./brainSyncLog.js');
    const reconcile = await import('./brainReconcile.js');
    const obsidian = await import('../obsidian.js');
    await log.initSyncLog();
    const applied = [];
    storage.brainEvents.on('sync:applied', ({ records }) => applied.push(...records));
    const cursors = new Map();
    return {
      applied,
      write: inside((text) => journal.setJournalContent(DAY, text)),
      append: inside((text) => journal.appendJournal(DAY, text)),
      section: inside((body, markers = DIGEST) => journal.upsertAutoSection(DAY, body, markers)),
      text: inside(async () => (await journal.getJournal(DAY))?.content),
      stored: inside(async () => (await storage.getRawRecords('journals'))[DAY]),
      changesSince: inside((seq) => log.getChangesSince(seq, 1000)),
      checksum: inside(() => reconcile.getBrainChecksum()),
      snapshot: inside(() => reconcile.getBrainSnapshot()),
      vaultNote: inside(async () => {
        const path = mkdtempSync(join(lazyTempDataRoot(`daily-log-${id}-`), 'vault-'));
        mkdirSync(join(path, '.obsidian'));
        const vault = await obsidian.addVault({ name: 'Test vault', path });
        await journal.updateSettings({ obsidianVaultId: vault.id, autoSync: true });
        journal.initObsidianMirror();
        return { read: inside(async () => {
          await journal.syncToObsidian({ date: DAY });
          return readFileSync(join(path, 'Daily Log', `${DAY}.md`), 'utf8');
        }) };
      }),
      // What syncBrainFromPeer does: the new log entries, then the full comparison.
      pull: inside(async (peer, { log: readLog = true } = {}) => {
        if (readLog) {
          const { changes, maxSeq } = overTheWire(await peer.changesSince(cursors.get(peer) ?? 0));
          if (changes.length) await sync.applyRemoteChanges(changes);
          cursors.set(peer, maxSeq);
        }
        if (await peer.checksum() === await reconcile.getBrainChecksum()) return;
        await reconcile.applyBrainSnapshot(overTheWire(await peer.snapshot()));
      }),
    };
  })();
}

// The Daily Log of a PortOS from before merging: the later `updatedAt` wins and is stored as it came, and a local
// write keeps the fields it does not know.
function startOlderMachine() {
  let day = null;
  const log = [];
  const save = (next) => { day = next; log.push({ seq: log.length + 1, op: 'update', type: 'journals', id: DAY, record: next }); };
  const write = (edit) => {
    const now = new Date(Math.max(Date.now(), Date.parse(day?.updatedAt ?? 0) + 1)).toISOString();
    save({ createdAt: now, originInstanceId: 'older', ...day, date: DAY, updatedAt: now, ...edit(day ?? { content: '', segments: [] }, now) });
  };
  return {
    write: async (text) => write((_, now) => ({ content: text, segments: [{ text, at: now, source: 'edit' }] })),
    append: async (text) => write(({ content, segments }, now) => ({
      content: content ? `${content}\n\n${text}` : text, segments: [...segments, { text, at: now, source: 'text' }],
    })),
    text: async () => day?.content,
    stored: async () => day,
    changesSince: async (seq) => ({ changes: log.filter((entry) => entry.seq > seq), maxSeq: log.length }),
    checksum: async () => null,
    snapshot: async () => ({ records: { journals: day ? { [DAY]: day } : {} } }),
    pull: async (peer) => {
      const theirs = overTheWire((await peer.stored()) ?? null);
      if (theirs && !(Date.parse(day?.updatedAt) >= Date.parse(theirs.updatedAt))) save(theirs);
    },
  };
}

let laptop;
let desktop;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  run += 1;
  at('08:00');
  laptop = await startMachine('laptop');
  desktop = await startMachine('desktop');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
afterAll(cleanupTempDataRoots);

const syncAll = async (machines = [laptop, desktop]) => {
  for (const reader of machines) for (const peer of machines) if (peer !== reader) await reader.pull(peer);
};

// Every machine holds `text`, the same record, and nothing moves when they sync again.
async function expectSettled(text, machines = [laptop, desktop]) {
  await syncAll(machines);
  const [first, ...others] = await Promise.all(machines.map((machine) => machine.stored()));
  expect(first.content).toBe(text);
  for (const other of others) expect(other).toEqual(first);
  await syncAll(machines);
  await syncAll([...machines].reverse());
  for (const machine of machines) expect(await machine.stored()).toEqual(first);
}

describe('a Daily Log day written on two machines before they sync', () => {
  it.each([['laptop', 'desktop'], ['desktop', 'laptop']])('keeps text and digest when the %s syncs first', async (one, two) => {
    const machines = { laptop, desktop };
    at('09:00');
    await laptop.append('Written on the laptop');
    at('21:00');
    await desktop.section('Three meetings');

    await machines[one].pull(machines[two]);
    await machines[two].pull(machines[one]);

    await expectSettled(`Written on the laptop\n\n${block('Three meetings')}`);
    expect(await laptop.checksum()).toBe(await desktop.checksum());
  });

  it('keeps the shared text once and both additions, whether appended or typed in the editor', async () => {
    at('09:00');
    await laptop.append('Shared');
    await syncAll();
    at('10:00');
    await laptop.append('From the laptop');
    at('11:00');
    await desktop.append('From the desktop');
    await expectSettled('Shared\n\nFrom the laptop\n\nFrom the desktop');

    at('12:00');
    await laptop.write(`${await laptop.text()}\n\nTyped on the laptop`);
    at('13:00');
    await desktop.write(`${await desktop.text()}\n\nTyped on the desktop`);
    await expectSettled('Shared\n\nFrom the laptop\n\nFrom the desktop\n\nTyped on the laptop\n\nTyped on the desktop');
  });

  it('merges through the full comparison alone, when the log entries are gone', async () => {
    at('09:00');
    await laptop.write('One');
    at('10:00');
    await desktop.write('Two');
    await laptop.pull(desktop, { log: false });
    await desktop.pull(laptop, { log: false });
    await expectSettled('One\n\nTwo');
  });

  it('relays the merged day to a third machine that syncs with only one of them', async () => {
    const phone = await startMachine('phone');
    at('09:00');
    await laptop.append('One');
    await phone.pull(laptop);
    at('10:00');
    await desktop.append('Two');
    await laptop.pull(desktop);
    await phone.pull(laptop);
    expect(await phone.text()).toBe('One\n\nTwo');
    at('11:00');
    await phone.append('Three');
    await expectSettled('One\n\nTwo\n\nThree', [laptop, desktop, phone]);
  });

  it('settles when three machines wrote and merge in different orders', async () => {
    const phone = await startMachine('phone');
    at('09:00');
    await laptop.append('One');
    at('10:00');
    await desktop.append('Two');
    at('11:00');
    await phone.write('Three');
    await laptop.pull(desktop);
    await phone.pull(desktop);
    await desktop.pull(laptop);
    await phone.pull(laptop);
    await expectSettled('Three\n\nOne\n\nTwo', [laptop, desktop, phone]);
  });

  it('keeps every text when two merges of three machines end with the same stamp', async () => {
    const phone = await startMachine('phone');
    at('09:00');
    await laptop.write('One');
    at('10:00');
    await desktop.write('Two');
    at('11:00');
    await phone.write('Three');
    await desktop.pull(laptop);
    await laptop.pull(phone);
    await desktop.pull(phone);
    const machines = [laptop, desktop, phone];
    await expectSettled('One\n\nTwo\n\nThree', machines);
    const [first, ...others] = await Promise.all(machines.map((machine) => machine.checksum()));
    expect(others).toEqual([first, first]);
  });

  it('keeps the fuller day when the one with less text has the later stamp', async () => {
    const phone = await startMachine('phone');
    const tablet = await startMachine('tablet');
    at('08:30');
    await tablet.append('Four');
    at('09:00');
    await phone.append('One');
    at('10:00');
    await desktop.append('Two');
    at('11:00');
    await laptop.append('Three');
    for (const peer of [phone, desktop, laptop]) await tablet.pull(peer);
    for (const peer of [phone, desktop]) await laptop.pull(peer);
    expect(await tablet.text()).toBe('Four\n\nOne\n\nTwo\n\nThree');
    expect((await laptop.stored()).updatedAt > (await tablet.stored()).updatedAt).toBe(true);

    const machines = [laptop, desktop, phone, tablet];
    await expectSettled('Four\n\nOne\n\nTwo\n\nThree', machines);
    const [first, ...others] = await Promise.all(machines.map((machine) => machine.checksum()));
    expect(others).toEqual([first, first, first]);
  });

  it('merges a day with an unreadable stamp once, not on every sync', async () => {
    at('09:00');
    await laptop.append('Readable');
    const readable = await laptop.stored();
    const merged = mergeDailyLogVersions({ date: DAY, content: 'Damaged', updatedAt: 'not a time' }, readable);
    expect(merged.content).toBe('Damaged\n\nReadable');
    expect(mergeDailyLogVersions(merged, overTheWire(merged))).toBeNull();
  });

  it('removes text that a rewrite removed, also when the other machine added something meanwhile', async () => {
    at('09:00');
    await laptop.write('Keep\n\nRemove');
    await syncAll();
    at('10:00');
    await laptop.write('Keep');
    await expectSettled('Keep');

    at('11:00');
    await laptop.write('Keep this');
    at('12:00');
    await desktop.append('Added');
    at('13:00');
    await desktop.section('Digest');
    await expectSettled(`Keep this\n\nAdded\n\n${block('Digest')}`);
  });

  it('keeps one digest and one scorecard, and none that a machine removed', async () => {
    at('09:00');
    await laptop.append('Text');
    await laptop.section('Old digest');
    await syncAll();
    at('10:00');
    await laptop.section('Digest from the laptop');
    await laptop.section('Two of three goals', SCORECARD);
    at('11:00');
    await desktop.section('Digest from the desktop');
    await expectSettled(`Text\n\n${block('Digest from the desktop')}\n\n${block('Two of three goals', SCORECARD)}`);

    at('12:00');
    await laptop.section('');
    at('13:00');
    await desktop.append('More');
    await expectSettled(`Text\n\nMore\n\n${block('Two of three goals', SCORECARD)}`);
  });

  it('merges text by clocks that disagree', async () => {
    at('10:05');
    await desktop.append('Fast clock');
    await syncAll();
    at('10:01');
    await laptop.append('Slow clock, first');
    await syncAll();
    at('10:03');
    await laptop.append('Slow clock, second');
    at('10:09');
    await desktop.append('Fast clock again');
    await expectSettled('Fast clock\n\nSlow clock, first\n\nSlow clock, second\n\nFast clock again');
  });

  it('puts the merged day into the Obsidian note and wakes the memory copy on both machines', async () => {
    const notes = [await laptop.vaultNote(), await desktop.vaultNote()];
    at('09:00');
    await laptop.append('One');
    at('10:00');
    await desktop.append('Two');
    await syncAll();
    for (const note of notes) {
      expect(await note.read()).toContain('<!-- portos:daily-log:start -->\nOne\n\nTwo\n<!-- portos:daily-log:end -->');
    }
    for (const machine of [laptop, desktop]) expect(machine.applied).toContainEqual({ type: 'journals', id: DAY });
  });
});

describe('a Daily Log day shared with a machine on an older PortOS', () => {
  let older;
  beforeEach(() => { older = startOlderMachine(); });

  it('replaces a day that was only written there, as before', async () => {
    at('09:00');
    await older.write('First');
    await laptop.pull(older);
    at('10:00');
    await older.write('Second');
    await laptop.pull(older);
    expect(await laptop.text()).toBe('Second');
    expect(await laptop.stored()).toEqual(await older.stored());
  });

  it.each([['10:00', '11:00'], ['11:00', '10:00']])('keeps both texts once when it wrote at %s and this machine at %s', async (theirs, ours) => {
    at('09:00');
    await older.write('Shared');
    await syncAll([laptop, older]);
    const writes = [[theirs, () => older.append('Theirs')], [ours, () => laptop.append('Ours')]].sort();
    for (const [time, write] of writes) {
      at(time);
      await write();
    }
    const added = theirs < ours ? 'Theirs\n\nOurs' : 'Ours\n\nTheirs';
    await expectSettled(`Shared\n\n${added}`, [laptop, older]);

    // The next round starts from a day that carries the version fields, which the older PortOS keeps but does not update.
    at('12:00');
    await older.append('Theirs again');
    at('13:00');
    await laptop.append('Ours again');
    await expectSettled(`Shared\n\n${added}\n\nTheirs again\n\nOurs again`, [laptop, older]);

    at('14:00');
    await older.write('Rewritten there');
    await expectSettled('Rewritten there', [laptop, older]);
  });

  it('keeps text that the older PortOS itself dropped when it took over a newer day', async () => {
    at('09:00');
    await older.append('Theirs');
    at('10:00');
    await laptop.append('Ours');
    await older.pull(laptop);
    expect(await older.text()).toBe('Ours');
    at('11:00');
    await older.append('Theirs again');
    await expectSettled('Theirs\n\nOurs\n\nTheirs again', [laptop, older]);
  });

  it('follows a rewrite there without losing or repeating what this machine wrote', async () => {
    at('09:00');
    await older.write('One\n\nTwo');
    at('10:00');
    await laptop.write('Ours');
    await laptop.pull(older);
    at('11:00');
    await older.append('Three');
    await laptop.pull(older);
    expect(await laptop.text()).toBe('One\n\nTwo\n\nOurs\n\nThree');
    at('12:00');
    await older.write('Two\n\nThree');
    await expectSettled('Ours\n\nTwo\n\nThree', [laptop, older]);
  });

  it('passes a day through it between two machines that merge', async () => {
    at('09:00');
    await laptop.append('One');
    await older.pull(laptop);
    at('10:00');
    await desktop.append('Two');
    await desktop.pull(older);
    await older.pull(desktop);
    await laptop.pull(older);
    expect(await laptop.text()).toBe('One\n\nTwo');
    await expectSettled('One\n\nTwo', [laptop, desktop, older]);
  });
});
