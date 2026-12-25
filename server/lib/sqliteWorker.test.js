import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { encodeMessage } from './protobufWire.js';
import {
  getActiveSqliteWorkerForTests,
  runSqliteWorker,
  stopSqliteWorker,
} from './sqliteWorker.js';

const tempDir = mkdtempSync(join(tmpdir(), 'portos-sqlite-worker-test-'));
const chatDbPath = join(tempDir, 'chat.db');
const contactsDbPath = join(tempDir, 'AddressBook-v22.abcddb');
const agyDbPath = join(tempDir, 'agy.db');

function makeAttributedBody(text) {
  const payload = Buffer.from(text, 'utf8');
  const preamble = Buffer.from('streamtyped\x81\xe8\x03\x84\x01\x40\x84\x84\x84NSString\x01\x94\x84\x01\x2b', 'latin1');
  const lenBytes = payload.length < 0x80
    ? Buffer.from([payload.length])
    : Buffer.from([0x81, payload.length & 0xff, (payload.length >> 8) & 0xff]);
  return Buffer.concat([preamble, lenBytes, payload, Buffer.from('\x86', 'latin1')]);
}

beforeAll(() => {
  // Synthetic iMessage DB with 2,500 rows using attributedBody blobs
  const chatDb = new DatabaseSync(chatDbPath);
  chatDb.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT, display_name TEXT);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, date INTEGER, text TEXT, attributedBody BLOB, is_from_me INTEGER, service TEXT, handle_id INTEGER, associated_message_type INTEGER DEFAULT 0);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
  `);
  chatDb.exec('BEGIN');
  chatDb.prepare('INSERT INTO handle VALUES (1, ?)').run('+15550100001');
  chatDb.prepare('INSERT INTO chat VALUES (1, ?, ?, ?)').run('iMessage;-;+15550100001', '+15550100001', 'Grace');
  chatDb.prepare('INSERT INTO chat_handle_join VALUES (1, 1)').run();
  const insMsg = chatDb.prepare('INSERT INTO message (ROWID, guid, date, text, attributedBody, is_from_me, service, handle_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insJoin = chatDb.prepare('INSERT INTO chat_message_join VALUES (1, ?)');
  const blob = makeAttributedBody('Synthetic iMessage body for worker test');
  for (let i = 1; i <= 2500; i += 1) {
    insMsg.run(i, `G-${i}`, String((700000000 + i) * 1e9), null, blob, i % 2, 'iMessage', 1);
    insJoin.run(i);
  }
  chatDb.exec('COMMIT');
  chatDb.close();

  // Synthetic AddressBook DB with 1,500 contacts
  const contactsDb = new DatabaseSync(contactsDbPath);
  contactsDb.exec(`
    CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZUNIQUEID TEXT, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZMIDDLENAME TEXT, ZNICKNAME TEXT, ZORGANIZATION TEXT, ZNAME TEXT);
    CREATE TABLE ZABCDPHONENUMBER (ZOWNER INTEGER, ZFULLNUMBER TEXT);
    CREATE TABLE ZABCDEMAILADDRESS (ZOWNER INTEGER, ZADDRESS TEXT);
  `);
  contactsDb.exec('BEGIN');
  const insRec = contactsDb.prepare('INSERT INTO ZABCDRECORD VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL)');
  const insPhone = contactsDb.prepare('INSERT INTO ZABCDPHONENUMBER VALUES (?, ?)');
  const insEmail = contactsDb.prepare('INSERT INTO ZABCDEMAILADDRESS VALUES (?, ?)');
  for (let i = 1; i <= 1500; i += 1) {
    insRec.run(i, `u-${i}`, `First${i}`, `Last${i}`, 'Example Org');
    insPhone.run(i, `+1555${String(i).padStart(7, '0')}`);
    insEmail.run(i, `user${i}@example.com`);
  }
  contactsDb.exec('COMMIT');
  contactsDb.close();

  // Synthetic Antigravity DB with 1,000 protobuf steps
  const AGY_METADATA = {
    created: { no: 1, type: 'message', schema: { seconds: { no: 1, type: 'varint' } } },
    usage: {
      no: 9,
      type: 'message',
      schema: {
        input: { no: 2, type: 'varint' },
        output: { no: 3, type: 'varint' },
        cacheWrite: { no: 4, type: 'varint' },
        cacheRead: { no: 5, type: 'varint' },
      },
    },
  };
  const agyDb = new DatabaseSync(agyDbPath);
  agyDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, metadata BLOB)');
  agyDb.exec('BEGIN');
  const insStep = agyDb.prepare('INSERT INTO steps VALUES (?, ?, ?)');
  const baseSec = Math.floor(Date.parse('2026-07-18T00:00:00Z') / 1000);
  for (let i = 0; i < 1000; i += 1) {
    insStep.run(i, 15, encodeMessage(AGY_METADATA, {
      created: { seconds: baseSec + i * 10 },
      usage: { input: 100, output: 50, cacheWrite: 5, cacheRead: 200 },
    }));
  }
  agyDb.exec('COMMIT');
  agyDb.close();
});

afterAll(async () => {
  await stopSqliteWorker();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('sqliteWorker lifecycle and concurrency', () => {
  it('multiplexes concurrent requests by request ID and unrefs when idle', async () => {
    await stopSqliteWorker();
    const [setup, contacts, steps] = await Promise.all([
      runSqliteWorker('imessage:checkSetup', { dbPath: chatDbPath }),
      runSqliteWorker('contacts:readAddressBookDb', { dbPath: contactsDbPath, scrubbedPath: '~/AddressBook-v22.abcddb' }),
      runSqliteWorker('agy:readSteps', { dbPath: agyDbPath, maxMetadataBytes: 1024 * 1024 }),
    ]);

    expect(setup).toEqual({ messageCount: 2500 });
    expect(contacts.ok).toBe(true);
    expect(contacts.contacts).toHaveLength(1500);
    expect(steps).toHaveLength(1000);

    const worker = getActiveSqliteWorkerForTests();
    expect(worker).not.toBeNull();
    const refSpy = vi.spyOn(worker, 'ref');
    const unrefSpy = vi.spyOn(worker, 'unref');
    try {
      await runSqliteWorker('imessage:checkSetup', { dbPath: chatDbPath });
      expect(refSpy).toHaveBeenCalledTimes(1);
      expect(unrefSpy).toHaveBeenCalledTimes(1);
    } finally {
      refSpy.mockRestore();
      unrefSpy.mockRestore();
    }
  });

  it('propagates structured error codes across the worker boundary', async () => {
    await expect(runSqliteWorker('unknown:op', {})).rejects.toMatchObject({
      code: 'UNKNOWN_SQLITE_OP',
    });
  });

  it('recovers cleanly by spawning a fresh worker after an unexpected exit', async () => {
    const first = await runSqliteWorker('imessage:checkSetup', { dbPath: chatDbPath });
    expect(first.messageCount).toBe(2500);

    const originalWorker = getActiveSqliteWorkerForTests();
    expect(originalWorker).not.toBeNull();

    // Terminate the worker while a request is in flight.
    const inflight = runSqliteWorker('imessage:readMessages', {
      dbPath: chatDbPath,
      cursorRowid: 0,
      limit: 2500,
    });
    await originalWorker.terminate();
    await expect(inflight).rejects.toThrow(/SQLite scan worker stopped/);
    expect(getActiveSqliteWorkerForTests()).toBeNull();

    // The next request lazily spawns a fresh worker and succeeds.
    const recovered = await runSqliteWorker('imessage:checkSetup', { dbPath: chatDbPath });
    expect(recovered.messageCount).toBe(2500);
    const nextWorker = getActiveSqliteWorkerForTests();
    expect(nextWorker).not.toBeNull();
    expect(nextWorker).not.toBe(originalWorker);
  });

  it('cleans pending entry and unrefs when postMessage throws synchronously', async () => {
    await runSqliteWorker('imessage:checkSetup', { dbPath: chatDbPath });
    const worker = getActiveSqliteWorkerForTests();
    expect(worker).not.toBeNull();

    const refSpy = vi.spyOn(worker, 'ref');
    const unrefSpy = vi.spyOn(worker, 'unref');
    try {
      // Functions cannot be structured-cloned and cause postMessage() to throw synchronously.
      await expect(
        runSqliteWorker('imessage:checkSetup', { dbPath: chatDbPath, bad: () => {} }),
      ).rejects.toThrow();
      expect(refSpy).toHaveBeenCalledTimes(1);
      expect(unrefSpy).toHaveBeenCalledTimes(1);

      // Worker remains usable and does not retain leaked entries after the failure.
      const ok = await runSqliteWorker('imessage:checkSetup', { dbPath: chatDbPath });
      expect(ok).toEqual({ messageCount: 2500 });
      expect(refSpy).toHaveBeenCalledTimes(2);
      expect(unrefSpy).toHaveBeenCalledTimes(2);
    } finally {
      refSpy.mockRestore();
      unrefSpy.mockRestore();
    }
  });

  it('terminates cleanly via stopSqliteWorker()', async () => {
    await runSqliteWorker('imessage:checkSetup', { dbPath: chatDbPath });
    expect(getActiveSqliteWorkerForTests()).not.toBeNull();
    await stopSqliteWorker();
    expect(getActiveSqliteWorkerForTests()).toBeNull();
  });
});

describe('main-thread SQLite offload regression guards', () => {
  it('keeps DatabaseSync out of the four main-thread SQLite services', () => {
    const servicesDir = join(import.meta.dirname, '..', 'services');
    const guardedFiles = [
      join(servicesDir, 'imessageSync.js'),
      join(servicesDir, 'contactsSync.js'),
      join(servicesDir, 'nativeUsageHistory.js'),
      join(servicesDir, 'messageBridges', 'imessage.js'),
    ];
    for (const filePath of guardedFiles) {
      const source = readFileSync(filePath, 'utf8');
      expect(source, `${filePath} must not import or instantiate DatabaseSync on the main thread`).not.toMatch(/\bDatabaseSync\b/);
    }
    const imessageSource = readFileSync(join(servicesDir, 'imessageSync.js'), 'utf8');
    expect(imessageSource, 'imessageSync.js must not call synchronous statSync on the event loop').not.toMatch(/\bstatSync\b/);
  });

  it('keeps main-thread event-loop delay bounded during synthetic SQLite scans', async () => {
    // Warm the shared worker before sampling event-loop delay.
    await runSqliteWorker('imessage:checkSetup', { dbPath: chatDbPath });

    const histogram = monitorEventLoopDelay({ resolution: 1 });
    histogram.enable();
    try {
      const [imsg, contacts, steps] = await Promise.all([
        runSqliteWorker('imessage:readMessages', { dbPath: chatDbPath, cursorRowid: 0, limit: 2500 }),
        runSqliteWorker('contacts:readAddressBookDb', { dbPath: contactsDbPath, scrubbedPath: '~/AddressBook-v22.abcddb' }),
        runSqliteWorker('agy:readSteps', { dbPath: agyDbPath, maxMetadataBytes: 1024 * 1024 }),
      ]);
      expect(imsg.messages).toHaveLength(2500);
      expect(imsg.messages[0].at).toBeInstanceOf(Date);
      expect(contacts.contacts).toHaveLength(1500);
      expect(steps).toHaveLength(1000);
    } finally {
      histogram.disable();
    }

    // Main-thread p99 delay should stay tiny even under CI CPU contention.
    const p99Ms = histogram.percentile(99) / 1e6;
    expect(p99Ms).toBeLessThan(25);
  });
});
