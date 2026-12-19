import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDataRoots, createTempDataRoot, lazyTempDataRoot } from '../lib/mockPathsDataRoot.js';
import { decryptSqlcipherDatabase, deriveSqlcipherKeys, sqlcipherPageHmac,
  SQLCIPHER_PAGE_SIZE, SQLCIPHER_RESERVE_BYTES, SQLCIPHER_SALT_BYTES,
  SQLCIPHER_IV_BYTES } from '../lib/signalCrypto.js';

const mocks = vi.hoisted(() => ({
  root: '', snapshotDirAttempts: [], recordEvents: vi.fn(), autoLogTouchpoints: vi.fn(),
  readFile: vi.fn(), execFile: vi.fn(), listAccounts: vi.fn(), getAccount: vi.fn(), query: vi.fn(),
  deleteEvents: vi.fn(), deleteAutoTouchpoints: vi.fn(),
}));
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  mocks.readFile.mockImplementation(actual.tryReadFile);
  return { ...actual, tryReadFile: mocks.readFile, dataPath: (...parts) => join(mocks.root, ...parts),
    PATHS: { ...actual.PATHS, messages: join(lazyTempDataRoot('signal-messages-'), 'messages') } };
});
vi.mock('../lib/childProcess.js', async importOriginal => ({ ...await importOriginal(), execFile: mocks.execFile }));
vi.mock('../lib/paths.js', async importOriginal => {
  const actual = await importOriginal();
  const { lazyTempDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return { ...actual, PATHS: { ...actual.PATHS, get tools() { return join(lazyTempDataRoot('signal-driver-runtime-'), 'tools'); } } };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, mkdtemp: async (...args) => {
    mocks.snapshotDirAttempts.push(args[0]);
    return actual.mkdtemp(...args);
  } };
});
vi.mock('./messageAccounts.js', () => ({ listAccounts: mocks.listAccounts, getAccount: mocks.getAccount }));
vi.mock('../lib/db.js', () => ({
  ensureSchema: vi.fn(), withTransaction: async work => work({ query: mocks.query }),
}));
vi.mock('./settings.js', () => ({ getSettings: vi.fn(async () => ({ signal: { enabled: true } })) }));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));
vi.mock('./humanActivity.js', async importOriginal => ({
  ...await importOriginal(), recordEvents: mocks.recordEvents, deleteEvents: mocks.deleteEvents,
}));
vi.mock('./tribe.js', () => ({ autoLogTouchpoints: mocks.autoLogTouchpoints, deleteAutoTouchpoints: mocks.deleteAutoTouchpoints }));

import { checkSetup, runSync, readSyncState, getStatus } from './signalSync.js';
import { getSettings } from './settings.js';
import { blockConversation, readBlocklist } from './signalManage.js';
import { deleteCache, getMessage, ingestLiveMessages } from './messageSync.js';
import { signalMessageRow } from './messageBridges/signal.js';
import { ServerError } from '../lib/errorHandler.js';

const KEY = 'ab'.repeat(32); // invented fixture key; never reads the keychain
const BODY = 'x'.repeat(512);
const ACI = '12345678-1234-1234-1234-123456789abc';
const SIGNAL_ACCOUNT_ID = '00000000-0000-4000-a000-000000000001';
const LIVE_AT = Date.UTC(2024, 5, 2, 12);
let encrypted;
let plaintext;

