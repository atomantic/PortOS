import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

// A Telegram account paired, synced, replied to and deleted through the real Messages routes, account
// store, bridge manager, encrypted session store, cache and sender. Only the network client is faked.
const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'message-bridge-routes-'));
const API_HASH = '0123456789abcdef0123456789abcdef';
const SESSION = 'example-exported-session-string';
const PASSWORD = 'example-two-step-password';

vi.hoisted(() => { process.env.PRIVACY_VAULT_KEY = 'a'.repeat(64); });

vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: TEST_DATA_ROOT }));
vi.mock('../services/humanActivity.js', () => ({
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
  getSettings: vi.fn(async () => ({ secrets: { telegramUser: { apiKey: `12345:${API_HASH}` } } })),
  settingsEvents: new (await import('events')).EventEmitter(),
}));
vi.mock('../services/auth.js', async () => {
  const { extractToken, extractTokens } = await import('../../lib/portosAuthCore.js');
  const verifySession = vi.fn(async token => token === 'example-operator-session');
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

const fake = vi.hoisted(() => ({ bridges: [], sent: [] }));
vi.mock('../services/messageBridges/telegram.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createTelegramBridge: vi.fn(({ apiId, apiHash, onMessage }) => {
      const bridge = {
        apiId, apiHash, onMessage, importedSession: undefined,
        beginPairing: vi.fn(async () => ({ step: 'code' })),
        submitCode: vi.fn(async ({ code }) => {
          if (code !== '12345') throw Object.assign(new Error('rpc'), { text: 'PHONE_CODE_INVALID' });
          return { step: 'password' };
        }),
        submitPassword: vi.fn(async ({ password }) => {
          if (password !== PASSWORD) throw Object.assign(new Error('rpc'), { text: 'PASSWORD_HASH_INVALID' });
          return { step: 'done', identity: { name: 'Example Person', handle: '@example' } };
        }),
        exportSession: vi.fn(async () => SESSION),
        connect: vi.fn(async (session) => { bridge.importedSession = session; return { name: 'Example Person' }; }),
        fetchRecent: vi.fn(async () => ({
          inbox: [actual.telegramMessageRow({ id: 7, chat: { id: 42, type: 'user', displayName: 'Friend' }, sender: { displayName: 'Friend' }, text: 'hello there', date: new Date('2026-12-01T10:00:00Z') })],
          sent: [actual.telegramMessageRow({ id: 8, isOutgoing: true, chat: { id: 42, type: 'user', displayName: 'Friend' }, sender: { displayName: 'Example Person' }, text: 'hi', date: new Date('2026-12-01T10:01:00Z') })],
        })),
        resolveChat: vi.fn(async chatId => chatId === '42'),
        sendText: vi.fn(async (args) => { fake.sent.push(args); return { externalId: 'telegram:42:9' }; }),
        logOut: vi.fn(async () => {}),
        destroy: vi.fn(async () => {}),
      };
      fake.bridges.push(bridge);
      return bridge;
    }),
  };
});

const { errorMiddleware, errorEvents } = await import('../lib/errorHandler.js');
// Refused requests publish on errorEvents; an `error` event with no listener would throw.
const observeError = () => {};
errorEvents.on('error', observeError);
const { authGate } = await import('../services/authGate.js');
const { isAuthEnabled } = await import('../services/auth.js');
const { default: messagesRoutes } = await import('./messages.js');
const { __resetBridgeManager, __setBridgeIo } = await import('../services/messageBridges/bridgeManager.js');
const { telegramMessageRow } = await import('../services/messageBridges/telegram.js');

// Operator broadcasts and error events both land here; the suite asserts state through HTTP, not events.
const permissiveIo = () => {
  const emit = vi.fn();
  return { emit, except: () => ({ emit }), to: () => ({ emit }) };
};

const createApp = (io = permissiveIo()) => {
  const app = express();
  app.set('io', io);
  app.use(express.json());
  app.use(authGate);
  app.use('/api/messages', messagesRoutes);
  app.use(errorMiddleware);
  return { app, io };
};

const sessionsDir = join(TEST_DATA_ROOT, 'messages', 'sessions');
const accountsFile = () => readFileSync(join(TEST_DATA_ROOT, 'messages', 'accounts.json'), 'utf8');

