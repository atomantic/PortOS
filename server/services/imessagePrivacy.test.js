import { beforeEach, afterEach, afterAll, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cleanupTempDataRoots, createTempDataRoot, lazyTempDataRoot } from '../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  root: '',
  deleteEvents: vi.fn(),
  deleteAutoTouchpoints: vi.fn(),
  query: vi.fn(),
  lockEntries: [],
  getAccount: vi.fn(), listAccounts: vi.fn(), syncBridgeAccount: vi.fn(),
}));
// Real serialization, plus a record of every entry so a mutation that stops
// taking the lock fails deterministically (a negative timing proof would not).
vi.mock('../lib/createKeyCachedQueue.js', async (original) => {
  const { createKeyCachedQueue } = await original();
  return {
    createKeyCachedQueue: () => {
      const queue = createKeyCachedQueue();
      return (key, work) => { mocks.lockEntries.push(key); return queue(key, work); };
    },
  };
});
vi.mock('../lib/fileUtils.js', async original => {
  const actual = await original();
  return { ...actual, dataPath: (...parts) => join(mocks.root, ...parts),
    PATHS: { ...actual.PATHS, messages: join(lazyTempDataRoot('imessage-bridge-cache-'), 'messages') } };
});
vi.mock('../lib/db.js', () => ({
  ensureSchema: vi.fn(),
  withTransaction: async (work) => work({ query: mocks.query }),
}));
vi.mock('./humanActivity.js', () => ({ deleteEvents: mocks.deleteEvents, listConversations: vi.fn() }));
vi.mock('./tribe.js', () => ({ deleteAutoTouchpoints: mocks.deleteAutoTouchpoints }));
vi.mock('./messageAccounts.js', () => ({
  getAccount: mocks.getAccount, listAccounts: mocks.listAccounts, updateSyncStatus: async () => {},
}));
vi.mock('./messageBridges/bridgeManager.js', () => ({ syncBridgeAccount: mocks.syncBridgeAccount }));
vi.mock('./imessageSync.js', () => ({ getStatus: vi.fn() }));

import { setBlocklist, addToBlocklist, removeFromBlocklist, readBlocklist, purgeConversation, deleteEvent, encodeChatKey } from './imessageManage.js';
import { deleteCache, getMessage, ingestLiveMessages, syncAccount } from './messageSync.js';
import { withImessagePrivacyLock } from './imessagePrivacy.js';

const file = () => join(mocks.root, 'imessage-blocklist.json');
const BRIDGE_ACCOUNT = { id: '00000000-0000-4000-a000-000000000002', type: 'imessage', enabled: true };
const BRIDGE_CHAT = 'iMessage;-;block@example.com';

beforeEach(() => {
  mocks.root = createTempDataRoot('imessage-privacy-');
  mocks.lockEntries.length = 0;
  mocks.getAccount.mockReset().mockResolvedValue(null);
  mocks.listAccounts.mockReset().mockResolvedValue([]);
  mocks.syncBridgeAccount.mockReset();
  mocks.deleteEvents.mockResolvedValue({ deleted: 0 });
  mocks.deleteAutoTouchpoints.mockResolvedValue({ touchpoints: 0, auditRows: 0 });
  mocks.query.mockResolvedValue({ rows: [] });
});
afterAll(cleanupTempDataRoots);
afterEach(async () => { await deleteCache(BRIDGE_ACCOUNT.id); rmSync(mocks.root, { recursive: true, force: true }); vi.clearAllMocks(); });

describe('unreadable blocklist fails closed on every read and mutation', () => {
  const corrupt = [
    ['malformed JSON', '{truncated'],
    ['empty file', ''],
    ['non-array handles', JSON.stringify({ handles: 'not-an-array' })],
    ['non-string handle entries', JSON.stringify({ handles: [42] })],
  ];
  for (const [label, bytes] of corrupt) {
    it(`${label}: readBlocklist and all writers refuse and leave the bytes untouched`, async () => {
      writeFileSync(file(), bytes);
      const refused = { code: 'UNREADABLE_STORE' };
      await expect(readBlocklist()).rejects.toMatchObject(refused);
      await expect(setBlocklist(['spam@example.com'])).rejects.toMatchObject(refused);
      await expect(addToBlocklist(['spam@example.com'], { purgeExisting: true })).rejects.toMatchObject(refused);
      await expect(removeFromBlocklist('spam@example.com')).rejects.toMatchObject(refused);
      expect(readFileSync(file(), 'utf8')).toBe(bytes);
      expect(mocks.query).not.toHaveBeenCalled();
    });
  }

  it('an absent file is a legitimate empty list, and a repaired file is accepted again', async () => {
    expect(await readBlocklist()).toMatchObject({ handles: [] });
    writeFileSync(file(), '{truncated');
    await expect(readBlocklist()).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    writeFileSync(file(), JSON.stringify({ handles: ['Spam@Example.com'] }));
    expect((await readBlocklist()).handles).toEqual(['spam@example.com']);
  });
});

