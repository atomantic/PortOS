import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../mockPathsDataRoot.js';
import { createMaintenanceAdmission } from '../maintenanceAdmission.js';
import { recoverDeadBackupReservations } from './interruptedRun.js';

// Process inventory is faked, and PATHS is re-rooted in a temp directory, so
// the suite never reads or writes the live data folder.
const processes = vi.hoisted(() => ({ snapshot: null }));
vi.mock('../paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-interrupted-run-') }));
vi.mock('../processSnapshot.js', async (importOriginal) => ({
  ...(await importOriginal()),
  snapshotMaintenanceProcesses: (...args) => processes.snapshot(...args),
}));
afterAll(cleanupTempDataRoots);

const DEAD_PID = 2147483646;
const WRITER_PID = 424242;
const RESOURCE = '2026-01-01T00-00-00';
const OWNER_PROCESS = '00000000-0000-4000-8000-0000000000aa';
const esrch = () => Object.assign(new Error('no such process'), { code: 'ESRCH' });

let root;
let admission;
let rows;
let signals;
let killSpy;

beforeEach(() => {
  root = lazyTempDataRoot('portos-interrupted-run-');
  admission = createMaintenanceAdmission(mkdtempSync(join(root, 'admission-')));
  rows = [];
  signals = [];
  rmSync(join(root, 'backup'), { recursive: true, force: true });
  processes.snapshot = async () => rows.map(row => ({ ...row }));
  // Probes (signal 0) report DEAD_PID as gone. Any other signal is recorded
  // and the writer exits at once, so no real process is ever touched.
  killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (signal === 0) {
      if (pid === DEAD_PID) throw esrch();
      return true;
    }
    signals.push([pid, signal]);
    rows = rows.filter(row => row.pid !== pid);
    return true;
  });
});

afterEach(() => {
  killSpy.mockRestore();
});

// A journal reservation whose recorded owner process is dead, as a crash leaves it.
function seedDeadReservation(resource, startedAt = '2021-01-01T00:00:00.000Z') {
  const permit = admission.admit('backup', resource);
  const file = join(admission.directory, 'state.json');
  const journal = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(journal.operations.find(op => op.id === permit.id), { pid: DEAD_PID, startedAt });
  writeFileSync(file, JSON.stringify(journal));
  return permit.id;
}

// A pg_dump writing the snapshot, plus the ownership marker that binds it to the run.
function writeOwnedPgDump(resource, id, { startedAt = 10 } = {}) {
  const snapshots = join(root, 'dest', 'snapshots', 'example');
  const output = join(snapshots, resource, 'portos-db.sql');
  mkdirSync(join(snapshots, resource), { recursive: true });
  writeFileSync(join(snapshots, `.${resource}.in-progress`), `${OWNER_PROCESS}:${id}`);
  rows = [{ pid: WRITER_PID, startedAt, state: 'S', command: `pg_dump -h localhost -f ${output}` }];
}

it('stops a live pg_dump of a dead snapshot, releases its reservation and records the run as interrupted', async () => {
  const id = seedDeadReservation(RESOURCE);
  writeOwnedPgDump(RESOURCE, id);

  await expect(recoverDeadBackupReservations(admission)).resolves.toBe(1);

  expect(signals).toEqual([[WRITER_PID, 'SIGTERM']]);
  expect(admission.operations().some(op => op.id === id)).toBe(false);
  const state = JSON.parse(readFileSync(join(root, 'backup', 'state.json'), 'utf8'));
  expect(state).toMatchObject({ status: 'error', error: 'Backup was interrupted (the server stopped while it ran)' });
});

it('leaves a dead database restore reservation to its own recovery', async () => {
  const restore = `restore-db:${RESOURCE}`;
  const id = seedDeadReservation(restore);
  writeOwnedPgDump(RESOURCE, id);

  expect(recoverDeadBackupReservations(admission)).toBeNull();

  expect(signals).toEqual([]);
  expect(admission.operations().find(op => op.id === id)?.pid).toBe(DEAD_PID);
  expect(existsSync(join(root, 'backup', 'state.json'))).toBe(false);
});

it('hands the reservation back to its dead pid when a writer cannot be settled', async () => {
  const id = seedDeadReservation(RESOURCE);
  writeOwnedPgDump(RESOURCE, id, { startedAt: null });

  await expect(recoverDeadBackupReservations(admission)).rejects.toThrow('Backup writer start time is unavailable');

  expect(signals).toEqual([]);
  expect(admission.operations().find(op => op.id === id)?.pid).toBe(DEAD_PID);
  expect(existsSync(join(root, 'backup', 'state.json'))).toBe(false);
});
