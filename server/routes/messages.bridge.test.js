import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { telegramSdkFixture, whatsappSdkFixture } from '../test/helpers/bridgeSdkFixtures.js';
import { DatabaseSync } from 'node:sqlite';
import express from '../lib/http/index.js';
import { pinPlatform, request } from '../lib/testHelper.js';
import { SLACK_USER_SCOPES } from '../services/messageBridges/slackApi.js';
import { computeEffectiveExcludes } from '../services/backup/excludes.js';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

// A Telegram account paired, synced, replied to and deleted through the real Messages routes, account
// store, bridge manager, encrypted session store, cache and sender. Only the network client is faked.
const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'message-bridge-routes-'));
const API_HASH = '0123456789abcdef0123456789abcdef';
const SESSION = 'example-exported-session-string';
const PASSWORD = 'example-two-step-password';
const SLACK_CLIENT_SECRET = 'b'.repeat(32);
const SLACK_APP_TOKEN = ['xapp', 'fixture-app-token'].join('-');
const SLACK_USER_TOKEN = ['xoxp', 'fixture-user-token'].join('-');
const SLACK_ORIGIN = 'https://127.0.0.1:5555';

vi.hoisted(() => { process.env.PRIVACY_VAULT_KEY = 'a'.repeat(64); });

vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: TEST_DATA_ROOT, overrides: { dataPath: (...segments) => join(TEST_DATA_ROOT, ...segments) },
}));
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: TEST_DATA_ROOT }));
vi.mock('../services/humanActivity.js', async (importOriginal) => ({
  ...await importOriginal(),
  deleteEvents: vi.fn().mockResolvedValue({ deleted: 0 }),
  messageActivityCandidates: vi.fn().mockReturnValue([]),
  recordEvents: vi.fn().mockResolvedValue({ recorded: 0, skipped: 0 }),
}));
vi.mock('../services/tribe.js', () => ({
  deleteAutoTouchpoints: vi.fn().mockResolvedValue({ touchpoints: 0, auditRows: 0 }),
  autoLogTouchpoints: vi.fn().mockResolvedValue({ created: 0, matched: 0 }),
}));
vi.mock('../services/userTimezone.js', () => ({ getUserTimezone: vi.fn().mockResolvedValue('UTC') }));
vi.mock('../services/settings.js', async () => ({
  getSettings: vi.fn(async () => ({
    secrets: {
      telegramUser: { apiKey: `12345:${API_HASH}` },
      slack: { apps: JSON.stringify([{ name: 'default', clientId: '100.200', clientSecret: SLACK_CLIENT_SECRET }]) },
    },
  })),
  settingsEvents: new (await import('node:events')).EventEmitter(),
}));
vi.mock('../services/auth.js', async () => {
  const { extractToken, extractTokens } = await import('../../lib/portosAuthCore.js');
  const verifySession = vi.fn(async token => ['example-operator-session', 'example-agent-session'].includes(token));
  return {
    extractToken,
    isAuthEnabled: vi.fn().mockResolvedValue(false),
    verifySession,
    verifyRequestSession: async (req) => {
      for (const token of extractTokens(req)) if (await verifySession(token)) return token;
      return null;
    },
    verifyPassword: vi.fn(async () => false),
  };
});

const osascript = vi.hoisted(() => vi.fn());
vi.mock('../lib/childProcess.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    execFile: (...args) => args[0] === '/usr/bin/osascript' ? osascript(...args) : actual.execFile(...args),
  };
});

const tl = telegramSdkFixture.tl;
const whatsapp = vi.hoisted(() => ({ sockets: [], numbers: [] }));
async function fixtureWhatsappSdk() {
  const { EventEmitter } = await import('node:events');
  return { ...whatsappSdkFixture, makeWASocket: vi.fn(({ auth, logger }) => {
    expect(logger.level).toBe('silent');
    const ev = new EventEmitter();
    const socket = {
      auth, ev, end: vi.fn(), logout: vi.fn(), sendMessage: vi.fn(),
      connect: async () => {
        if (!auth.creds.me) {
          ev.emit('connection.update', { qr: 'example-local-pairing-code' });
          const number = whatsapp.numbers.shift();
          await new Promise(resolve => { socket.scan = resolve; });
          ev.emit('creds.update', { me: { id: number + ':1@s.whatsapp.net' } });
        }
        ev.emit('connection.update', { connection: 'open' });
      },
    };
    whatsapp.sockets.push(socket);
    return socket;
  }) };
}

const signal = vi.hoisted(() => ({ channels: [], accounts: [], pending: [], calls: [], send: vi.fn() }));
const SIGNAL_URI = 'sgnl://linkdevice?uuid=example&pub_key=example';
vi.mock('../services/messageBridges/signalDaemon.js', async () => {
  const { openSignalRpc } = await import('../services/messageBridges/signalRpc.js');
  return {
    stopSignalDaemon: vi.fn(async () => {}),
    connectSignalRpc: vi.fn(options => openSignalRpc('/example-signal-rpc.sock', options)),
  };
});
vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal();
  const { EventEmitter } = await import('node:events');
  return {
    ...actual,
    createConnection(options) {
      if (options.path !== '/example-signal-rpc.sock') return actual.createConnection(options);
      const socket = new EventEmitter();
      socket.destroyed = false;
      socket.writable = true;
      socket.setEncoding = vi.fn();
      socket.destroy = () => {
        if (socket.destroyed) return;
        socket.destroyed = true;
        setImmediate(() => socket.emit('close'));
      };
      const frame = data => socket.emit('data', JSON.stringify(data) + '\n');
      const handle = (method, params) => {
        switch (method) {
          case 'startLink': return { deviceLinkUri: SIGNAL_URI };
          case 'finishLink': {
            const number = signal.pending.shift();
            if (!signal.accounts.some(account => account.number === number)) signal.accounts.push({ number });
            return { number };
          }
          case 'listAccounts': return signal.accounts;
          case 'subscribeReceive': return 0;
          case 'send': return signal.send(socket);
          case 'unregister':
            signal.accounts = signal.accounts.filter(item => item.number !== params.account);
            return {};
          case 'deleteLocalAccountData': return {};
          default: throw new Error('Unexpected Signal RPC');
        }
      };
      socket.write = (line) => {
        const { id, method, params } = JSON.parse(line);
        signal.calls.push({ method, params });
        if (method === 'finishLink' && signal.refuseDuplicate) {
          setImmediate(() => frame({ id, error: { message: 'The user +15551234567 already exists\nDelete "/example/signal-data" before trying again.' } }));
          return;
        }
        const result = handle(method, params);
        if (result !== undefined) setImmediate(() => frame({ id, result }));
      };
      signal.channels.push({ socket, onReceive: result => frame({ method: 'receive', params: { result } }) });
      setImmediate(() => socket.emit('connect'));
      return socket;
    },
  };
});

const fake = vi.hoisted(() => ({ clients: [], send: vi.fn() }));
function fixtureTelegramSdk() { return { ...telegramSdkFixture,
  TelegramClient: function (options) {
    const peer = { id: 42, type: 'user', displayName: 'Friend' };
    const makeMessage = (id, text, date, isOutgoing = false) => ({
      id, chat: peer, sender: isOutgoing ? { displayName: 'Example Person' } : peer, text, date: new Date(date), isOutgoing,
    });
    const me = { id: 123 + fake.clients.length, displayName: 'Example Person', username: 'example' };
    const client = {
      ...options,
      connect: vi.fn(async () => {}),
      sendCode: vi.fn(async () => ({ phoneCodeHash: 'example-phone-code-hash' })),
      signIn: vi.fn(async ({ phoneCode }) => {
        if (phoneCode !== '12345') throw new tl.RpcError(400, 'PHONE_CODE_INVALID');
        throw new tl.RpcError(401, 'SESSION_PASSWORD_NEEDED');
      }),
      checkPassword: vi.fn(async (password) => {
        if (password !== PASSWORD) throw new tl.RpcError(400, 'PASSWORD_HASH_INVALID');
        return me;
      }),
      exportSession: vi.fn(async () => me.id === 123 ? SESSION : `${SESSION}:${me.id}`),
      importSession: vi.fn(async (session) => {
        client.importedSession = session;
        me.id = session === SESSION ? 123 : Number(session.split(':').at(-1));
      }),
      getMe: vi.fn(async () => me),
      onNewMessage: {
        add: handler => { client.onMessage = handler; },
        remove: vi.fn(),
      },
      startUpdatesLoop: vi.fn(async () => {}),
      async *iterDialogs() { yield { peer }; },
      getHistory: vi.fn(async () => [
        makeMessage(7, 'hello there', '2026-12-01T10:00:00Z'),
        makeMessage(8, 'hi', '2026-12-01T10:01:00Z', true),
      ]),
      resolvePeer: vi.fn(async (chatId) => {
        if (chatId === 43) return { ...peer, id: 43, displayName: 'New chat' };
        if (chatId !== peer.id) throw new Error('Unexpected Telegram peer');
        return peer;
      }),
      sendText: fake.send,
      logOut: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    };
    fake.clients.push(client);
    return client;
  },
}; }
vi.mock('../services/messageBridges/bridgeSdk.js', () => ({
  loadBridgeSdk: async type => type === 'whatsapp' ? fixtureWhatsappSdk() : fixtureTelegramSdk(),
}));