describe('privacy mutations serialize', () => {
  it('concurrent add/remove/set calls do not drop each other\'s updates', async () => {
    await setBlocklist(['gone@example.com']);
    await Promise.all([
      addToBlocklist(['a@example.com']),
      addToBlocklist(['+1 555 123 4567']),
      removeFromBlocklist('gone@example.com'),
      addToBlocklist(['b@example.com']),
    ]);
    expect((await readBlocklist()).handles).toEqual(['+15551234567', 'a@example.com', 'b@example.com']);
  });

  it('every blocklist/purge/delete mutation takes the shared privacy lock; plain reads do not', async () => {
    await readBlocklist();
    expect(mocks.lockEntries).toEqual([]);
    const mutations = [
      () => setBlocklist(['a@example.com']),
      () => addToBlocklist(['b@example.com']),
      () => removeFromBlocklist('b@example.com'),
      () => purgeConversation(encodeChatKey('chat-1')),
      () => deleteEvent('event-1'),
    ];
    for (const mutate of mutations) {
      mocks.lockEntries.length = 0;
      await mutate();
      expect(mocks.lockEntries).toEqual(['imessage']);
    }
  });

  it('purgeConversation runs only after an in-flight lock holder (e.g. a sync pass) finishes', async () => {
    const order = [];
    const { promise: gate, resolve: release } = Promise.withResolvers();
    mocks.deleteEvents.mockImplementation(async () => { order.push('purge'); return { deleted: 0 }; });
    const sync = withImessagePrivacyLock(async () => { await gate; order.push('sync-done'); });
    const purge = purgeConversation(encodeChatKey('chat-1'));
    release();
    await Promise.all([sync, purge]);
    expect(order).toEqual(['sync-done', 'purge']);
    expect(mocks.deleteEvents).toHaveBeenCalledWith({ source: 'imessage', chatGuid: 'chat-1', client: { query: mocks.query } });
    expect(mocks.deleteAutoTouchpoints).toHaveBeenCalledWith({ dedupePrefix: 'imsg:chat-1:', client: { query: mocks.query } });
  });
});

it.skipIf(process.platform === 'win32')('writes the iMessage blocklist with owner-only permissions, including upgrades', async () => {
  await setBlocklist(['blocked@example.com']);
  expect(statSync(file()).mode & 0o777).toBe(0o600);
  chmodSync(file(), 0o644);
  await addToBlocklist(['other@example.com']);
  expect(statSync(file()).mode & 0o777).toBe(0o600);
});

it('purges handle cache rows when an in-flight inbox read finishes, then refuses later deliveries', async () => {
  mocks.getAccount.mockResolvedValue(BRIDGE_ACCOUNT);
  mocks.listAccounts.mockResolvedValue([BRIDGE_ACCOUNT]);
  // Seed installed-format rows, including one without an explicit sender handle.
  const legacy = {
    id: 'old-row', externalId: 'imsg:old-row', chatId: BRIDGE_CHAT,
    from: { name: 'Example Contact', email: '' }, bodyText: 'Original private text',
  };
  const late = {
    id: 'late-row', externalId: 'imsg:late-row', chatId: BRIDGE_CHAT,
    from: { handle: 'BLOCK@example.com' }, bodyText: 'Delayed private text',
  };
  const other = {
    id: 'other-row', externalId: 'imsg:other-row', chatId: 'iMessage;-;keep@example.com',
    from: { handle: 'keep@example.com' }, bodyText: 'Keep this row',
  };
  mocks.syncBridgeAccount.mockResolvedValueOnce({ status: 'success', messages: [legacy, other] });
  await expect(syncAccount(BRIDGE_ACCOUNT.id)).resolves.toMatchObject({ newMessages: 2 });
  expect(await getMessage(BRIDGE_ACCOUNT.id, legacy.id)).toMatchObject({ bodyText: legacy.bodyText });

  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  mocks.syncBridgeAccount.mockImplementationOnce(async () => {
    started.resolve();
    return finish.promise;
  });
  const syncing = syncAccount(BRIDGE_ACCOUNT.id);
  await started.promise;
  const blocking = addToBlocklist(['block@example.com'], { purgeExisting: true });
  expect((await readBlocklist()).handles).toEqual([]);
  finish.resolve({ status: 'success', messages: [late] });
  await expect(syncing).resolves.toMatchObject({ newMessages: 1 });
  await expect(blocking).resolves.toMatchObject({ added: ['block@example.com'] });
  expect(await getMessage(BRIDGE_ACCOUNT.id, legacy.id)).toBeNull();
  expect(await getMessage(BRIDGE_ACCOUNT.id, late.id)).toBeNull();
  expect(await getMessage(BRIDGE_ACCOUNT.id, other.id)).toMatchObject({ bodyText: other.bodyText });

  mocks.syncBridgeAccount.mockResolvedValue({ status: 'success', messages: [late] });
  await expect(syncAccount(BRIDGE_ACCOUNT.id)).resolves.toMatchObject({ newMessages: 0 });
  await expect(ingestLiveMessages(BRIDGE_ACCOUNT.id, { messages: [late] })).resolves.toEqual({ added: 0 });
  expect(await getMessage(BRIDGE_ACCOUNT.id, late.id)).toBeNull();

  await purgeConversation(encodeChatKey(other.chatId));
  expect(await getMessage(BRIDGE_ACCOUNT.id, other.id)).toBeNull();
});
