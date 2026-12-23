import { afterAll, describe, it, expect, vi } from 'vitest';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import { createTelegramBridge, parseTelegramApiCredential, splitTelegramRows, telegramConnectionError, telegramPairingError } from './telegram.js';

const mocks = vi.hoisted(() => ({
  client: null, getAccount: vi.fn(), recordEvents: vi.fn(async events => ({ recorded: events.length, skipped: 0 })),
  deleteByKey: vi.fn(async () => ({ deleted: 1 })),
}));
vi.mock('../../lib/fileUtils.js', async original => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS, messages: join(lazyTempDataRoot('telegram-bridge-'), 'messages') } };
});
vi.mock('../messageAccounts.js', () => ({
  getAccount: mocks.getAccount, listAccounts: async () => [], updateSyncStatus: async () => {}, updateBridgeState: async () => {},
}));
vi.mock('./sessions.js', () => ({
  readBridgeSession: async () => ({ type: 'telegram', apiId: 1, apiHash: 'h', session: 'stored' }),
  writeBridgeSession: async () => {}, deleteBridgeSession: async () => {},
}));
vi.mock('../optionalRuntimes/npmRuntime.js', async original => ({ ...await original(), isOptionalNpmRuntimeReady: async () => true }));
vi.mock('../humanActivity.js', async original => ({
  ...await original(), recordEvents: mocks.recordEvents, deleteEventsByDedupeKey: mocks.deleteByKey,
}));
vi.mock('../tribe.js', () => ({ autoLogTouchpoints: async () => ({ created: 0, matched: 0 }) }));
vi.mock('../userTimezone.js', () => ({ getUserTimezone: async () => 'UTC' }));

vi.mock('./bridgeSdk.js', () => ({
  loadBridgeSdk: vi.fn(async () => ({
    MemoryStorage: class MemoryStorage {},
    TelegramClient: class TelegramClient {
      constructor() { if (mocks.client) return mocks.client; }
      async destroy() {}
    },
  })),
}));

const rpc = text => Object.assign(new Error(text), { text });
const chat = { id: 42, type: 'user', displayName: 'Friend', username: 'friend' };
const group = { id: -1001, type: 'chat', title: 'Book club', displayName: 'Book club' };

function fakeClient() {
  const listeners = new Set();
  return {
    listeners,
    onNewMessage: { add: fn => listeners.add(fn), remove: fn => listeners.delete(fn) },
    connect: vi.fn(async () => {}),
    sendCode: vi.fn(async () => ({ phoneCodeHash: 'hash' })),
    signIn: vi.fn(async () => { throw rpc('SESSION_PASSWORD_NEEDED'); }),
    checkPassword: vi.fn(async () => ({ id: 1, displayName: 'Example Person', username: 'example' })),
    exportSession: vi.fn(async () => 'session'),
    importSession: vi.fn(async () => {}),
    getMe: vi.fn(async () => ({ id: 1, displayName: 'Example Person' })),
    startUpdatesLoop: vi.fn(async () => {}),
    async *iterDialogs() {
      yield { peer: chat, isArchived: false };
      yield { peer: group, isArchived: true };
    },
    getHistory: vi.fn(async () => [
      { id: 2, chat, sender: chat, text: 'hello', date: new Date('2026-12-01T10:00:00Z') },
      { id: 3, chat, sender: { displayName: 'Example Person' }, isOutgoing: true, text: 'hi', date: new Date('2026-12-01T10:01:00Z') },
      { id: 4, chat, isService: true, text: 'joined' },
      { id: 5, chat, sender: chat, text: '', media: { type: 'photo' }, date: new Date('2026-12-01T10:02:00Z') },
    ]),
    resolvePeer: vi.fn(async () => { throw new Error('not cached'); }),
    sendText: vi.fn(async () => ({ id: 9 })),
    logOut: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
  };
}