const { errorMiddleware, errorEvents } = await import('../lib/errorHandler.js');
// Refused requests publish on errorEvents; an `error` event with no listener would throw.
const observeError = () => {};
errorEvents.on('error', observeError);
const { authGate, hostControlRouteGate } = await import('../services/authGate.js');
const { isAuthEnabled } = await import('../services/auth.js');
const { default: messagesRoutes } = await import('./messages.js');
const { __resetBridgeManager, __setBridgeIo, startMessageBridges, stopMessageBridges } = await import('../services/messageBridges/bridgeManager.js');

// Operator broadcasts and error events both land here; the suite asserts state through HTTP, not events.
const permissiveIo = () => {
  const emit = vi.fn();
  return { emit, to: () => ({ emit }) };
};

const createApp = (io = permissiveIo(), { remote = false } = {}) => {
  const app = express();
  app.set('io', io);
  app.use(express.json());
  if (remote) app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.10' });
    next();
  });
  app.use(authGate, hostControlRouteGate);
  app.use('/api/messages', messagesRoutes);
  app.use(errorMiddleware);
  return { app, io };
};

async function approvedDraft(app, payload) {
  const created = await request(app).post('/api/messages/drafts').send({ body: 'Example reply', ...payload });
  expect(created.status).toBe(201);
  const path = `/api/messages/drafts/${created.body.id}`;
  expect((await request(app).post(`${path}/approve`).send({ chatId: created.body.destination.chatId })).status).toBe(200);
  return { id: created.body.id, path, chatId: created.body.destination.chatId };
}

async function expectEditableRefusal(app, path, response, { status, code, error }) {
  expect(response.status).toBe(status);
  expect(response.body).toMatchObject({ code, error });
  expect((await request(app).post(`${path}/send`)).status).toBe(409);
  const edited = await request(app).put(path).send({ body: 'Edited reply' });
  expect(edited.body.status).toBe('failed');
  expect((await request(app).post(`${path}/approve`).send({ chatId: edited.body.destination.chatId })).body.status).toBe('approved');
}

async function expectUnknownDelivery(app, accountId, path, response, transport) {
  expect(response.status).toBe(502);
  expect(response.body).toMatchObject({ code: 'DELIVERY_UNKNOWN', error: expect.stringContaining(`Open the chat in ${transport}`) });
  expect((await request(app).put(path).send({ body: 'Edited reply' })).status).toBe(409);
  expect((await request(app).post(`${path}/approve`)).status).toBe(409);
  expect((await request(app).post(`${path}/send`)).status).toBe(409);
  const drafts = await request(app).get(`/api/messages/drafts?accountId=${accountId}`);
  const draft = drafts.body.find(item => path.endsWith(item.id));
  expect(draft.status).toBe('delivery_unknown');
  expect((await request(app).post(`${path}/reconcile`).send({ attemptId: draft.sendAttemptId, outcome: 'not_sent' })).status).toBe(200);
}

async function expectLengthRefusal(app, { accountId, id, path, limit, count }) {
  const response = await request(app).post(`${path}/send`);
  expect(response.status).toBe(400);
  expect(response.body).toMatchObject({ code: 'BRIDGE_TEXT_TOO_LONG', error: expect.stringContaining(`allows up to ${limit} characters. This draft has ${count}.`) });
  const drafts = await request(app).get(`/api/messages/drafts?accountId=${accountId}`);
  expect(drafts.body.find(draft => draft.id === id)).toMatchObject({ status: 'approved', sendAttempts: [] });
}

const sessionsDir = join(TEST_DATA_ROOT, 'messages', 'sessions');
const accountsFile = () => readFileSync(join(TEST_DATA_ROOT, 'messages', 'accounts.json'), 'utf8');