// Build a genuinely queryable SQLite database with SQLCipher's 80-byte reserve.
// An empty SQLite page has no cells to relocate: changing its reserve and empty
// content-area pointer before creating tables makes SQLite allocate all later
// pages with the correct usable size. No external SQLCipher/Python dependency.
function createFixture(type = 'incoming', conversationId = 'fixture-chat', addLiveRow = false, serviceId = ACI) {
  const path = join(mocks.root, 'fixture.sqlite');
  rmSync(path, { force: true });
  let db = new DatabaseSync(path);
  db.exec('PRAGMA page_size=4096; VACUUM');
  db.close();
  const empty = readFileSync(path);
  empty[20] = SQLCIPHER_RESERVE_BYTES;
  empty.writeUInt16BE(SQLCIPHER_PAGE_SIZE - SQLCIPHER_RESERVE_BYTES, 105);
  writeFileSync(path, empty);
  db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE conversations(id TEXT, e164 TEXT, type TEXT, name TEXT, profileName TEXT, payload TEXT, serviceId TEXT GENERATED ALWAYS AS (payload));
    CREATE TABLE messages(id TEXT, conversationId TEXT, type TEXT, sent_at INTEGER, received_at INTEGER, body TEXT);
  `);
  db.prepare("INSERT INTO conversations VALUES ('fixture-chat', '+15550000000', 'private', 'Example Contact', '', ?)").run(serviceId);
  db.prepare('INSERT INTO messages(rowid, id, conversationId, type, sent_at, body) VALUES (?,?,?,?,?,?)')
    .run(8, 'fixture-message', conversationId, type, Date.UTC(2024, 5, 1, 12), BODY);
  if (addLiveRow) {
    db.prepare('INSERT INTO messages(rowid, id, conversationId, type, sent_at, body) VALUES (?,?,?,?,?,?)')
      .run(9, 'desktop-live-id', conversationId, type, LIVE_AT, 'Linked delivery');
  }
  expect(db.prepare('PRAGMA integrity_check').get().integrity_check).toBe('ok');
  db.close();
  return readFileSync(path);
}

// Encryption uses the production KDF pinned by signalCrypto's independent
// known-answer vectors; this fixture exercises service wiring, not KDF accuracy.
function encrypt(plain) {
  const salt = Buffer.alloc(SQLCIPHER_SALT_BYTES, 7);
  const { encKey, hmacKey } = deriveSqlcipherKeys(KEY, salt);
  const out = Buffer.alloc(plain.length);
  for (let page = 1; page <= plain.length / SQLCIPHER_PAGE_SIZE; page += 1) {
    const start = (page - 1) * SQLCIPHER_PAGE_SIZE;
    const bodyStart = start + (page === 1 ? SQLCIPHER_SALT_BYTES : 0);
    const end = start + SQLCIPHER_PAGE_SIZE - SQLCIPHER_RESERVE_BYTES;
    const iv = Buffer.alloc(SQLCIPHER_IV_BYTES, page);
    const cipher = crypto.createCipheriv('aes-256-cbc', encKey, iv);
    cipher.setAutoPadding(false);
    const ciphertext = Buffer.concat([cipher.update(plain.subarray(bodyStart, end)), cipher.final()]);
    if (page === 1) salt.copy(out, start);
    ciphertext.copy(out, bodyStart);
    iv.copy(out, end);
    sqlcipherPageHmac(hmacKey, Buffer.concat([ciphertext, iv]), page).copy(out, end + SQLCIPHER_IV_BYTES);
  }
  return out;
}

beforeAll(async () => {
  // Stage the test dependency before watching for plaintext snapshot writes.
  const { loadOptionalNpmRuntime } = await import('./optionalRuntimes/npmRuntime.js');
  await loadOptionalNpmRuntime('signal-snapshot');
}, 130_000);

beforeEach(() => {
  getSettings.mockResolvedValue({ signal: { enabled: true } });
  mocks.readFile.mockClear();
  mocks.listAccounts.mockReset().mockResolvedValue([]);
  mocks.getAccount.mockReset().mockResolvedValue(null);
  mocks.deleteEvents.mockReset().mockResolvedValue({ deleted: 1 });
  mocks.deleteAutoTouchpoints.mockReset().mockResolvedValue({ touchpoints: 1, auditRows: 0 });
  mocks.execFile.mockReset().mockImplementation((...args) => args.at(-1)(new Error('Unexpected keychain access')));
  mocks.root = createTempDataRoot('signal-auth-test-');
  mocks.snapshotDirAttempts = [];
  mkdirSync(join(mocks.root, 'sql'));
  writeFileSync(join(mocks.root, 'config.json'), JSON.stringify({ key: KEY }));
  vi.stubEnv('SIGNAL_DIR', mocks.root);
  vi.stubEnv('SIGNAL_CONFIG_PATH', join(mocks.root, 'config.json'));
  vi.stubEnv('SIGNAL_DB_PATH', join(mocks.root, 'sql', 'db.sqlite'));
  plaintext = createFixture();
  encrypted = encrypt(plaintext);
  writeFileSync(process.env.SIGNAL_DB_PATH, encrypted);
  mocks.recordEvents.mockReset().mockImplementation(async (events) => ({ recorded: events.length, skipped: 0 }));
  mocks.autoLogTouchpoints.mockReset().mockResolvedValue({ created: 1, matched: 1 });
});
afterAll(cleanupTempDataRoots);
afterEach(async () => {
  await deleteCache(SIGNAL_ACCOUNT_ID);
  vi.unstubAllEnvs();
  rmSync(mocks.root, { recursive: true, force: true });
  vi.restoreAllMocks();
  expect(mocks.snapshotDirAttempts).toEqual([]);
});

describe('Signal authenticated snapshot ingestion', () => {
  it.each([{}, { signal: { enabled: false } }])('refuses disabled sync and setup before any Signal file or keychain access (%j)', async (settings) => {
    getSettings.mockResolvedValue(settings);
    vi.stubEnv('SIGNAL_KEYCHAIN_PASSWORD', '');
    writeFileSync(join(mocks.root, 'config.json'), JSON.stringify({ encryptedKey: 'fixture-wrapped-key' }));

    const refusal = await runSync().catch((error) => error);
    expect(refusal).toBeInstanceOf(ServerError);
    expect(refusal).toMatchObject({ status: 409, code: 'SIGNAL_DISABLED' });
    expect(await checkSetup()).toEqual({ enabled: false });
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.recordEvents).not.toHaveBeenCalled();
    expect(mocks.autoLogTouchpoints).not.toHaveBeenCalled();
  });

  it.each([
    ['outgoing', 'fixture-chat', { handles: ['+1 (555) 000-0000'], conversationIds: [] }],
    ['incoming', 'opaque:%_:group', { handles: [], conversationIds: ['opaque:%_:group'] }],
  ])('filters %s blocked messages before activity and touchpoint persistence', async (type, conversationId, blocklist) => {
    writeFileSync(process.env.SIGNAL_DB_PATH, encrypt(createFixture(type, conversationId)));
    writeFileSync(join(mocks.root, 'signal-blocklist.json'), JSON.stringify(blocklist));
    expect(await runSync()).toMatchObject({ ok: true, recorded: 0, cursorRowid: 8 });
    expect(mocks.recordEvents).toHaveBeenCalledWith([]);
    expect(mocks.autoLogTouchpoints).toHaveBeenCalledWith([]);
  });

  it.each(['{invalid', 'null', '{"handles":42}'])('fails closed on an invalid exclusion store (%s) without advancing the cursor', async (content) => {
    writeFileSync(join(mocks.root, 'signal-blocklist.json'), content);
    await expect(runSync()).rejects.toThrow();
    expect(mocks.recordEvents).not.toHaveBeenCalled();
    expect(mocks.autoLogTouchpoints).not.toHaveBeenCalled();
    expect((await readSyncState()).cursorRowid).toBe(0);
  });

  it('accepts a multipage database and does not reingest messages on replay', async () => {
    expect(plaintext.length).toBeGreaterThan(SQLCIPHER_PAGE_SIZE);
    expect(await checkSetup()).toMatchObject({ ok: true, messageCount: 1 });
    expect(await runSync()).toMatchObject({ ok: true, recorded: 1, cursorRowid: 8 });
    expect(mocks.recordEvents.mock.calls[0][0]).toMatchObject([
      { dedupeKey: 'signal:fixture-message', kind: 'message.received' },
    ]);
    expect(mocks.autoLogTouchpoints.mock.calls[0][0]).toHaveLength(1);
    expect(await runSync()).toMatchObject({ ok: true, recorded: 0, scanned: 0, cursorRowid: 8 });
    expect(mocks.recordEvents.mock.calls[1][0]).toEqual([]);
    expect((await readSyncState()).cursorRowid).toBe(8);
  });

  it('imports pre-pairing Desktop history and records the live delivery only from the linked device', async () => {
    const pairedAt = new Date(LIVE_AT).toISOString();
    const account = { id: SIGNAL_ACCOUNT_ID, type: 'signal', enabled: true, bridge: { paired: true, pairedAt } };
    mocks.getAccount.mockResolvedValue(account);
    mocks.listAccounts.mockResolvedValue([
      { id: '00000000-0000-4000-a000-000000000003', type: 'signal', bridge: { paired: false, pairedAt: new Date(0).toISOString() } },
      { id: '00000000-0000-4000-a000-000000000004', type: 'signal', bridge: { paired: true, pairedAt: new Date(LIVE_AT + 1000).toISOString() } },
      account,
    ]);
    writeFileSync(process.env.SIGNAL_DB_PATH, encrypt(createFixture('incoming', 'fixture-chat', true)));
    const delivered = signalMessageRow({
      sourceUuid: ACI, sourceNumber: '+15550000000',
      dataMessage: { timestamp: LIVE_AT, message: 'Linked delivery' },
    });
    expect(await getStatus()).toMatchObject({ liveSince: pairedAt });
    await expect(runSync()).resolves.toMatchObject({ ok: true, scanned: 2, recorded: 1, cursorRowid: 9 });
    await expect(ingestLiveMessages(account.id, { messages: [delivered] })).resolves.toEqual({ added: 1 });
    const recorded = mocks.recordEvents.mock.calls.flatMap(([events]) => events);
    expect(recorded.map(event => event.dedupeKey)).toEqual([
      'signal:fixture-message', `signal:${account.id}:${delivered.externalId}`,
    ]);
    expect(mocks.autoLogTouchpoints.mock.calls.flatMap(([rows]) => rows).map(row => row.metadata.conversationId))
      .toEqual(['fixture-chat', ACI]);

    const recording = Promise.withResolvers();
    const finish = Promise.withResolvers();
    mocks.recordEvents.mockImplementationOnce(async () => {
      recording.resolve();
      return finish.promise;
    });
    const second = signalMessageRow({ sourceNumber: '+15550000000', dataMessage: { timestamp: LIVE_AT + 1, message: 'In flight' } });
    const ingesting = ingestLiveMessages(account.id, { messages: [second] });
    await recording.promise;
    expect(await getMessage(account.id, second.id)).toMatchObject({ bodyText: 'In flight' });
    const blocking = blockConversation('fixture-chat', { purgeExisting: true });
    expect((await readBlocklist()).conversationIds).toEqual([]);
    finish.resolve({ recorded: 1, skipped: 0 });
    await expect(ingesting).resolves.toEqual({ added: 1 });
    await expect(blocking).resolves.toMatchObject({ deleted: 3, touchpoints: 3 });
    expect((await readBlocklist()).conversationAliases['fixture-chat']).toEqual(['+15550000000', ACI]);
    expect(await getMessage(account.id, delivered.id)).toBeNull();
    expect(await getMessage(account.id, second.id)).toBeNull();
    mocks.recordEvents.mockClear();
    const later = signalMessageRow({ sourceUuid: ACI, dataMessage: { timestamp: LIVE_AT + 2, message: 'Blocked delivery' } });
    await expect(ingestLiveMessages(account.id, { messages: [later] })).resolves.toEqual({ added: 0 });
    expect(await getMessage(account.id, later.id)).toBeNull();
    expect(mocks.recordEvents).not.toHaveBeenCalled();
  });

  it.each([ACI, null])('resolves a legacy UUID-only blocklist when the Desktop service ID is %s', async (serviceId) => {
    const account = { id: SIGNAL_ACCOUNT_ID, type: 'signal', enabled: true };
    mocks.getAccount.mockResolvedValue(account);
    mocks.listAccounts.mockResolvedValue([account]);
    writeFileSync(process.env.SIGNAL_DB_PATH, encrypt(createFixture('incoming', 'fixture-chat', false, serviceId)));
    const file = join(mocks.root, 'signal-blocklist.json');
    writeFileSync(file, JSON.stringify({ handles: [], conversationIds: ['fixture-chat'] }));
    const delivered = signalMessageRow({ sourceUuid: ACI, sourceNumber: serviceId ? undefined : '+15550000000', dataMessage: { timestamp: LIVE_AT, message: 'Blocked legacy delivery' } });
    await expect(ingestLiveMessages(account.id, { messages: [delivered] })).resolves.toEqual({ added: 0 });
    expect(await getMessage(account.id, delivered.id)).toBeNull();
    expect(mocks.recordEvents).not.toHaveBeenCalled();
    const expectedAliases = serviceId ? ['+15550000000', ACI] : ['+15550000000'];
    expect((await readBlocklist()).conversationAliases['fixture-chat']).toEqual(expectedAliases);
  });

  it('refuses a corrupt sync-state file without ingesting or overwriting it, and getStatus stays usable', async () => {
    const statePath = join(mocks.root, 'signal-sync-state.json');
    const corrupt = '{"cursorRowid": 7';
    writeFileSync(statePath, corrupt);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(runSync()).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    expect(mocks.recordEvents).not.toHaveBeenCalled();
    expect(mocks.autoLogTouchpoints).not.toHaveBeenCalled();
    expect(readFileSync(statePath, 'utf8')).toBe(corrupt);
    const status = await getStatus();
    expect(status.stateError).toBe('UNREADABLE_STORE');
    expect(status.state.cursorRowid).toBeNull();
  });

  it('refuses queryable later-page body corruption before writes and preserves the prior cursor', async () => {
    const statePath = join(mocks.root, 'signal-sync-state.json');
    const state = JSON.stringify({ cursorRowid: 7, lastRunAt: '2024-01-01T00:00:00Z', lastResult: { ok: true } });
    writeFileSync(statePath, state);
    // Flip a ciphertext bit well inside the long body, beyond page 1. CBC
    // damages text bytes while leaving the cell header and B-tree readable.
    const bodyOffset = plaintext.indexOf(Buffer.from(BODY));
    expect(bodyOffset).toBeGreaterThan(SQLCIPHER_PAGE_SIZE);
    encrypted[bodyOffset + 128] ^= 1;
    writeFileSync(process.env.SIGNAL_DB_PATH, encrypted);
    const partial = decryptSqlcipherDatabase(encrypted, KEY, { verify: 'first' });
    expect(partial.ok).toBe(true);
    const readablePath = join(mocks.root, 'damaged-readable.sqlite');
    writeFileSync(readablePath, partial.plaintext);
    const readable = new DatabaseSync(readablePath, { readOnly: true });
    try {
      expect(readable.prepare('PRAGMA integrity_check').get().integrity_check).toBe('ok');
      expect(readable.prepare('SELECT body FROM messages').get().body).not.toBe(BODY);
    } finally { readable.close(); }

    // verify:'first' still produces a readable database whose integrity_check
    // passes and whose body is wrong. The SQLCipher snapshot must refuse that
    // file (the driver reports the damaged page as malformed) and must not
    // ingest it or move the cursor. The old main-file copy named this as a
    // page HMAC mismatch; the snapshot failure is the same refusal.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const result of [await checkSetup(), await runSync()]) {
      expect(result.ok).toBe(false);
      expect(['auth', 'snapshot']).toContain(result.reason);
      expect(result.error).toMatch(/malformed|hmac|decryption failed|integrity/i);
      expect(result.remediation).toMatch(/left unchanged|Nothing was ingested|not yet supported/);
    }
    expect(mocks.recordEvents).not.toHaveBeenCalled();
    expect(mocks.autoLogTouchpoints).not.toHaveBeenCalled();
    expect(readFileSync(statePath, 'utf8')).toBe(state);
    expect((await readSyncState()).cursorRowid).toBe(7);
  });
});