describe('Telegram bridge adapter', () => {
  it('parses the API credential strictly', () => {
    expect(parseTelegramApiCredential(' 12345 : 0123456789ABCDEF0123456789abcdef ')).toEqual({ apiId: 12345, apiHash: '0123456789abcdef0123456789abcdef' });
    for (const bad of [undefined, '', '12345', 'abc:0123456789abcdef0123456789abcdef', '12345:short']) expect(parseTelegramApiCredential(bad)).toBeNull();
  });

  it('walks phone, code and two-step password, then resumes from the exported session', async () => {
    const client = fakeClient();
    const onMessage = vi.fn();
    const bridge = await createTelegramBridge({ label: 'test', apiId: 1, apiHash: 'h', onMessage, createClient: () => client });
    expect(await bridge.beginPairing({ phone: '+15551234567' })).toEqual({ step: 'code' });
    expect(await bridge.submitCode({ code: '12345' })).toEqual({ step: 'password' });
    expect(client.signIn).toHaveBeenCalledWith({ phone: '+15551234567', phoneCodeHash: 'hash', phoneCode: '12345' });
    expect(await bridge.submitPassword({ password: 'pw' })).toEqual({ step: 'done', loginKey: '1', identity: { name: 'Example Person', handle: '@example' } });
    expect(await bridge.exportSession()).toBe('session');

    await bridge.connect('stored');
    expect(client.importSession).toHaveBeenCalledWith('stored', true);
    expect(client.startUpdatesLoop).toHaveBeenCalled();
    for (const listener of client.listeners) listener({ id: 6, chat, sender: chat, text: 'live', date: new Date() });
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ externalId: 'telegram:42:6', threadId: 'telegram:42', bodyText: 'live' }), { sent: false });
    await bridge.destroy();
    expect(client.listeners.size).toBe(0);
  });

  it('maps recent chats into inbox and sent rows, skipping archived dialogs and service messages', async () => {
    const client = fakeClient();
    const bridge = await createTelegramBridge({ label: 'test', apiId: 1, apiHash: 'h', createClient: () => client });
    const { inbox, sent } = await bridge.fetchRecent();
    expect(client.getHistory).toHaveBeenCalledTimes(1);
    expect(inbox.map(row => [row.externalId, row.bodyText, row.subject, row.from.handle])).toEqual([
      ['telegram:42:2', 'hello', 'Friend', '@friend'],
      ['telegram:42:5', '[Photo]', 'Friend', '@friend'],
    ]);
    expect(sent).toEqual([expect.objectContaining({ externalId: 'telegram:42:3', labels: ['SENT'], chatType: 'direct' })]);
    expect(splitTelegramRows([{ id: 1, chat: group, sender: chat, text: 'x', date: new Date() }]).inbox[0].chatType).toBe('group');
  });

  it('loads dialogs before giving up on a chat id, then sends a reply', async () => {
    const client = fakeClient();
    const bridge = await createTelegramBridge({ label: 'test', apiId: 1, apiHash: 'h', createClient: () => client });
    expect(await bridge.resolveChat('42')).toBe(true);
    expect(await bridge.resolveChat('77')).toBe(false);
    expect(await bridge.resolveChat('not-a-number')).toBe(false);
    expect(await bridge.sendText({ chatId: '42', text: 'ok', replyToId: '2' })).toEqual({ externalId: 'telegram:42:9' });
    expect(client.sendText).toHaveBeenCalledWith(42, 'ok', { replyTo: 2 });
  });

  it('explains login and connection failures without quoting provider text', () => {
    expect(telegramPairingError(rpc('PHONE_CODE_INVALID'))).toMatch(/login code is not right/);
    expect(telegramPairingError(rpc('FLOOD_WAIT_30'))).toMatch(/wait 30 seconds/);
    expect(telegramPairingError(rpc('SOMETHING +15551234567'))).toBe('Telegram login failed. Try again.');
    expect(telegramConnectionError(rpc('AUTH_KEY_UNREGISTERED'))).toMatch(/Unpair and pair again/);
    expect(telegramConnectionError(new Error('ECONNRESET'))).toMatch(/retry/);
  });
});

describe('disappearing Telegram messages', () => {
  const date = new Date('2026-12-01T10:00:00Z');
  const expiring = [
    { id: 11, chat, sender: chat, text: 'timer', ttlPeriod: 3600, date },
    { id: 12, chat, sender: chat, text: '', media: { type: 'photo', ttlSeconds: 10 }, date },
    { id: 13, chat, isOutgoing: true, text: 'file', media: { type: 'document' }, raw: { media: { ttlSeconds: 10 } }, date },
  ];
  const account = { id: '00000000-0000-4000-a000-000000000007', type: 'telegram', isBridge: true, enabled: true, bridge: { paired: true } };
  afterAll(async () => {
    const { __resetBridgeManager } = await import('./bridgeManager.js');
    __resetBridgeManager();
    mocks.client = null;
    cleanupTempDataRoots();
  });

  it('stores none on backfill or live, and drops a copy stored earlier', async () => {
    const client = fakeClient();
    mocks.client = client;
    mocks.getAccount.mockResolvedValue(account);
    const ordinary = { id: 10, chat, sender: chat, text: 'keep', date };
    const { syncAccount, ingestLiveMessages, getMessage } = await import('../messageSync.js');

    // A copy an earlier version cached for message 11.
    const earlier = splitTelegramRows([{ id: 11, chat, sender: chat, text: 'timer', date }]).inbox[0];
    await ingestLiveMessages(account.id, { messages: [earlier] });
    mocks.recordEvents.mockClear();

    client.getHistory.mockResolvedValue([ordinary, ...expiring]);
    await expect(syncAccount(account.id)).resolves.toMatchObject({ status: 'success', total: 1 });
    expect(await getMessage(account.id, earlier.id)).toBeNull();
    expect(mocks.deleteByKey).toHaveBeenCalledWith('telegram',
      [11, 12, 13].map(id => `msg:${account.id}:telegram:42:${id}`));

    for (const listener of client.listeners) for (const message of expiring) listener(message);
    for (const listener of client.listeners) listener({ ...ordinary, id: 14 });
    await vi.waitFor(() => expect(mocks.recordEvents.mock.calls.flatMap(([events]) => events.map(event => event.metadata.externalId)))
      .toContain('telegram:42:14'));
    const recorded = mocks.recordEvents.mock.calls.flatMap(([events]) => events.map(event => event.metadata.externalId));
    expect(new Set(recorded)).toEqual(new Set(['telegram:42:10', 'telegram:42:14']));
  });
});

it('requests the Telegram SDK only when constructing a real bridge', async () => {
  const { loadBridgeSdk } = await import('./bridgeSdk.js');
  expect(loadBridgeSdk).not.toHaveBeenCalled();
  const bridge = await createTelegramBridge({ label: 'offline', apiId: 1, apiHash: '0123456789abcdef0123456789abcdef' });
  expect(loadBridgeSdk).toHaveBeenCalledExactlyOnceWith('telegram');
  await bridge.destroy();
});