// Released identities are fixtures, so a mapper that changes its keys cannot update both sides.
function seedReleasedInbox(accountId, messages) {
  const dir = join(TEST_DATA_ROOT, 'messages', 'cache');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${accountId}.json`), JSON.stringify({ syncCursor: null, messages }));
}

async function seedReleasedActivity(timeline, touchpoints) {
  const { recordEvents } = await import('../services/humanActivity.js');
  const { autoLogTouchpoints } = await import('../services/tribe.js');
  const events = new Map(timeline.map(([source, key]) => [`${source}:${key}`, 0]));
  const touches = new Map(touchpoints.map(([source, key]) => [`${source}:${key}`, 0]));
  const record = (store, candidates) => {
    let created = 0;
    for (const { source, dedupeKey } of candidates) {
      const key = `${source}:${dedupeKey}`;
      if (!store.has(key)) created += 1;
      store.set(key, (store.get(key) || 0) + 1);
    }
    return created;
  };
  recordEvents.mockImplementation(async candidates => ({ recorded: record(events, candidates), skipped: 0 }));
  autoLogTouchpoints.mockImplementation(async candidates => ({ created: record(touches, candidates), matched: 0 }));
  return {
    events,
    touches,
    restore() {
      recordEvents.mockResolvedValue({ recorded: 0, skipped: 0 });
      autoLogTouchpoints.mockResolvedValue({ created: 0, matched: 0 });
    },
  };
}

afterAll(() => {
  errorEvents.off('error', observeError);
  rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
});

describe('Messages chat bridge routes', () => {
  beforeEach(() => {
    __resetBridgeManager();
    fake.clients.length = 0;
    fake.send.mockReset().mockResolvedValue({ id: 9 });
    signal.send.mockReset().mockReturnValue({ timestamp: 1796122800000 });
    signal.channels.length = 0;
    signal.accounts = [];
    signal.pending = [];
    signal.refuseDuplicate = false;
    signal.calls.length = 0;
    isAuthEnabled.mockResolvedValue(false);
  });

  it('refuses pairing without an operator session when a password is set, before any login starts', async () => {
    const { app } = createApp();
    const created = await request(app).post('/api/messages/accounts').send({ name: 'Home Telegram', type: 'telegram' });
    expect(created.status).toBe(201);
    isAuthEnabled.mockResolvedValue(true);
    const response = await request(app).post(`/api/messages/accounts/${created.body.id}/bridge/pair`).send({ step: 'start', phone: '+15551234567' });
    expect(response.status).toBe(401);
    expect(response.body.code).toBe('AUTH_REQUIRED');
    expect(fake.clients).toHaveLength(0);
  });

  it('pairs two accounts, keeps sessions encrypted and separate, syncs, sends a reply and deletes the login', async () => {
    const io = permissiveIo();
    __setBridgeIo(io);
    const { app } = createApp(io);
    const pair = async (name) => {
      const account = (await request(app).post('/api/messages/accounts').send({ name, type: 'telegram' })).body;
      expect(account).toMatchObject({ isBridge: true, canSend: true, bridgeStatus: { status: 'unpaired' } });
      expect((await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'start', phone: '+1 (555) 123-4567' })).body)
        .toMatchObject({ step: 'code', account: { bridgeStatus: { status: 'pairing' } } });
      const wrongCode = await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'code', code: '99999' });
      expect(wrongCode.status).toBe(400);
      expect(wrongCode.body.error).toMatch(/login code is not right/);
      expect((await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'code', code: '12345' })).body.step).toBe('password');
      const done = await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'password', password: PASSWORD });
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({ step: 'done', identity: { name: 'Example Person' }, account: { bridge: { paired: true }, bridgeStatus: { status: 'connected' } } });
      return account.id;
    };
    const work = await pair('Work Telegram');
    const home = await pair('Home Telegram');

    expect(fake.clients.at(-1).sendCode).toHaveBeenCalledWith({ phone: '+15551234567' });
    expect(fake.clients.at(-1)).toMatchObject({ apiId: 12345, apiHash: API_HASH });
    const files = readdirSync(sessionsDir).sort();
    expect(files).toEqual([`${home}.enc`, `${work}.enc`].sort());
    for (const file of files) {
      const raw = readFileSync(join(sessionsDir, file), 'utf8');
      expect(raw).toMatch(/^v1:/);
      expect(raw).not.toContain(SESSION);
      expect(raw).not.toContain(API_HASH);
    }
    const stored = accountsFile();
    for (const secret of [SESSION, API_HASH, PASSWORD, '12345', '5551234567']) expect(stored).not.toContain(secret);
    const listed = (await request(app).get('/api/messages/accounts')).body;
    expect(JSON.stringify(listed)).not.toContain(SESSION);

    // Pairing finished with a backfill; wait for it, then the inbox shows only incoming rows per account.
    await vi.waitFor(async () => {
      const inbox = (await request(app).get(`/api/messages/inbox?accountId=${work}`)).body;
      expect(inbox.messages.map(m => m.externalId)).toEqual(['telegram:42:7']);
    });

    const oldId = '11111111-1111-4111-8111-111111111111';
    const releasedThread = 'telegram:42';
    seedReleasedInbox(work, [{
      id: oldId, externalId: 'telegram:42:7', providerMessageId: '7', threadId: releasedThread,
      chatId: '42', chatType: 'direct', source: 'telegram', from: { name: 'Friend', email: '' },
      to: [], labels: [], bodyText: 'hello there', subject: 'Friend', date: '2026-12-01T10:00:00.000Z',
    }]);

    // Live message lands in its own account only.
    const liveMessage = { id: 10, chat: { id: 42, type: 'user', displayName: 'Friend' }, sender: { displayName: 'Friend' }, text: 'live', date: new Date('2026-12-01T11:00:00Z') };
    fake.clients[0].onMessage(liveMessage);
    await vi.waitFor(async () => {
      const ids = (await request(app).get(`/api/messages/inbox?accountId=${work}`)).body.messages.map(m => m.externalId);
      expect(ids).toContain('telegram:42:10');
    });
    const homeIds = (await request(app).get(`/api/messages/inbox?accountId=${home}`)).body.messages.map(m => m.externalId);
    expect(homeIds).not.toContain('telegram:42:10');

    // Approval must name the same cached chat that delivery uses.
    const original = (await request(app).get(`/api/messages/inbox?accountId=${work}`)).body.messages.find(m => m.externalId === 'telegram:42:7');
    const data = { accountId: work, replyToMessageId: original.id, threadId: 'telegram:999', body: 'see you soon' };
    const draftsPath = '/api/messages/drafts';
    for (const addressing of [{ to: ['different@example.com'] }, { cc: [] }, { subject: '' }]) {
      const refused = await request(app).post(draftsPath).send({ ...data, ...addressing });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('BRIDGE_DRAFT_ADDRESSING_FORBIDDEN');
    }
    const created = await request(app).post(draftsPath).send(data);
    expect(created.status).toBe(201);
    const draft = created.body;
    const receivedKey = `msg:${work}:telegram:42:7`;
    const sentKey = `msg:${work}:telegram:42:8`;
    const touchKey = `msg:${work}:telegram:42:2026-12-01`;
    const fixture = await seedReleasedActivity([['telegram', receivedKey], ['telegram', sentKey]], [['message', touchKey]]);
    try {
      expect((await request(app).post(`/api/messages/sync/${work}`)).body).toMatchObject({ status: 'success', newMessages: 0 });
      const rows = (await request(app).get(`/api/messages/inbox?accountId=${work}`)).body.messages;
      expect(rows.filter(row => row.externalId === 'telegram:42:7').map(row => row.id)).toEqual([oldId]);
      expect(fixture.events.get(`telegram:${receivedKey}`)).toBe(1);
      expect(fixture.events.get(`telegram:${sentKey}`)).toBe(1);
      expect([...fixture.touches.keys()].filter(key => key.startsWith(`message:msg:${work}:`))).toEqual([`message:${touchKey}`]);
    } finally {
      fixture.restore();
    }
    expect(draft.sendVia).toBe('bridge');
    const path = `${draftsPath}/${draft.id}`;
    const listedDrafts = await request(app).get(`${draftsPath}?accountId=${work}`);
    expect(listedDrafts.body[0].destination).toEqual({
      accountLabel: 'Work Telegram', transport: 'Telegram', chatId: '42', chatName: 'Friend', chatType: 'direct',
    });
    expect((await request(app).put(path).send({ subject: 'Other destination' })).body.code).toBe('BRIDGE_DRAFT_ADDRESSING_FORBIDDEN');
    expect((await request(app).put(path).send({ status: 'approved' })).body.code).toBe('BRIDGE_DESTINATION_NOT_APPROVED');

    // A thread-only Telegram draft needs a cached chat too.
    const other = await request(app).post(draftsPath).send({ accountId: work, threadId: 'telegram:999', body: 'hello' });
    expect(other.body.destination).toEqual({ unresolved: true });
    const unresolved = await request(app).post(`${draftsPath}/${other.body.id}/approve`).send({ chatId: '999' });
    expect(unresolved.status).toBe(409);
    expect(unresolved.body.code).toBe('BRIDGE_DESTINATION_UNRESOLVED');
    const cachedThread = await request(app).post(draftsPath).send({ accountId: work, threadId: 'telegram:42', body: 'hello' });
    expect(cachedThread.body.destination.chatId).toBe('42');

    isAuthEnabled.mockResolvedValue(true);
    const operator = 'Bearer example-operator-session';
    expect((await request(app).post(`${path}/approve`).send({ chatId: '42' })).status).toBe(401);
    expect((await request(app).post(`${path}/approve`).set('Authorization', operator).send({ chatId: '42' })).status).toBe(200);

    // Model a reply target whose chat identity changes when the local cache is refreshed.
    const cachePath = join(TEST_DATA_ROOT, 'messages', 'cache', `${work}.json`);
    const cache = JSON.parse(readFileSync(cachePath, 'utf8'));
    const reply = cache.messages.find(row => row.id === original.id);
    Object.assign(reply, { chatId: '43', threadId: 'telegram:43', subject: 'New chat' });
    writeFileSync(cachePath, JSON.stringify(cache));

    expect((await request(app).post(`${path}/send`)).status).toBe(401);
    const refused = await request(app).post(`${path}/send`).set('Authorization', operator);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('BRIDGE_DESTINATION_NOT_APPROVED');
    expect(fake.send).not.toHaveBeenCalled();
    const stale = await request(app).post(`${path}/approve`).set('Authorization', operator).send({ chatId: '42' });
    expect(stale.body.code).toBe('BRIDGE_DESTINATION_NOT_APPROVED');

    const refreshed = await request(app).get(`${draftsPath}?accountId=${work}`).set('Authorization', operator);
    expect(refreshed.body.find(row => row.id === draft.id)).toMatchObject({
      needsDestinationApproval: true, destination: { chatId: '43', chatName: 'New chat' }
    });
    expect((await request(app).post(`${path}/approve`).set('Authorization', operator).send({ chatId: '43' })).status).toBe(200);
    const sent = await request(app).post(`${path}/send`).set('Authorization', operator);
    expect(sent.status).toBe(200);
    expect(fake.send).toHaveBeenCalledExactlyOnceWith(43, 'see you soon', { replyTo: 7 });
    isAuthEnabled.mockResolvedValue(false);

    // Deleting the account signs the login out and removes only its session.
    expect((await request(app).delete(`/api/messages/accounts/${work}`)).status).toBe(204);
    expect(fake.clients[0].logOut).toHaveBeenCalled();
    expect(existsSync(join(sessionsDir, `${work}.enc`))).toBe(false);
    expect(existsSync(join(sessionsDir, `${home}.enc`))).toBe(true);
  });

  it('keeps Telegram RPC refusals editable and blocks repeat sends after a timeout', async () => {
    const { app } = createApp();
    const account = await request(app).post('/api/messages/accounts').send({ name: 'Example Telegram', type: 'telegram' });
    const accountId = account.body.id;
    const pairing = `/api/messages/accounts/${accountId}/bridge/pair`;
    await request(app).post(pairing).send({ step: 'start', phone: '+15551234567' });
    await request(app).post(pairing).send({ step: 'code', code: '12345' });
    expect((await request(app).post(pairing).send({ step: 'password', password: PASSWORD })).body.step).toBe('done');

    await vi.waitFor(async () => {
      const inbox = await request(app).get(`/api/messages/inbox?accountId=${accountId}`);
      expect(inbox.body.messages).toHaveLength(1);
    });
    const payload = { accountId, threadId: 'telegram:42' };
    const oversized = await approvedDraft(app, { ...payload, body: 'x'.repeat(5_000) });
    await expectLengthRefusal(app, { accountId, ...oversized, limit: '4,096', count: '5,000' });
    expect(fake.send).not.toHaveBeenCalled();

    const revised = await approvedDraft(app, payload);
    const resolving = Promise.withResolvers();
    const resolved = Promise.withResolvers();
    fake.clients[0].resolvePeer.mockImplementationOnce(() => {
      resolving.resolve();
      return resolved.promise;
    });
    const send = request(app).post(`${revised.path}/send`).then(response => response);
    await resolving.promise;
    try {
      const updated = await request(app).put(revised.path).send({ body: 'x'.repeat(5_000) });
      expect(updated.body.status).toBe('draft');
      expect((await request(app).post(`${revised.path}/approve`).send({ chatId: revised.chatId })).status).toBe(200);
    } finally {
      resolved.resolve({ id: 42 });
    }
    const changed = await send;
    expect(changed.status).toBe(400);
    expect(changed.body.code).toBe('BRIDGE_TEXT_TOO_LONG');
    const drafts = await request(app).get(`/api/messages/drafts?accountId=${accountId}`);
    expect(drafts.body.find(draft => draft.id === revised.id)).toMatchObject({ status: 'approved', sendAttempts: [] });
    expect(fake.send).not.toHaveBeenCalled();

    const { path } = await approvedDraft(app, payload);
    fake.send.mockRejectedValueOnce(tl.RpcError.fromTl({ errorCode: 420, errorMessage: 'FLOOD_WAIT_12' }));
    await expectEditableRefusal(app, path, await request(app).post(`${path}/send`), {
      status: 429, code: 'TELEGRAM_RATE_LIMITED', error: 'Telegram asked PortOS to wait 12 seconds before trying again.',
    });

    fake.send.mockRejectedValueOnce(tl.RpcError.fromTl({ errorCode: 500, errorMessage: 'TIMEOUT' }));
    await expectUnknownDelivery(app, accountId, path, await request(app).post(`${path}/send`), 'Telegram');
    expect(fake.send).toHaveBeenCalledTimes(2);
    expect((await request(app).delete(`/api/messages/accounts/${accountId}`)).status).toBe(204);
  });

  describe('local iMessage account', () => {
    const chatDbPath = join(TEST_DATA_ROOT, 'chat-fixture.db');
    const chatGuids = ['iMessage;-;peer@example.com', 'iMessage;+;chat123'];
    let restorePlatform;
    let db;

    function insertMessage({ guid, text, chatId, sent = false, service = 'iMessage' }) {
      const { lastInsertRowid } = db.prepare(`
        INSERT INTO message (guid, date, text, is_from_me, is_sent, service, handle_id)
        VALUES (?, 1, ?, ?, ?, ?, 1)
      `).run(guid, text, Number(sent), Number(sent), service);
      if (chatId) db.prepare('INSERT INTO chat_message_join VALUES (?, ?)').run(chatId, lastInsertRowid);
    }

    beforeEach(() => {
      restorePlatform = pinPlatform('darwin');
      osascript.mockReset();
      vi.stubEnv('IMESSAGE_CHAT_DB', chatDbPath);
      db = new DatabaseSync(chatDbPath);
      db.exec(`
        CREATE TABLE chat (guid TEXT, display_name TEXT, chat_identifier TEXT);
        CREATE TABLE handle (id TEXT);
        CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
        CREATE TABLE message (guid TEXT, date INTEGER, text TEXT, attributedBody BLOB, is_from_me INTEGER,
          service TEXT, handle_id INTEGER, associated_message_type INTEGER DEFAULT 0, is_sent INTEGER, error INTEGER);
        INSERT INTO handle (id) VALUES ('peer@example.com');
      `);
      chatGuids.forEach((guid, index) => {
        db.prepare('INSERT INTO chat VALUES (?, ?, ?)').run(guid, `Example chat ${index + 1}`, guid);
        insertMessage({ guid: `incoming-${index}`, text: 'Hello', chatId: index + 1 });
      });
    });

    afterEach(() => {
      db.close();
      rmSync(chatDbPath);
      restorePlatform();
      vi.unstubAllEnvs();
    });

    it('refuses the account off macOS', async () => {
      const restore = pinPlatform('linux');
      try {
        const { app } = createApp();
        const response = await request(app).post('/api/messages/accounts').send({ name: 'Messages', type: 'imessage' });
        expect(response.status).toBe(400);
        expect(response.body.code).toBe('IMESSAGE_MACOS_REQUIRED');
      } finally {
        restore();
      }
    });

    it('sends approved direct and group replies literally, and parks unconfirmed attempts', { timeout: 15_000 }, async () => {
      const { app } = createApp();
      const accountRequest = { name: 'Messages', type: 'imessage' };
      const response = await request(app).post('/api/messages/accounts').send(accountRequest);
      expect(response.status).toBe(201);
      const account = response.body;
      expect(account).toMatchObject({ canSend: true, isBridge: true });
      expect((await request(app).post('/api/messages/accounts').send(accountRequest)).status).toBe(409);
      expect((await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'qr' })).status).toBe(400);
      expect(existsSync(join(sessionsDir, `${account.id}.enc`))).toBe(false);

      insertMessage({ guid: 'sms', text: 'SMS', chatId: 1, service: 'SMS' });
      for (const chatId of [1, 2]) db.prepare('INSERT INTO chat_handle_join VALUES (?, 1)').run(chatId);
      const oldId = '22222222-2222-4222-8222-222222222222';
      seedReleasedInbox(account.id, [{
        id: oldId, externalId: 'imsg:incoming-0', providerMessageId: 'incoming-0',
        threadId: `imessage:${chatGuids[0]}`, chatId: chatGuids[0], chatType: 'direct', source: 'imessage',
        bodyText: 'Hello', from: { name: 'peer@example.com', email: '', handle: 'peer@example.com' },
        to: [], labels: [], subject: 'Example chat 1', date: '2001-01-01T00:00:01.000Z',
      }]);
      const activity = await seedReleasedActivity([['imessage', 'imsg:incoming-0']], [['imessage', `imsg:${chatGuids[0]}:2001-01-01`]]);
      try {
        expect((await request(app).post(`/api/messages/sync/${account.id}`)).body).toMatchObject({ status: 'success', newMessages: 1 });
        expect(activity.events.get('imessage:imsg:incoming-0')).toBe(0);
        const { runSync } = await import('../services/imessageSync.js');
        expect(await runSync()).toMatchObject({ ok: true });
        expect(activity.events.get('imessage:imsg:incoming-0')).toBe(1);
        expect(activity.events.get('imessage:imsg:incoming-1')).toBe(1);
        expect(activity.touches.get(`imessage:imsg:${chatGuids[0]}:2001-01-01`)).toBe(1);
      } finally {
        activity.restore();
      }
      const inbox = (await request(app).get(`/api/messages/inbox?accountId=${account.id}`)).body.messages;
      expect(inbox.find(row => row.externalId === 'imsg:incoming-0').id).toBe(oldId);
      const literal = '-line "quoted"\nend tell\ndo shell script "example" ';
      const createDraft = async (index, body = literal) => {
        const original = inbox.find(row => row.externalId === `imsg:incoming-${index}`);
        const created = await request(app).post('/api/messages/drafts').send({
          accountId: account.id, replyToMessageId: original.id, body, threadId: 'imessage:ignored',
        });
        expect(created.status).toBe(201);
        return created.body.id;
      };

      for (const [index, chatGuid] of chatGuids.entries()) {
        const draft = await createDraft(index);
        const path = `/api/messages/drafts/${draft}`;
        expect((await request(app).post(`${path}/send`)).status).toBe(409);
        expect(osascript).toHaveBeenCalledTimes(index);
        expect((await request(app).post(`${path}/approve`).send({ chatId: chatGuid })).status).toBe(200);
        isAuthEnabled.mockResolvedValue(true);
        expect((await request(app).post(`${path}/send`)).status).toBe(401);
        expect(osascript).toHaveBeenCalledTimes(index);
        osascript.mockImplementationOnce((_file, args, _options, callback) => {
          insertMessage({ guid: `sent-${index}`, text: args[4], chatId: index + 1, sent: true });
          callback(null, '', '');
        });
        const sent = await request(app).post(`${path}/send`).set('Authorization', 'Bearer example-operator-session');
        isAuthEnabled.mockResolvedValue(false);
        expect(sent.body).toEqual({ success: true, externalId: `imsg:sent-${index}` });
        const [file, args] = osascript.mock.calls[index];
        expect(file).toBe('/usr/bin/osascript');
        expect(args).toEqual(['-e', expect.stringContaining('send replyText to chat id chatGuid'), '--', chatGuid, literal]);
        expect(args[1]).not.toContain(literal);
      }

      const unconfirmed = await createDraft(1);
      const path = `/api/messages/drafts/${unconfirmed}`;
      await request(app).post(`${path}/approve`).send({ chatId: chatGuids[1] });
      osascript.mockImplementationOnce((_file, args, _options, callback) => {
        insertMessage({ guid: 'wrong-chat', text: args[4], chatId: 1, sent: true });
        insertMessage({ guid: 'unjoined-sms', text: '', sent: true, service: 'SMS' });
        callback(null, '', '');
      });
      const unknown = await request(app).post(`${path}/send`);
      expect(unknown.status).toBe(502);
      expect(unknown.body).toMatchObject({ code: 'DELIVERY_UNKNOWN', error: expect.stringContaining('Open the chat in Messages') });
      expect((await request(app).post(`${path}/send`)).status).toBe(409);

      const scriptError = await createDraft(0);
      await request(app).post(`/api/messages/drafts/${scriptError}/approve`).send({ chatId: chatGuids[0] });
      osascript.mockImplementationOnce((_file, _args, _options, callback) => callback(new Error('fixture script error')));
      expect((await request(app).post(`/api/messages/drafts/${scriptError}/send`)).body.code).toBe('DELIVERY_UNKNOWN');
      expect(osascript).toHaveBeenCalledTimes(4);
    });
  });

  it('reports installing before connecting while the SDK runtime is not yet ready', async () => {
    const { app, io } = createApp();
    __setBridgeIo(io);
    const account = (await request(app).post('/api/messages/accounts').send({ name: 'Installing Telegram', type: 'telegram' })).body;
    const path = `/api/messages/accounts/${account.id}/bridge/pair`;
    io.emit.mockClear();
    await request(app).post(path).send({ step: 'start', phone: '+15551234567' });
    const statuses = io.emit.mock.calls.filter(([event, payload]) => event === 'messages:bridge:status' && payload.accountId === account.id).map(([, payload]) => payload.status);
    expect(statuses.slice(0, 2)).toEqual(['installing', 'pairing']);
  });

  it('reconnects a paired account from its stored session after a restart', async () => {
    const { app } = createApp();
    const account = (await request(app).post('/api/messages/accounts').send({ name: 'Restart Telegram', type: 'telegram' })).body;
    await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'start', phone: '+15551234567' });
    await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'code', code: '12345' });
    await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'password', password: PASSWORD });

    const stored = JSON.parse(accountsFile());
    expect(stored[account.id].bridge.loginKey).toBe('123');
    delete stored[account.id].bridge.loginKey;
    writeFileSync(join(TEST_DATA_ROOT, 'messages', 'accounts.json'), JSON.stringify(stored));
    __resetBridgeManager();
    fake.clients.length = 0;
    expect((await request(app).get('/api/messages/accounts')).body.find(a => a.id === account.id).bridgeStatus).toEqual({ status: 'disconnected' });
    const reconnected = await request(app).post(`/api/messages/accounts/${account.id}/bridge/connect`);
    expect(reconnected.body).toMatchObject({ bridgeStatus: { status: 'connected' }, bridge: { loginKey: '123' } });
    expect(fake.clients[0].importedSession).toBe(SESSION);
    expect(fake.clients[0]).toMatchObject({ apiId: 12345, apiHash: API_HASH });

    const unpaired = await request(app).post(`/api/messages/accounts/${account.id}/bridge/unpair`);
    expect(unpaired.body).toMatchObject({ bridge: { paired: false }, bridgeStatus: { status: 'unpaired' } });
    expect(existsSync(join(sessionsDir, `${account.id}.enc`))).toBe(false);
    const path = `/api/messages/accounts/${account.id}/bridge/pair`;
    await request(app).post(path).send({ step: 'start', phone: '+15551234568' });
    await request(app).post(path).send({ step: 'code', code: '12345' });
    const refused = await request(app).post(path).send({ step: 'password', password: PASSWORD });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'TELEGRAM_LOGIN_MISMATCH', error: expect.stringContaining('Telegram') });
    expect(JSON.parse(accountsFile())[account.id].bridge).toMatchObject({ paired: false, loginKey: '123' });
    expect(existsSync(join(sessionsDir, `${account.id}.enc`))).toBe(false);
  });

  it('links independent read-only WhatsApp devices, ingests pushed history and restores encrypted credentials and keys', async () => {
    const { app } = createApp();
    const operator = 'Bearer example-operator-session';
    const accounts = [];
    for (const number of ['15550100101', '15550100102']) {
      const account = (await request(app).post('/api/messages/accounts').send({ name: 'Test WhatsApp', type: 'whatsapp' })).body;
      expect(account).toMatchObject({ canSend: false, isBridge: true });
      const path = `/api/messages/accounts/${account.id}/bridge/pair`;
      whatsapp.numbers.push(number);
      isAuthEnabled.mockResolvedValue(true);
      const opened = whatsapp.sockets.length;
      expect((await request(app).post(path).send({ step: 'qr' })).status).toBe(401);
      expect(whatsapp.sockets).toHaveLength(opened);
      const qr = await request(app).post(path).set('Authorization', operator).send({ step: 'qr' });
      expect(qr.body).toMatchObject({ step: 'qr', uri: 'example-local-pairing-code' });
      expect(qr.headers['cache-control']).toBe('no-store');
      const socket = whatsapp.sockets.at(-1);
      socket.scan();
      const linked = await request(app).post(path).set('Authorization', operator).send({ step: 'finish' });
      expect(linked.body).toMatchObject({ step: 'done', identity: { handle: '+' + number }, account: { bridgeStatus: { status: 'connected' } } });
      expect(JSON.stringify(linked.body)).not.toContain('noiseKey');
      isAuthEnabled.mockResolvedValue(false);
      accounts.push({ id: account.id, number, socket });
    }

    const [work, home] = accounts;
    const inbox = async id => (await request(app).get(`/api/messages/inbox?accountId=${id}`)).body.messages;
    const message = (id, fromMe = false) => ({
      key: { remoteJid: '15550100103@s.whatsapp.net', id, fromMe },
      messageTimestamp: 1796122790, message: { conversation: 'Test message' }, pushName: 'Example contact',
    });
    const history = message('history');
    const jid = history.key.remoteJid;
    const oldId = '33333333-3333-4333-8333-333333333333';
    const oldKey = `whatsapp:${jid}:${jid}:history`;
    seedReleasedInbox(work.id, [{
      id: oldId, externalId: oldKey, providerMessageId: 'history', threadId: `whatsapp:${jid}`,
      chatId: jid, chatType: 'direct', source: 'whatsapp', from: { name: 'Example contact', email: '', phone: '+15550100103' },
      to: [], labels: [], bodyText: 'Test message', subject: 'Example contact', date: '2026-12-01T10:59:50.000Z',
    }]);
    const activity = await seedReleasedActivity(
      [['whatsapp', `${work.id}:${oldKey}`]],
      [['message', `msg:${work.id}:whatsapp:${jid}:2026-12-01`]],
    );
    try {
      work.socket.ev.emit('messaging-history.set', { messages: [history, history, message('mine', true)] });
      work.socket.ev.emit('messages.upsert', { messages: [history, message('live')] });
      await vi.waitFor(async () => {
        const rows = await inbox(work.id);
        expect(rows.map(row => row.providerMessageId).sort()).toEqual(['history', 'live']);
        expect(rows.find(row => row.providerMessageId === 'history').id).toBe(oldId);
        expect(activity.events.get(`whatsapp:${work.id}:whatsapp:${jid}:self:mine`)).toBe(1);
        expect(activity.events.get(`whatsapp:${work.id}:whatsapp:${jid}:${jid}:live`)).toBe(1);
        expect(activity.events.get(`whatsapp:${work.id}:${oldKey}`)).toBe(0);
        expect([...activity.touches.keys()].filter(key => key.startsWith(`message:msg:${work.id}:`)))
          .toEqual([`message:msg:${work.id}:whatsapp:${jid}:2026-12-01`]);
      }, { timeout: 5000 });
      expect(await inbox(home.id)).toEqual([]);
    } finally {
      activity.restore();
    }
    const { recordEvents } = await import('../services/humanActivity.js');
    const { autoLogTouchpoints } = await import('../services/tribe.js');
    // History and live pushes can land in separate activity batches. The
    // inbox write also becomes visible before its activity hooks finish.
    await vi.waitFor(() => {
      const recorded = recordEvents.mock.calls.flatMap(([events]) => events);
      expect(recorded).toEqual(expect.arrayContaining([
        expect.objectContaining({ accountId: work.id, source: 'whatsapp', kind: 'message.sent' }),
        expect.objectContaining({ accountId: work.id, source: 'whatsapp', kind: 'message.received' }),
      ]));
      expect(autoLogTouchpoints).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ channel: 'whatsapp' })]));
    });
    home.socket.ev.emit('messages.upsert', { messages: [history] });
    await vi.waitFor(async () => expect(await inbox(home.id)).toHaveLength(1));
    for (const { id } of accounts) {
      expect(recordEvents).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({
        accountId: id, metadata: expect.objectContaining({ chatScope: id + ':' + history.key.remoteJid }),
      })]), { fromSync: true });
    }
    const row = (await inbox(work.id))[0];
    const draft = await request(app).post('/api/messages/drafts').send({ accountId: work.id, replyToMessageId: row.id, body: 'Example reply' });
    expect(draft.status).toBe(201);
    const path = `/api/messages/drafts/${draft.body.id}`;
    expect((await request(app).post(`${path}/approve`).send({ chatId: draft.body.destination.chatId })).status).toBe(200);
    const refused = await request(app).post(`${path}/send`);
    expect(refused.status).toBe(501);
    expect(refused.body.code).toBe('SEND_NOT_SUPPORTED');

    const secret = Buffer.from('example-private-session-key');
    await home.socket.auth.keys.set({ session: { example: secret } });
    const file = join(sessionsDir, `${home.id}.enc`);
    expect(readFileSync(file, 'utf8')).toMatch(/^v1:/);
    expect(readFileSync(file, 'utf8')).not.toContain(secret.toString('base64'));
    await stopMessageBridges();
    await startMessageBridges(permissiveIo());
    const restored = whatsapp.sockets.findLast(s => s.auth.creds.me?.id.startsWith(home.number));
    expect(restored).not.toBe(home.socket);
    expect(await restored.auth.keys.get('session', ['example'])).toEqual({ example: secret });
    for (const account of accounts) {
      expect((await request(app).delete(`/api/messages/accounts/${account.id}`)).status).toBe(204);
      expect(whatsapp.sockets.some(s => s.auth.creds.me?.id.startsWith(account.number) && s.logout.mock.calls.length)).toBe(true);
      expect(existsSync(join(sessionsDir, `${account.id}.enc`))).toBe(false);
    }
    expect(whatsapp.sockets.every(s => !s.sendMessage.mock.calls.length)).toBe(true);
  });

  it.each([false, true])('refuses a duplicate Signal pairing without unlinking the first device (sidecar refusal: %s)', async (sidecarRefusal) => {
    const { app, io } = createApp();
    __setBridgeIo(io);
    const number = sidecarRefusal ? '+15551234571' : '+15551234570';
    const paths = [];
    for (const name of ['First Signal', 'Duplicate Signal']) {
      const { body: account } = await request(app).post('/api/messages/accounts').send({ name, type: 'signal' });
      paths.push(`/api/messages/accounts/${account.id}/bridge`);
    }
    signal.pending.push(number);
    await request(app).post(`${paths[0]}/pair`).send({ step: 'qr' });
    const paired = await request(app).post(`${paths[0]}/pair`).send({ step: 'finish' });
    expect(paired.body.account.bridge).toMatchObject({ paired: true, loginKey: number });

    const { id } = paired.body.account;
    // Drain the first pairing's asynchronous inbox check before editing its saved state
    // or measuring the duplicate pairing's calls to the sidecar.
    await vi.waitFor(() => expect(io.emit).toHaveBeenCalledWith('messages:sync:completed', expect.objectContaining({
      accountId: id, status: 'success',
    })), { timeout: 5000 });
    const stored = JSON.parse(accountsFile());
    delete stored[id].bridge.loginKey;
    writeFileSync(join(TEST_DATA_ROOT, 'messages', 'accounts.json'), JSON.stringify(stored));
    __resetBridgeManager();
    const reconnected = await request(app).post(`${paths[0]}/connect`);
    expect(reconnected.body).toMatchObject({ bridgeStatus: { status: 'connected' }, bridge: { loginKey: number } });

    signal.pending.push(number);
    signal.refuseDuplicate = sidecarRefusal;
    const callsBefore = signal.calls.length;
    await request(app).post(`${paths[1]}/pair`).send({ step: 'qr' });
    const refused = await request(app).post(`${paths[1]}/pair`).send({ step: 'finish' });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'SIGNAL_LOGIN_ALREADY_PAIRED', error: 'That Signal login already has a paired account.' });
    expect(signal.calls.slice(callsBefore).map(call => call.method)).toEqual(['startLink', 'finishLink']);
    expect(signal.accounts).toEqual([{ number }]);
    expect(existsSync(join(sessionsDir, `${id}.enc`))).toBe(true);
    expect((await request(app).delete(`/api/messages/accounts/${id}`)).status).toBe(204);
  });

  it('links two Signal accounts, isolates socket deliveries, sends only approved drafts and deletes one login', async () => {
    const { app } = createApp();
    const workNumber = '+15551234567';
    const homeNumber = '+15551234568';
    const peer = '+15551234569';
    signal.pending.push(workNumber, homeNumber);
    const pair = async (name) => {
      const account = (await request(app).post('/api/messages/accounts').send({ name, type: 'signal' })).body;
      const path = `/api/messages/accounts/${account.id}/bridge/pair`;
      isAuthEnabled.mockResolvedValue(true);
      expect((await request(app).post(path).send({ step: 'qr' })).status).toBe(401);
      isAuthEnabled.mockResolvedValue(false);
      const qr = await request(app).post(path).send({ step: 'qr' });
      expect(qr.body).toMatchObject({ step: 'qr', uri: SIGNAL_URI });
      expect(qr.headers['cache-control']).toBe('no-store');
      const linked = await request(app).post(path).send({ step: 'finish' });
      expect(linked.body).toMatchObject({ step: 'done', account: { bridge: { paired: true }, bridgeStatus: { status: 'connected' } } });
      expect(JSON.stringify(linked.body)).not.toContain(SIGNAL_URI);
      expect(readFileSync(join(sessionsDir, `${account.id}.enc`), 'utf8')).toMatch(/^v1:/);
      return account.id;
    };
    const work = await pair('Work Signal');
    const home = await pair('Home Signal');

    const inbox = async (id) => (await request(app).get(`/api/messages/inbox?accountId=${id}`)).body.messages;
    const incoming = {
      account: workNumber,
      envelope: {
        sourceNumber: peer, sourceName: 'Example contact',
        dataMessage: { timestamp: Date.now(), message: 'Example inbound' },
      },
    };
    for (const channel of signal.channels) channel.onReceive(incoming);
    await vi.waitFor(async () => expect(await inbox(work)).toHaveLength(1));
    expect(await inbox(home)).toEqual([]);
    const [row] = await inbox(work);
    const { recordEvents } = await import('../services/humanActivity.js');
    const { autoLogTouchpoints } = await import('../services/tribe.js');
    await vi.waitFor(() => {
      expect(recordEvents).toHaveBeenCalledWith([expect.objectContaining({ source: 'signal', accountId: work, kind: 'message.received' })], { fromSync: true });
      expect(autoLogTouchpoints).toHaveBeenCalledWith([expect.objectContaining({ source: 'signal', channel: 'Signal' })]);
    });

    const releasedKey = `signal:${peer}:${peer}:${incoming.envelope.dataMessage.timestamp}`;
    expect(row.externalId).toBe(releasedKey);
    const oldId = '55555555-5555-4555-8555-555555555555';
    seedReleasedInbox(work, [{ ...row, id: oldId, externalId: releasedKey, from: { name: 'Example contact', email: '', handle: peer, phone: peer } }]);
    const newTimestamp = incoming.envelope.dataMessage.timestamp + 1;
    const groupId = 'A'.repeat(43) + '=';
    const next = phone => ({ account: workNumber, envelope: {
      sourceNumber: phone, dataMessage: { timestamp: newTimestamp, message: 'Example group turn', groupInfo: { groupId } },
    } });
    const day = new Date(newTimestamp).toISOString().slice(0, 10);
    const activity = await seedReleasedActivity(
      [['signal', `signal:${work}:${releasedKey}`]],
      [['signal', `msg:${work}:signal:${peer}:${day}`]],
    );
    try {
      for (const event of [incoming, incoming, next(peer), next(homeNumber), next(peer)]) {
        for (const channel of signal.channels) channel.onReceive(event);
      }
      await vi.waitFor(async () => {
        const rows = await inbox(work);
        expect(rows).toHaveLength(3);
        expect(rows.find(item => item.externalId === releasedKey).id).toBe(oldId);
        for (const author of [peer, homeNumber]) {
          expect(activity.events.get(`signal:signal:${work}:signal:group:${groupId}:${author}:${newTimestamp}`)).toBe(1);
        }
        expect(activity.events.get(`signal:signal:${work}:${releasedKey}`)).toBe(0);
        expect(activity.touches.has(`signal:msg:${work}:signal:group:${groupId}:${day}`)).toBe(true);
      }, { timeout: 5000 });
      expect(await inbox(home)).toEqual([]);
    } finally {
      activity.restore();
    }

    const draft = (await request(app).post('/api/messages/drafts').send({
      accountId: work, replyToMessageId: oldId, threadId: row.threadId, body: 'Example reply',
    })).body;
    const draftPath = `/api/messages/drafts/${draft.id}`;
    expect((await request(app).post(`${draftPath}/send`)).status).toBe(409);
    expect(signal.calls.some(call => call.method === 'send')).toBe(false);
    expect((await request(app).post(`${draftPath}/approve`).send({ chatId: draft.destination.chatId })).status).toBe(200);
    expect((await request(app).post(`${draftPath}/send`)).status).toBe(200);
    expect(signal.calls.filter(call => call.method === 'send')).toEqual([
      { method: 'send', params: { account: workNumber, recipient: [peer], message: 'Example reply' } },
    ]);

    const { path } = await approvedDraft(app, { accountId: work, replyToMessageId: oldId });
    const [{ socket }] = signal.channels;
    socket.writable = false;
    await expectEditableRefusal(app, path, await request(app).post(`${path}/send`), {
      status: 503, code: 'SIGNAL_SEND_UNAVAILABLE', error: expect.stringContaining('Nothing was sent'),
    });
    expect(signal.calls.filter(call => call.method === 'send')).toHaveLength(1);

    socket.writable = true;
    signal.send.mockImplementationOnce((connection) => { connection.destroy(); });
    await expectUnknownDelivery(app, work, path, await request(app).post(`${path}/send`), 'Signal');
    expect(signal.calls.filter(call => call.method === 'send')).toHaveLength(2);

    __resetBridgeManager();
    expect((await request(app).post(`/api/messages/accounts/${home}/bridge/connect`)).body.bridgeStatus).toEqual({ status: 'connected' });
    expect(signal.calls.at(-1)).toEqual({ method: 'subscribeReceive', params: { account: homeNumber } });
    expect((await request(app).delete(`/api/messages/accounts/${work}`)).status).toBe(204);
    expect(signal.calls.slice(-2)).toEqual([
      { method: 'unregister', params: { account: workNumber } },
      { method: 'deleteLocalAccountData', params: { account: workNumber } },
    ]);
    expect(existsSync(join(sessionsDir, `${work}.enc`))).toBe(false);
    expect(existsSync(join(sessionsDir, `${home}.enc`))).toBe(true);
  });

  it('names the missing credential instead of starting a login', async () => {
    const { getSettings } = await import('../services/settings.js');
    getSettings.mockResolvedValueOnce({});
    const { app } = createApp();
    const account = (await request(app).post('/api/messages/accounts').send({ name: 'No Creds', type: 'telegram' })).body;
    const response = await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'start', phone: '+15551234567' });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('TELEGRAM_API_CREDENTIAL_MISSING');
    expect(fake.clients).toHaveLength(0);
  });
});

describe('Slack workspace bridge routes', () => {
  const setupSlack = ({ socketAppId = 'AAPP', postMessage, profiles = 'absent' } = {}) => {
    const sockets = [];
    const posts = [];
    const revoked = [];
    const workspaces = {
      work: { team: 'TWORK', user: 'UWORK', name: 'Example Work' },
      home: { team: 'THOME', user: 'UHOME', name: 'Example Home' },
    };
    const testSocketUrl = 'wss://wss.slack.com/link/?ticket=example';
    class FakeSocket extends EventTarget {
      static OPEN = 1;

      constructor(url) {
        super();
        expect(String(url)).toBe(testSocketUrl);
        this.acks = [];
        sockets.push(this);
        setImmediate(() => {
          this.readyState = FakeSocket.OPEN;
          this.dispatchEvent(new Event('open'));
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'hello', connection_info: { app_id: socketAppId } }) }));
        });
      }

      send(data) {
        this.acks.push(JSON.parse(data).envelope_id);
      }

      close() {
        this.readyState = 3;
        this.dispatchEvent(new Event('close'));
      }

      receive(payload, envelopeId) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'events_api', payload, envelope_id: envelopeId }) }));
      }
    }
    const firstChannel = { id: 'CCHAN', name: 'selected-channel', is_channel: true };
    const secondChannel = { id: 'COTHER', name: 'excluded-channel', is_channel: true };
    const dm = { id: 'DDM', user: 'UREMOTE', is_im: true };
    const group = { id: 'GDM', name: 'Example Group', is_mpim: true };
    const history = (workspace) => ({
      messages: [{ type: 'message', ts: '1720000000.000001', user: 'UREMOTE', text: `From ${workspace}` }],
    });
    const slack = vi.fn(async (url, options) => {
      expect(url.host).toBe('slack.com');
      const method = url.pathname.split('/').at(-1);
      const token = options.headers.Authorization?.slice('Bearer '.length);
      const ok = (fields) => Response.json({ ok: true, ...fields });
      if (method === 'oauth.v2.access') {
        expect(options.headers.Authorization).toBe(`Basic ${Buffer.from(`100.200:${SLACK_CLIENT_SECRET}`).toString('base64')}`);
        expect(options.body.get('redirect_uri')).toBe(`${SLACK_ORIGIN}/messages/config`);
        const key = options.body.get('code');
        const workspace = workspaces[key];
        return ok({
          app_id: 'AAPP', team: { id: workspace.team, name: workspace.name },
          authed_user: { access_token: `${SLACK_USER_TOKEN}-${key}`, id: workspace.user, scope: SLACK_USER_SCOPES.join(',') },
        });
      }
      if (method === 'apps.connections.open') {
        expect(token).toBe(SLACK_APP_TOKEN);
        return ok({ url: testSocketUrl });
      }
      const key = Object.keys(workspaces).find(workspace => token === `${SLACK_USER_TOKEN}-${workspace}`);
      const workspace = workspaces[key];
      expect(workspace).toBeDefined();
      if (method === 'auth.test') {
        const granted = profiles === 'absent' ? SLACK_USER_SCOPES : [...SLACK_USER_SCOPES, 'users:read'];
        return Response.json({ ok: true, user_id: workspace.user, team_id: workspace.team }, { headers: { 'x-oauth-scopes': granted.join(',') } });
      }
      if (method === 'users.list') {
        expect(profiles).not.toBe('absent');
        if (profiles === 'failure') return Response.json({ ok: false, error: 'missing_scope' });
        return ok({ members: [{
          id: 'UREMOTE', name: 'example-handle', ...(profiles === 'name' ? { profile: { display_name: 'Example Contact' } } : {}),
        }] });
      }
      if (method === 'conversations.list') {
        if (url.searchParams.get('types') === 'im,mpim') return ok({ channels: [dm, group] });
        if (url.searchParams.has('cursor')) return ok({ channels: [firstChannel] });
        return ok({ channels: [secondChannel], response_metadata: { next_cursor: 'next-page' } });
      }
      const channelId = url.searchParams.get('channel');
      if (method === 'conversations.history') {
        expect(channelId).not.toBe(secondChannel.id);
        return ok(history(key));
      }
      if (method === 'conversations.info') {
        expect(channelId).toBe(dm.id);
        return ok({ channel: dm });
      }
      if (method === 'chat.postMessage') {
        posts.push({ workspace: key, ...JSON.parse(options.body) });
        return postMessage ? postMessage() : ok({ ts: '1720000002.000001' });
      }
      if (method === 'auth.revoke') {
        revoked.push(key);
        return ok({ revoked: true });
      }
      throw new Error('Unexpected Slack request');
    });
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input, options) => {
      const url = new URL(input);
      return url.hostname === 'slack.com' ? slack(url, options) : originalFetch(input, options);
    });
    vi.stubGlobal('WebSocket', FakeSocket);
    return { slack, sockets, posts, revoked, workspaces };
  };

  const bridgeRequest = (app, id, body, { authorized = true, origin = SLACK_ORIGIN } = {}) => {
    const result = request(app).post(`/api/messages/accounts/${id}/bridge/pair`)
      .set('Host', '127.0.0.1:5555')
      .set('Origin', origin)
      .send({ ...body, origin });
    return authorized ? result.set('Authorization', 'Bearer example-operator-session') : result;
  };
  const makeAccount = async (app, name) => {
    const response = await request(app).post('/api/messages/accounts').set('Authorization', 'Bearer example-operator-session').send({ name, type: 'slack' });
    expect(response.status).toBe(201);
    return response.body.id;
  };
  const start = (app, id, options) => bridgeRequest(app, id, { step: 'slack-start', appToken: SLACK_APP_TOKEN }, options);
  const stateFrom = (response) => {
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const url = new URL(response.body.authorizationUrl);
    expect(url.origin + url.pathname).toBe('https://slack.com/oauth/v2/authorize');
    expect(url.searchParams.get('redirect_uri')).toBe(`${SLACK_ORIGIN}/messages/config`);
    expect(url.searchParams.get('user_scope').split(',')).toEqual(SLACK_USER_SCOPES);
    for (const secret of [SLACK_APP_TOKEN, SLACK_CLIENT_SECRET]) expect(JSON.stringify(response.body)).not.toContain(secret);
    return url.searchParams.get('state');
  };
  const inbox = async (app, id) => (await request(app).get(`/api/messages/inbox?accountId=${id}`)).body.messages;

  beforeEach(() => {
    __resetBridgeManager();
    isAuthEnabled.mockResolvedValue(false);
  });

  afterEach(async () => {
    await stopMessageBridges();
    vi.unstubAllGlobals();
  });

  it('refuses unauthorized start and callback, an insecure origin, and state from a different account', async () => {
    const { slack } = setupSlack();
    const { app } = createApp();
    isAuthEnabled.mockResolvedValue(true);
    const work = await makeAccount(app, 'Slack refusal work');
    const home = await makeAccount(app, 'Slack refusal home');
    expect((await start(app, work, { authorized: false })).body.code).toBe('AUTH_REQUIRED');
    expect((await start(app, work, { origin: 'http://127.0.0.1:5555' })).body.code).toBe('SLACK_HTTPS_REQUIRED');
    const workState = stateFrom(await start(app, work));
    stateFrom(await start(app, home));
    const callback = { step: 'slack-callback', code: 'work', state: workState };
    expect((await bridgeRequest(app, work, callback, { authorized: false })).body.code).toBe('AUTH_REQUIRED');
    expect((await bridgeRequest(app, home, callback)).body.code).toBe('BRIDGE_PAIRING_FAILED');
    expect(slack).not.toHaveBeenCalled();
  });

  it('reports an app-level token from a different app and does not start syncing', async () => {
    const { slack } = setupSlack({ socketAppId: 'AOTHER' });
    const { app } = createApp();
    const id = await makeAccount(app, 'Slack mismatched app');
    const state = stateFrom(await start(app, id));
    const response = await bridgeRequest(app, id, { step: 'slack-callback', code: 'work', state });
    expect(response.body.account.bridgeStatus).toEqual({
      status: 'error', error: expect.stringContaining('belongs to a different Slack app'),
    });
    expect(slack.mock.calls.some(([url]) => url.pathname.endsWith('conversations.list'))).toBe(false);
    expect((await request(app).delete(`/api/messages/accounts/${id}`)).status).toBe(204);
  });

  it('keeps Slack refusals editable and parks sends with an uncertain outcome', async () => {
    const postMessage = vi.fn();
    setupSlack({ postMessage });
    const { app } = createApp();
    const accountId = await makeAccount(app, 'Slack send failures');
    const state = stateFrom(await start(app, accountId));
    expect((await bridgeRequest(app, accountId, { step: 'slack-callback', code: 'work', state })).body.step).toBe('done');
    await vi.waitFor(async () => expect(await inbox(app, accountId)).toHaveLength(2));
    const original = (await inbox(app, accountId)).find(row => row.chatId === 'DDM');
    const payload = { accountId, replyToMessageId: original.id };

    const oversized = await approvedDraft(app, { ...payload, body: 'x'.repeat(40_001) });
    await expectLengthRefusal(app, { accountId, ...oversized, limit: '40,000', count: '40,001' });
    expect(postMessage).not.toHaveBeenCalled();

    const { path } = await approvedDraft(app, payload);
    postMessage.mockResolvedValueOnce(Response.json({ ok: false, error: 'channel_not_found' }));
    await expectEditableRefusal(app, path, await request(app).post(`${path}/send`), {
      status: 422, code: 'SLACK_SEND_REFUSED', error: 'Slack could not find that conversation.',
    });
    postMessage.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expectEditableRefusal(app, path, await request(app).post(`${path}/send`), {
      status: 429, code: 'SLACK_RATE_LIMITED', error: expect.stringContaining('Try again later'),
    });

    postMessage.mockRejectedValueOnce(new DOMException('Example timeout', 'TimeoutError'));
    await expectUnknownDelivery(app, accountId, path, await request(app).post(`${path}/send`), 'Slack');

    for (const failure of [
      Response.json({ ok: false, error: 'internal_error' }),
      Response.json({ ok: false, error: 'channel_not_found' }, { status: 503 }),
    ]) {
      const next = await approvedDraft(app, payload);
      postMessage.mockResolvedValueOnce(failure);
      await expectUnknownDelivery(app, accountId, next.path, await request(app).post(`${next.path}/send`), 'Slack');
    }
    expect(postMessage).toHaveBeenCalledTimes(5);
    expect((await request(app).delete(`/api/messages/accounts/${accountId}`)).status).toBe(204);
  });

  it.each([
    ['name', 'Example Contact', 'example-handle', 1],
    ['handle', null, 'example-handle', 1],
    ['absent', null, undefined, 0],
    ['failure', null, undefined, 1],
  ])('uses only existing Slack profile permission (%s)', async (profiles, name, handle, reads) => {
    const { slack } = setupSlack({ profiles });
    const { app, io } = createApp();
    __setBridgeIo(io);
    const id = await makeAccount(app, 'Slack profile fixture');
    try {
      const state = stateFrom(await start(app, id));
      expect((await bridgeRequest(app, id, { step: 'slack-callback', code: 'work', state })).status).toBe(200);
      await vi.waitFor(() => expect(io.emit).toHaveBeenCalledWith('messages:sync:completed', expect.objectContaining({
        accountId: id, status: 'success',
      })), { timeout: 5000 });
      for (let i = 0; i < 2; i += 1) {
        expect((await request(app).post(`/api/messages/sync/${id}`)).body.status).toBe('success');
        const rows = await inbox(app, id);
        expect(rows).toHaveLength(2);
        expect(rows.every(row => row.from.name === name && row.from.handle === handle)).toBe(true);
        expect(JSON.stringify(rows)).not.toContain('UREMOTE');
      }
      expect(slack.mock.calls.filter(([url]) => url.pathname.endsWith('/users.list'))).toHaveLength(reads);
    } finally {
      await request(app).delete(`/api/messages/accounts/${id}`);
    }
  });

  it('pairs two workspaces, isolates history and live events, sends an approved reply, then reconnects and deletes one login', async () => {
    const { slack, sockets, posts, revoked, workspaces } = setupSlack();
    const { app, io } = createApp();
    __setBridgeIo(io);
    const pair = async (key) => {
      const id = await makeAccount(app, `Slack ${key}`);
      const state = stateFrom(await start(app, id));
      const callback = { step: 'slack-callback', code: key, state };
      const response = await bridgeRequest(app, id, callback);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        step: 'done', identity: { name: workspaces[key].name }, account: { bridge: { paired: true }, bridgeStatus: { status: 'connected' } },
      });
      expect((await bridgeRequest(app, id, callback)).status).toBe(409);
      const disk = readFileSync(join(sessionsDir, `${id}.enc`), 'utf8');
      expect(disk).toMatch(/^v1:/);
      for (const secret of [SLACK_APP_TOKEN, SLACK_USER_TOKEN, SLACK_CLIENT_SECRET]) {
        expect(disk).not.toContain(secret);
        expect(accountsFile()).not.toContain(secret);
        expect(JSON.stringify(response.body)).not.toContain(secret);
      }
      return id;
    };
    const work = await pair('work');
    const home = await pair('home');
    expect(sockets).toHaveLength(1);
    expect(computeEffectiveExcludes({ disabledDefaultExcludes: ['/messages/sessions/'] })).toContain('/messages/sessions/');
    const channels = await request(app).get(`/api/messages/accounts/${work}/bridge/slack/channels`);
    expect(channels.body.channels.map(({ id }) => id)).toEqual(['COTHER', 'CCHAN']);
    expect((await request(app).put(`/api/messages/accounts/${work}`).send({ syncConfig: { slackChannelIds: ['CCHAN'] } })).status).toBe(200);
    expect((await request(app).post(`/api/messages/sync/${work}`).send({ mode: 'full' })).status).toBe(200);
    await vi.waitFor(async () => {
      expect((await inbox(app, work)).map(row => row.bodyText)).toEqual(['From work', 'From work', 'From work']);
      expect((await inbox(app, home)).map(row => row.bodyText)).toEqual(['From home', 'From home']);
    });

    const event = (team, user, channel, ts) => ({
      team_id: team, api_app_id: 'AAPP',
      authorizations: [{ team_id: team, user_id: user, is_bot: false }],
      event: {
        type: 'message', channel, channel_type: channel === 'DDM' ? 'im' : 'channel',
        ts, thread_ts: '1720000000.000001', user: 'UREMOTE', text: 'New Slack message',
      },
    });
    sockets[0].receive(event('TWORK', 'UHOME', 'DDM', '1720000001.000001'), 'wrong-authorization');
    sockets[0].receive(event('TWORK', 'UWORK', 'COTHER', '1720000002.000001'), 'unselected-channel');
    sockets[0].receive(event('TWORK', 'UWORK', 'DDM', '1720000003.000001'), 'right-account');
    expect(sockets[0].acks).toEqual(['wrong-authorization', 'unselected-channel', 'right-account']);
    await vi.waitFor(async () => {
      const liveIds = (await inbox(app, work)).filter(row => row.bodyText === 'New Slack message').map(row => row.externalId);
      expect(liveIds).toEqual(['slack:DDM:1720000003.000001']);
    });
    expect((await inbox(app, home)).every(row => row.bodyText === 'From home')).toBe(true);

    const legacyRows = await inbox(app, work);
    const prior = legacyRows.find(row => row.externalId === 'slack:DDM:1720000000.000001');
    prior.id = '44444444-4444-4444-8444-444444444444';
    prior.from = { name: 'UREMOTE', email: '' };
    prior.subject = 'UREMOTE';
    seedReleasedInbox(work, legacyRows);
    const released = (await inbox(app, work)).find(row => row.id === prior.id);
    expect(released).toMatchObject({ subject: 'Slack member', from: { name: null } });
    const legacyDraft = await request(app).post('/api/messages/drafts').send({ accountId: work, replyToMessageId: prior.id, body: 'Old reply' });
    expect(legacyDraft.status).toBe(201);
    const activity = await seedReleasedActivity(
      [['slack', `msg:${work}:slack:DDM:1720000000.000001`]],
      [['message', `msg:${work}:slack:DDM:2024-07-03`]],
    );
    try {
      expect((await request(app).post(`/api/messages/sync/${work}`)).body).toMatchObject({ status: 'success', newMessages: 0 });
      expect((await inbox(app, work)).filter(row => row.externalId === prior.externalId).map(row => row.id)).toEqual([prior.id]);
      const drafts = (await request(app).get(`/api/messages/drafts?accountId=${work}`)).body;
      expect(drafts.find(row => row.id === legacyDraft.body.id).destination.chatId).toBe('DDM');
      expect(activity.events.get(`slack:msg:${work}:slack:DDM:1720000000.000001`)).toBe(1);
    } finally {
      activity.restore();
    }

    const original = (await inbox(app, work)).find(row => row.bodyText === 'New Slack message');
    const draft = (await request(app).post('/api/messages/drafts').send({ accountId: work, replyToMessageId: original.id, body: 'Test reply' })).body;
    const sendPath = `/api/messages/drafts/${draft.id}/send`;
    expect((await request(app).post(sendPath)).status).toBe(409);
    expect(posts).toHaveLength(0);
    expect((await request(app).post(`/api/messages/drafts/${draft.id}/approve`).send({ chatId: draft.destination.chatId })).status).toBe(200);
    expect((await request(app).post(sendPath)).status).toBe(200);
    expect(posts).toEqual([expect.objectContaining({ workspace: 'work', channel: 'DDM', thread_ts: '1720000000.000001', text: 'Test reply' })]);

    await stopMessageBridges();
    __resetBridgeManager();
    slack.mockClear();
    await startMessageBridges(io);
    expect(sockets).toHaveLength(2);
    expect(slack.mock.calls.some(([url]) => url.pathname.endsWith('oauth.v2.access'))).toBe(false);
    expect((await request(app).delete(`/api/messages/accounts/${work}`)).status).toBe(204);
    expect(revoked).toEqual(['work']);
    expect(existsSync(join(sessionsDir, `${work}.enc`))).toBe(false);
    expect(existsSync(join(sessionsDir, `${home}.enc`))).toBe(true);
  });

  it('requires host control before listing Slack channels can reconnect a bridge', async () => {
    const { slack } = setupSlack();
    const { app, io } = createApp();
    __setBridgeIo(io);
    const id = await makeAccount(app, 'Slack channel authorization');
    const state = stateFrom(await start(app, id));
    expect((await bridgeRequest(app, id, { step: 'slack-callback', code: 'work', state })).status).toBe(200);
    await vi.waitFor(() => expect(io.emit).toHaveBeenCalledWith('messages:sync:completed', expect.objectContaining({ accountId: id })));

    const channelsPath = `/api/messages/accounts/${id}/bridge/slack/channels`;
    const beforeSlackCalls = slack.mock.calls.length;

    isAuthEnabled.mockResolvedValue(false);
    const remote = createApp(undefined, { remote: true }).app;
    const remoteResponse = await request(remote).get(channelsPath);
    expect([remoteResponse.status, remoteResponse.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    const appTokenResponse = await request(app).get(channelsPath).set('Authorization', 'Bearer mu1_fixture');
    expect([appTokenResponse.status, appTokenResponse.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(slack).toHaveBeenCalledTimes(beforeSlackCalls);

    const beforeLocalListing = slack.mock.calls.filter(([url]) => url.pathname.endsWith('conversations.list')).length;
    const localResponse = await request(app).get(channelsPath);
    expect(localResponse.status).toBe(200);
    expect(localResponse.body.channels.map(({ id: channelId }) => channelId)).toEqual(['COTHER', 'CCHAN']);
    expect(slack.mock.calls.filter(([url]) => url.pathname.endsWith('conversations.list')).length).toBeGreaterThan(beforeLocalListing);

    isAuthEnabled.mockResolvedValue(true);
    for (const token of ['example-operator-session', 'example-agent-session']) {
      const beforeOperatorListing = slack.mock.calls.filter(([url]) => url.pathname.endsWith('conversations.list')).length;
      const operatorResponse = await request(remote).get(channelsPath).set('Authorization', `Bearer ${token}`);
      expect(operatorResponse.status).toBe(200);
      expect(operatorResponse.body.channels.map(({ id: channelId }) => channelId)).toEqual(['COTHER', 'CCHAN']);
      expect(slack.mock.calls.filter(([url]) => url.pathname.endsWith('conversations.list')).length).toBeGreaterThan(beforeOperatorListing);
    }
    await request(app).delete(`/api/messages/accounts/${id}`);
  });
});
