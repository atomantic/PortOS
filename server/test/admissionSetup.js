// Shared by the server setup and generated subprocess workflow fixtures.
// Keep the real coordination protocol, while owning every journal and its cleanup.
import { vi, afterAll } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Not the global timer, which a suite may leave faked.
import { setTimeout as delay } from 'node:timers/promises';

// Exercise the real gate in workflow tests, with private test-owned journals.
// Register teardown in setup (not inside a lazy mock factory); resetModules can
// otherwise create a journal after the file's teardown hooks were collected.
const coordinatorTestRoots = [];
afterAll(async () => {
  for (const entry of coordinatorTestRoots.splice(0)) {
    // A settlement still on its way to the journal would be refused below and log a false
    // recovery error. Bounded, so a settlement that never finishes cannot hang the suite.
    await Promise.race([entry.maintenance?.startedSettlements(), delay(2000, undefined, { ref: false })]);
    entry.closed = true;
    // A write still in flight would recreate the journal after its removal. Transactions
    // run in order, so this one, refused because the entry is closed, settles after them.
    await entry.maintenance?.admitAsync('test-teardown').catch(() => {});
    entry.io.rmSync(entry.root, { recursive: true, force: true });
  }
});
vi.mock('../lib/maintenanceAdmission.js', async (importOriginal) => {
  const actual = await importOriginal();
  const io = await vi.importActual('node:fs');
  const { randomUUID } = await vi.importActual('node:crypto');
  const root = io.mkdtempSync(join(tmpdir(), 'maintenance-workflow-'));
  const entry = { io, root, closed: false };
  coordinatorTestRoots.push(entry);
  // Exactly the 1 GiB agent disk headroom: neither the shared gate nor one a suite builds may depend
  // on this machine's free space. A suite testing the disk guard passes its own `io`.
  const headroom = { bsize: 4096, bavail: 262144 };
  const fixedIo = { ...io, statfsSync: () => headroom, promises: { ...io.promises, statfs: async () => headroom } };
  entry.maintenance = actual.createMaintenanceAdmission(root, { io: fixedIo, makeId: randomUUID, assertWrite: path => {
    // Domain suites mock fs/UUIDs wholesale. Keep the journal private and real.
    if (entry.closed || path !== join(root, 'workflow-maintenance')) throw new Error('Unexpected maintenance test path');
  } });
  return { ...actual, maintenance: entry.maintenance,
    createMaintenanceAdmission: (dataDir, options) => actual.createMaintenanceAdmission(dataDir, { io: fixedIo, ...options }) };
});

// Publication admission remains real, but never shares ownership with the install
// or another test file. Use real fs/UUIDs even when domain suites mock them.
vi.mock('../lib/backupSharedAdmission.js', async (importOriginal) => {
  const actual = await importOriginal();
  const io = await vi.importActual('node:fs');
  const { randomUUID } = await vi.importActual('node:crypto');
  const { type } = await vi.importActual('node:os');
  const root = io.mkdtempSync(join(tmpdir(), 'backup-admission-workflow-'));
  const entry = { io, root, closed: false };
  coordinatorTestRoots.push(entry);
  return { ...actual, backupSharedAdmission: actual.createBackupSharedAdmission(root, { io, makeId: randomUUID, syncDirectories: type() !== 'Windows_NT', assertWrite: path => {
    if (entry.closed || path !== root) throw new Error('Unexpected backup admission test path');
  } }) };
});
