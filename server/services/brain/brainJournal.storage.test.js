import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('journal-storage-'),
}));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'local-instance' }));
vi.mock('../../lib/icloudFile.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readIfMaterialized: vi.fn(actual.readIfMaterialized) };
});
vi.mock('./brainSyncLog.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, appendLocalChanges: vi.fn(actual.appendLocalChanges) };
});

import * as journal from './brainJournal.js';
import * as storage from './brainStorage.js';
import { applyRemoteChanges } from './brainSync.js';
import { appendLocalChanges } from './brainSyncLog.js';
import * as obsidian from '../obsidian.js';
import { PATHS } from '../../lib/fileUtils.js';
import { DIGEST_MARKERS } from '../../lib/brain/activityDigestSection.js';
import { ICLOUD_NOT_MATERIALIZED, readIfMaterialized } from '../../lib/icloudFile.js';

const store = storage.brainCollectionStores().find(item => item.type === 'journals');
const markers = DIGEST_MARKERS;
const peerTimestamp = '2026-04-17T12:00:01.000Z';

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-04-17T12:00:00.000Z'));
  vi.clearAllMocks();
  journal._clearObsidianLocationsCacheForTest();
  await journal.updateSettings({ autoSync: false });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
afterAll(cleanupTempDataRoots);

// Place a real peer write immediately before the local operation enters the
// storage queue. The old journal code had already read its stale snapshot here;
// the callback form must instead read the peer's accepted state under the lock.
function applyPeerBeforeAdmission(date, base) {
  const queue = store.queueRecordWrite;
  const peer = {
    ...base,
    content: 'Initial text\n\nPeer contribution',
    segments: [...base.segments, { text: 'Peer contribution', at: peerTimestamp, source: 'text' }],
    updatedAt: peerTimestamp,
  };
  delete peer.id;
  delete peer.obsidianPath;
  delete peer.obsidianVaultId;
  vi.spyOn(store, 'queueRecordWrite').mockImplementationOnce(async (id, work) => {
    expect(await storage.applyRemoteRecord('journals', date, peer, 'update')).toEqual({ applied: true });
    return queue(id, work);
  });
  vi.setSystemTime(new Date('2026-04-17T12:00:02.000Z'));
  return peer;
}

describe('journal writes sharing the Brain record queue', () => {
  it('appends to accepted peer content and persists both contributions', async () => {
    const date = '2026-04-17';
    const base = await journal.setJournalContent(date, 'Initial text');
    applyPeerBeforeAdmission(date, base);

    const entry = await journal.appendJournal(date, 'Local contribution', { source: 'voice' });

    expect(entry.content).toBe('Initial text\n\nPeer contribution\n\nLocal contribution');
    expect(entry.segments.map(segment => segment.text)).toEqual(['Initial text', 'Peer contribution', 'Local contribution']);
    expect(JSON.parse(readFileSync(store.recordPath(date), 'utf8')).content).toBe(entry.content);
  });

  it('rejects a stale full replacement after peer admission and returns the fresh local mirror context', async () => {
    const date = '2026-04-18';
    const base = await journal.setJournalContent(date, 'Initial text');
    writeFileSync(join(PATHS.brain, 'journal-obsidian-locations.json'), JSON.stringify({
      [date]: { obsidianPath: 'Daily Log/2026-04-18.md', obsidianVaultId: 'local-vault' },
    }));
    journal._clearObsidianLocationsCacheForTest();
    const peer = applyPeerBeforeAdmission(date, base);
    appendLocalChanges.mockClear();

    await expect(journal.setJournalContent(date, 'Stale rewrite', { ifMatchUpdatedAt: base.updatedAt }))
      .rejects.toMatchObject({
        status: 409,
        code: 'STALE_JOURNAL',
        context: { entry: { content: peer.content, updatedAt: peerTimestamp,
          obsidianPath: 'Daily Log/2026-04-18.md', obsidianVaultId: 'local-vault' } },
      });

    expect(await storage.getById('journals', date)).toMatchObject(peer);
    expect(appendLocalChanges).not.toHaveBeenCalled();
  });

  it('splices an automatic section into fresh peer text without changing its segments', async () => {
    const date = '2026-04-19';
    const base = await journal.setJournalContent(date, 'Initial text');
    const peer = applyPeerBeforeAdmission(date, base);

    const entry = await journal.upsertAutoSection(date, 'Activity summary', markers);

    expect(entry.content).toBe(`${peer.content}\n\n${markers.start}\nActivity summary\n${markers.end}`);
    expect(entry.segments).toEqual(peer.segments);
    expect(JSON.parse(readFileSync(store.recordPath(date), 'utf8')).content).toBe(entry.content);
  });

  it('leaves storage, federation and events untouched for unchanged or empty auto sections', async () => {
    const date = '2026-04-20';
    const entry = await journal.upsertAutoSection(date, 'Activity summary', markers);
    const bytes = readFileSync(store.recordPath(date), 'utf8');
    const emitted = vi.fn();
    storage.brainEvents.on('journals:upserted', emitted);
    appendLocalChanges.mockClear();
    try {
      vi.setSystemTime(new Date('2026-04-17T12:00:03.000Z'));
      expect(await journal.upsertAutoSection(date, 'Activity summary', markers)).toEqual(entry);
      expect(await journal.upsertAutoSection('2026-04-21', '', markers)).toBeNull();
      expect(readFileSync(store.recordPath(date), 'utf8')).toBe(bytes);
      expect(await storage.getById('journals', '2026-04-21')).toBeNull();
      expect(appendLocalChanges).not.toHaveBeenCalled();
      expect(emitted).not.toHaveBeenCalled();
    } finally {
      storage.brainEvents.off('journals:upserted', emitted);
    }
  });
});