afterAll(() => {
  errorEvents.off('error', observeError);
  rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
});

describe('Messages chat bridge routes', () => {
  beforeEach(() => {
    __resetBridgeManager();
    fake.bridges.length = 0;
    fake.sent.length = 0;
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
    expect(fake.bridges).toHaveLength(0);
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

    expect(fake.bridges.at(-1).beginPairing).toHaveBeenCalledWith({ phone: '+15551234567' });
    expect(fake.bridges.at(-1)).toMatchObject({ apiId: 12345, apiHash: API_HASH });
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

    // Live message lands in its own account only.
    const liveRow = telegramMessageRow({ id: 10, chat: { id: 42, type: 'user', displayName: 'Friend' }, sender: { displayName: 'Friend' }, text: 'live', date: new Date('2026-12-01T11:00:00Z') });
    fake.bridges[0].onMessage(liveRow, { sent: false });
    await vi.waitFor(async () => {
      const ids = (await request(app).get(`/api/messages/inbox?accountId=${work}`)).body.messages.map(m => m.externalId);
      expect(ids).toContain('telegram:42:10');
    });
    const homeIds = (await request(app).get(`/api/messages/inbox?accountId=${home}`)).body.messages.map(m => m.externalId);
    expect(homeIds).not.toContain('telegram:42:10');

    // Reply through the draft approval flow.
    const original = (await request(app).get(`/api/messages/inbox?accountId=${work}`)).body.messages.find(m => m.externalId === 'telegram:42:7');
    const draft = (await request(app).post('/api/messages/drafts').send({ accountId: work, replyToMessageId: original.id, threadId: 'telegram:42', body: 'see you soon' })).body;
    expect(draft.sendVia).toBe('bridge');
    expect((await request(app).post(`/api/messages/drafts/${draft.id}/approve`)).status).toBe(200);
    const sent = await request(app).post(`/api/messages/drafts/${draft.id}/send`);
    expect(sent.status).toBe(200);
    expect(fake.sent).toEqual([{ chatId: '42', text: 'see you soon', replyToId: '7' }]);

    // Deleting the account signs the login out and removes only its session.
    expect((await request(app).delete(`/api/messages/accounts/${work}`)).status).toBe(204);
    expect(fake.bridges[0].logOut).toHaveBeenCalled();
    expect(existsSync(join(sessionsDir, `${work}.enc`))).toBe(false);
    expect(existsSync(join(sessionsDir, `${home}.enc`))).toBe(true);
  });

  it('reconnects a paired account from its stored session after a restart', async () => {
    const { app } = createApp();
    const account = (await request(app).post('/api/messages/accounts').send({ name: 'Restart Telegram', type: 'telegram' })).body;
    await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'start', phone: '+15551234567' });
    await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'code', code: '12345' });
    await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'password', password: PASSWORD });

    __resetBridgeManager();
    fake.bridges.length = 0;
    expect((await request(app).get('/api/messages/accounts')).body.find(a => a.id === account.id).bridgeStatus).toEqual({ status: 'disconnected' });
    const reconnected = await request(app).post(`/api/messages/accounts/${account.id}/bridge/connect`);
    expect(reconnected.body.bridgeStatus).toEqual({ status: 'connected' });
    expect(fake.bridges[0].importedSession).toBe(SESSION);
    expect(fake.bridges[0]).toMatchObject({ apiId: 12345, apiHash: API_HASH });

    const unpaired = await request(app).post(`/api/messages/accounts/${account.id}/bridge/unpair`);
    expect(unpaired.body).toMatchObject({ bridge: { paired: false }, bridgeStatus: { status: 'unpaired' } });
    expect(existsSync(join(sessionsDir, `${account.id}.enc`))).toBe(false);
  });

  it('names the missing credential instead of starting a login', async () => {
    const { getSettings } = await import('../services/settings.js');
    getSettings.mockResolvedValueOnce({});
    const { app } = createApp();
    const account = (await request(app).post('/api/messages/accounts').send({ name: 'No Creds', type: 'telegram' })).body;
    const response = await request(app).post(`/api/messages/accounts/${account.id}/bridge/pair`).send({ step: 'start', phone: '+15551234567' });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('TELEGRAM_API_CREDENTIAL_MISSING');
    expect(fake.bridges).toHaveLength(0);
  });
});
