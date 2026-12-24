import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDataRoots, createTempDataRoot, lazyTempDataRoot } from '../lib/mockPathsDataRoot.js';
import { decryptFixtureUnverified, deriveSqlcipherKeys, encryptFixtureDatabase,
  SQLCIPHER_PAGE_SIZE, SQLCIPHER_RESERVE_BYTES } from './__fixtures__/signalSync.testFixtures.js';

const mocks = vi.hoisted(() => ({
  root: '', snapshotDirAttempts: [], recordEvents: vi.fn(), autoLogTouchpoints: vi.fn(),
  readFile: vi.fn(), execFile: vi.fn(), listAccounts: vi.fn(), getAccount: vi.fn(), query: vi.fn(),
  deleteEvents: vi.fn(), deleteAutoTouchpoints: vi.fn(), deleteByKey: vi.fn(),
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
  deleteEventsByDedupeKey: mocks.deleteByKey,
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
function createFixture(type = 'incoming', conversationId = 'fixture-chat', addLiveRow = false, serviceId = ACI, { ephemeral = false } = {}) {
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
  if (ephemeral) {
    db.exec('ALTER TABLE messages ADD COLUMN expireTimer INTEGER; ALTER TABLE messages ADD COLUMN isViewOnce INTEGER; ALTER TABLE messages ADD COLUMN isErased INTEGER');
    // A later day, so a leaked row would add a touchpoint of its own.
    const insert = db.prepare('INSERT INTO messages(rowid, id, conversationId, type, sent_at, body, expireTimer, isViewOnce, isErased) VALUES (?,?,?,?,?,?,?,?,?)');
    [[3600, 0, 0], [0, 1, 0], [0, 0, 1]].forEach((flags, index) => insert.run(
      20 + index, `flagged-${index}`, conversationId, type, Date.UTC(2024, 5, 3, 12), 'Disappearing text', ...flags));
  }
  expect(db.prepare('PRAGMA integrity_check').get().integrity_check).toBe('ok');
  db.close();
  return readFileSync(path);
}

const encrypt = (plain) => encryptFixtureDatabase(plain, KEY);

// Edit the encrypted fixture in place, as Signal Desktop does between two syncs.
function editFixtureDb(edit) {
  const path = join(mocks.root, 'edit.sqlite');
  writeFileSync(path, decryptFixtureUnverified(readFileSync(process.env.SIGNAL_DB_PATH), KEY));
  const db = new DatabaseSync(path);
  try { edit(db); } finally { db.close(); }
  writeFileSync(process.env.SIGNAL_DB_PATH, encrypt(readFileSync(path)));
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
  mocks.deleteByKey.mockReset().mockResolvedValue({ deleted: 3 });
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
    expect(mocks.recordEvents).toHaveBeenCalledWith([], { fromSync: true });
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

  it('never ingests disappearing rows and deletes stored copies once, retrying after a failure', async () => {
    writeFileSync(process.env.SIGNAL_DB_PATH, encrypt(createFixture('incoming', 'fixture-chat', false, ACI, { ephemeral: true })));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.deleteByKey.mockRejectedValueOnce(new Error('database down'));

    // A failed cleanup does not block the ordinary sync.
    expect(await runSync()).toMatchObject({ ok: true, scanned: 4, recorded: 1, cursorRowid: 22, ephemeralPurged: false });
    expect(mocks.recordEvents.mock.calls[0][0].map(event => event.dedupeKey)).toEqual(['signal:fixture-message']);
    expect(mocks.autoLogTouchpoints.mock.calls[0][0].map(row => row.metadata.day)).toEqual(['2024-06-01']);

    expect(await runSync()).toMatchObject({ ok: true, ephemeralPurged: true });
    expect(mocks.deleteByKey).toHaveBeenLastCalledWith('signal', ['signal:flagged-0', 'signal:flagged-1', 'signal:flagged-2']);
    // After the one-time cleanup only erased rows are revisited: flagged-2 is erased in the fixture.
    expect(await runSync()).toMatchObject({ ok: true, ephemeralPurged: true });
    expect(mocks.deleteByKey).toHaveBeenCalledTimes(3);
    expect(mocks.deleteByKey).toHaveBeenLastCalledWith('signal', ['signal:flagged-2']);
  });

  it('deletes the Timeline copy of a message erased after the one-time cleanup, on a later sync', async () => {
    writeFileSync(process.env.SIGNAL_DB_PATH, encrypt(createFixture('incoming', 'fixture-chat', false, ACI, { ephemeral: true })));
    expect(await runSync()).toMatchObject({ ok: true, recorded: 1, cursorRowid: 22, ephemeralPurged: true });
    expect(mocks.recordEvents.mock.calls[0][0].map(event => event.dedupeKey)).toEqual(['signal:fixture-message']);
    mocks.deleteByKey.mockClear();

    // The sender deletes the message for everyone: its row stays below the cursor, marked erased.
    editFixtureDb(db => db.prepare('UPDATE messages SET isErased = 1 WHERE id = ?').run('fixture-message'));
    expect(await runSync()).toMatchObject({ ok: true, scanned: 0, recorded: 0, cursorRowid: 22, ephemeralPurged: true });
    expect(mocks.deleteByKey).toHaveBeenCalledTimes(1);
    // Only erased rows are listed: the unflagged-looking expireTimer and view-once rows are not.
    expect([...mocks.deleteByKey.mock.calls[0][1]].sort()).toEqual(['signal:fixture-message', 'signal:flagged-2']);
    expect(mocks.deleteByKey.mock.calls[0][0]).toBe('signal');
  });

  it('retries a failed erased-message delete on the next sync while recording new messages', async () => {
    writeFileSync(process.env.SIGNAL_DB_PATH, encrypt(createFixture('incoming', 'fixture-chat', false, ACI, { ephemeral: true })));
    expect(await runSync()).toMatchObject({ ok: true, ephemeralPurged: true });
    mocks.deleteByKey.mockClear();
    editFixtureDb((db) => {
      db.prepare('UPDATE messages SET isErased = 1 WHERE id = ?').run('fixture-message');
      db.prepare('INSERT INTO messages(rowid, id, conversationId, type, sent_at, body) VALUES (?,?,?,?,?,?)')
        .run(30, 'later-message', 'fixture-chat', 'incoming', Date.UTC(2024, 5, 4, 12), 'Later text');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.deleteByKey.mockRejectedValueOnce(new Error('database down'));

    // The failed delete does not block the new message, and it does not clear the purged flag.
    expect(await runSync()).toMatchObject({ ok: true, scanned: 1, recorded: 1, cursorRowid: 30, ephemeralPurged: true });
    expect(mocks.recordEvents.mock.calls.at(-1)[0].map(event => event.dedupeKey)).toEqual(['signal:later-message']);

    expect(await runSync()).toMatchObject({ ok: true, scanned: 0, recorded: 0, ephemeralPurged: true });
    expect(mocks.deleteByKey).toHaveBeenCalledTimes(2);
    expect([...mocks.deleteByKey.mock.calls[1][1]].sort()).toEqual(['signal:fixture-message', 'signal:flagged-2']);
  });

  it('syncs a schema without the isErased column and still cleans the other flags', async () => {
    writeFileSync(process.env.SIGNAL_DB_PATH, encrypt(createFixture('incoming', 'fixture-chat', false, ACI, { ephemeral: true })));
    editFixtureDb(db => db.exec('ALTER TABLE messages DROP COLUMN isErased'));

    expect(await runSync()).toMatchObject({ ok: true, recorded: 2, cursorRowid: 22, ephemeralPurged: true });
    expect(mocks.deleteByKey).toHaveBeenCalledWith('signal', ['signal:flagged-0', 'signal:flagged-1']);
    expect(await runSync()).toMatchObject({ ok: true, recorded: 0, ephemeralPurged: true });
    expect(mocks.deleteByKey).toHaveBeenCalledTimes(1);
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
    const readablePath = join(mocks.root, 'damaged-readable.sqlite');
    writeFileSync(readablePath, decryptFixtureUnverified(encrypted, KEY));
    const readable = new DatabaseSync(readablePath, { readOnly: true });
    try {
      expect(readable.prepare('PRAGMA integrity_check').get().integrity_check).toBe('ok');
      expect(readable.prepare('SELECT body FROM messages').get().body).not.toBe(BODY);
    } finally { readable.close(); }

    // Without the page HMAC the database is readable, passes integrity_check and
    // has a wrong body. The SQLCipher snapshot must refuse that file (the driver
    // reports the damaged page as malformed) and must not ingest it or move the
    // cursor.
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

describe('Signal fixture key derivation', () => {
  it('matches an independently generated known-answer vector', () => {
    // Raw-key mode: encKey is the 32 bytes verbatim; the salt is 16 x 0x09, so
    // the HMAC salt is 16 x 0x33. Generated outside this codebase, never regenerate
    // it from the fixture:
    // python3 -c "import hashlib; print(hashlib.pbkdf2_hmac('sha512', bytes.fromhex('aa'*32), bytes.fromhex('33'*16), 2, 32).hex())"
    const { encKey, hmacKey } = deriveSqlcipherKeys('a'.repeat(64), Buffer.alloc(16, 9));
    expect(encKey.toString('hex')).toBe('a'.repeat(64));
    expect(hmacKey.toString('hex')).toBe('3108bc4e02b717113520682a69e67022b92e37416c26b9ae904bb7ca3ae94182');
  });
});