// The Obsidian mirror owns one marked region of a note. Every case runs the real
// vault adapter against a temporary folder.
describe('Obsidian mirror of a note the user also writes in', () => {
  const start = '<!-- portos:daily-log:start -->';
  const end = '<!-- portos:daily-log:end -->';
  const region = (body) => `${start}\n${body ? `${body}\n` : ''}${end}`;
  const header = (date) => `---\ndate: ${date}\ntags: [daily-log, portos]\n---\n\n# Daily Log — ${date}\n`;
  const digest = { start: '<!-- portos:activity-digest:start -->', end: '<!-- portos:activity-digest:end -->' };
  let vaultPath;
  let vaultId;
  let day = 0;
  let date;

  beforeEach(async () => {
    day += 1;
    date = `2026-03-${String(day).padStart(2, '0')}`;
    vaultPath = mkdtempSync(join(tmpdir(), 'journal-vault-'));
    ({ id: vaultId } = await obsidian.addVault({ name: 'vault', path: vaultPath }));
    await journal.updateSettings({ obsidianVaultId: vaultId, obsidianFolder: 'Daily Log', autoSync: false });
  });
  afterEach(async () => {
    await journal.updateSettings({ obsidianVaultId: null });
    rmSync(vaultPath, { recursive: true, force: true });
  });

  const notePath = (folder = 'Daily Log') => join(vaultPath, folder, `${date}.md`);
  const read = (folder) => readFileSync(notePath(folder), 'utf8');
  const write = (text) => {
    mkdirSync(join(vaultPath, 'Daily Log'), { recursive: true });
    writeFileSync(notePath(), text);
  };
  const mirror = () => journal.syncToObsidian({ date }, { force: true });
  const storedLocations = () => JSON.parse(readFileSync(join(PATHS.brain, 'journal-obsidian-locations.json'), 'utf8'));

  it('creates a new note with the entry inside the region', async () => {
    await journal.setJournalContent(date, 'Cost $& and $1 stay as typed');
    expect(await mirror()).toBe(`Daily Log/${date}.md`);
    expect(read()).toBe(`${header(date)}\n${region('Cost $& and $1 stay as typed')}\n`);
  });

  it.each([['Daily Log'], ['']])('keeps a handwritten note with folder "%s"', async (folder) => {
    await journal.updateSettings({ obsidianFolder: folder });
    mkdirSync(join(vaultPath, folder), { recursive: true });
    writeFileSync(notePath(folder), 'My own plans\n- call $& back\n');
    await journal.setJournalContent(date, 'From PortOS');

    await mirror();
    await mirror();

    expect(read(folder)).toBe(`My own plans\n- call $& back\n\n${region('From PortOS')}\n`);
  });

  it('keeps text added outside the region across append, edit, digest and re-sync', async () => {
    await journal.setJournalContent(date, 'First');
    await mirror();
    write(`Above\n\n${read()}\nBelow\n`);
    const expected = (body) => `Above\n\n${header(date)}\n${region(body)}\n\nBelow\n`;

    await journal.appendJournal(date, 'Second');
    await mirror();
    expect(read()).toBe(expected('First\n\nSecond'));

    await journal.setJournalContent(date, 'Edited');
    await mirror();
    expect(read()).toBe(expected('Edited'));

    await journal.upsertAutoSection(date, 'Digest text', digest);
    await mirror();
    expect(read()).toBe(expected(`Edited\n\n${digest.start}\nDigest text\n${digest.end}`));

    await journal.upsertAutoSection(date, '', digest);
    expect(await journal.resyncAllToObsidian()).toMatchObject({ skipped: 0 });
    expect(read()).toBe(expected('Edited'));
  });

  it('keeps CRLF line endings and the text around the region', async () => {
    await journal.setJournalContent(date, 'one\ntwo');
    write('Mine\r\n');
    await mirror();
    await mirror();
    expect(read()).toBe(`Mine\r\n\r\n${start}\r\none\r\ntwo\r\n${end}\r\n`);
  });

  it.each([['start', start], ['end', end]])('loses no text when only the %s marker is left', async (_name, marker) => {
    await journal.setJournalContent(date, 'From PortOS');
    write(`Before\n${marker}\nAfter\n`);

    await mirror();
    await mirror();

    expect(read()).toBe(`Before\n${marker}\nAfter\n\n${region('From PortOS')}\n`);
  });

  it('is not cut short by daily-log markers typed into the entry', async () => {
    await journal.setJournalContent(date, `a\n${end}\nb`);
    await mirror();
    const once = read();
    await mirror();
    expect(read()).toBe(once);
    expect(once.split(end)).toHaveLength(2);
  });

  it('empties the region for an empty entry and leaves a note without one alone', async () => {
    await journal.setJournalContent(date, 'Text');
    await mirror();
    await journal.setJournalContent(date, '');
    await mirror();
    expect(read()).toBe(`${header(date)}\n${region('')}\n`);

    write('Handwritten\n');
    expect(await mirror()).toBe(`Daily Log/${date}.md`);
    expect(read()).toBe('Handwritten\n');
  });

  it('converts an old-format note once, keeping added lines and dropping the old digest', async () => {
    await journal.setJournalContent(date, 'kept line\n\nsecond line');
    write(`${header(date)}\nkept line\n\n${digest.start}\nerased event\n${digest.end}\n\nsecond line\nadded in Obsidian\n`);

    await mirror();
    const converted = `${header(date)}\n${region('kept line\n\nsecond line')}\n\nadded in Obsidian\n`;
    expect(read()).toBe(converted);
    await mirror();
    expect(read()).toBe(converted);
  });

  it('deletes a note that holds only PortOS text, in either format', async () => {
    await journal.setJournalContent(date, 'Text');
    await mirror();
    await journal.deleteJournal(date);
    expect(existsSync(notePath())).toBe(false);

    await journal.setJournalContent(date, 'Text');
    await mirror();
    write(`${header(date)}\nText\n`);
    await journal.deleteJournal(date);
    expect(existsSync(notePath())).toBe(false);
  });

  it('deletes only the region when the note has other text', async () => {
    write('Handwritten\n');
    await journal.setJournalContent(date, 'From PortOS');
    await mirror();
    write(`${read()}Later\n`);

    await journal.deleteJournal(date);

    expect(read()).toBe('Handwritten\n\nLater\n');
  });

  it('neither writes nor deletes a note it cannot read', async () => {
    write('Handwritten\n');
    await journal.setJournalContent(date, 'From PortOS');
    await mirror();
    const before = read();
    await journal.setJournalContent(date, 'Changed');
    const evicted = Object.assign(new Error('evicted'), { code: ICLOUD_NOT_MATERIALIZED });
    vi.mocked(readIfMaterialized).mockRejectedValueOnce(evicted).mockRejectedValueOnce(evicted);

    expect(await mirror()).toBeNull();
    expect(read()).toBe(before);
    await journal.deleteJournal(date);
    expect(read()).toBe(before);
  });

  describe('changes from another machine', () => {
    let listener;
    let settled;
    const track = (event) => { settled = listener(event); };

    beforeAll(() => {
      const on = vi.spyOn(storage.brainEvents, 'on');
      journal.initObsidianMirror();
      listener = on.mock.calls.find(([name]) => name === 'sync:applied')[1];
      on.mockRestore();
      storage.brainEvents.off('sync:applied', listener);
      storage.brainEvents.on('sync:applied', track);
    });
    afterAll(() => storage.brainEvents.off('sync:applied', track));
    beforeEach(() => journal.updateSettings({ autoSync: true }));

    // The real peer merge, then the listener it wakes.
    const fromPeer = async (op, content) => {
      vi.setSystemTime(Date.now() + 1000);
      const updatedAt = new Date().toISOString();
      const record = { date, content, segments: [], updatedAt, originInstanceId: 'peer-instance' };
      settled = undefined;
      await applyRemoteChanges([{ op, type: 'journals', id: date, record, originInstanceId: 'peer-instance' }]);
      expect(settled).toBeDefined();
      await settled;
    };
    // A day from the peer that the sync has put into the note.
    const mirroredFromPeer = async () => {
      await fromPeer('create', 'From the peer');
      expect(read()).toContain(region('From the peer'));
    };

    it('mirrors an entry written and then edited elsewhere, keeping the user\'s text', async () => {
      write('Handwritten\n');
      await fromPeer('create', 'From the peer');
      expect(read()).toBe(`Handwritten\n\n${region('From the peer')}\n`);
      expect(storedLocations()[date]).toEqual({ obsidianPath: `Daily Log/${date}.md`, obsidianVaultId: vaultId });

      await fromPeer('update', 'Edited on the peer');
      expect(read()).toBe(`Handwritten\n\n${region('Edited on the peer')}\n`);
    });

    it('removes only PortOS text for a day deleted elsewhere, and the file when nothing else is in it', async () => {
      write('Handwritten\n');
      await mirroredFromPeer();
      await fromPeer('delete');
      expect(read()).toBe('Handwritten\n');
      expect(storedLocations()).not.toHaveProperty(date);

      rmSync(notePath());
      await fromPeer('create', 'Back again');
      expect(read()).toContain(region('Back again'));
      await fromPeer('delete');
      expect(existsSync(notePath())).toBe(false);
      expect(storedLocations()).not.toHaveProperty(date);
    });

    it('writes nothing with auto-mirror off, and the manual re-sync then clears the deleted day', async () => {
      write('Handwritten\n');
      await mirroredFromPeer();
      const before = read();
      await journal.updateSettings({ autoSync: false });

      await fromPeer('update', 'Edited on the peer');
      expect(read()).toBe(before);
      await fromPeer('delete');
      expect(read()).toBe(before);

      await journal.resyncAllToObsidian();
      expect(read()).toBe('Handwritten\n');
      expect(storedLocations()).not.toHaveProperty(date);
    });

    it('re-sync clears a day whose tombstone was already pruned', async () => {
      await mirroredFromPeer();
      rmSync(store.recordDir(date), { recursive: true });

      await journal.resyncAllToObsidian();

      expect(existsSync(notePath())).toBe(false);
      expect(storedLocations()).not.toHaveProperty(date);
    });

    it('never takes an unreadable entry for a deleted day', async () => {
      await mirroredFromPeer();
      const before = read();
      writeFileSync(store.recordPath(date), '{ truncated');

      await listener({ records: [{ type: 'journals', id: date }] });
      await journal.resyncAllToObsidian();

      expect(read()).toBe(before);
      expect(storedLocations()).toHaveProperty(date);
      rmSync(store.recordDir(date), { recursive: true });
    });

    it('keeps the location of a note it cannot read, and removes it on a later run', async () => {
      await mirroredFromPeer();
      vi.mocked(readIfMaterialized).mockRejectedValueOnce(Object.assign(new Error('evicted'), { code: ICLOUD_NOT_MATERIALIZED }));

      await fromPeer('delete');
      expect(existsSync(notePath())).toBe(true);
      expect(storedLocations()).toHaveProperty(date);

      await journal.resyncAllToObsidian();
      expect(existsSync(notePath())).toBe(false);
      expect(storedLocations()).not.toHaveProperty(date);
    });

    it('leaves a note from before the marked region as it is', async () => {
      await mirroredFromPeer();
      const old = `${header(date)}\nFrom the peer\nadded in Obsidian\n`;
      write(old);

      await fromPeer('delete');

      expect(read()).toBe(old);
    });
  });
});
