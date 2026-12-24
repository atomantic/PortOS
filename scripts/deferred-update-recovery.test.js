import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMaintenanceJournal } from '../server/lib/maintenanceJournal.js';
import { recoverInterruptedTransaction } from './deferred-update.mjs';
import { installUpdateTestSupervisor } from './lib/updateTestSupervisor.js';
import { recoverMaintenanceTransaction } from './ops/recover-maintenance-transaction.mjs';

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const stopped = async () => [{ name: 'portos-server', status: 'stopped', pid: 0 }];

function fixture() {
  const data = fs.mkdtempSync(join(tmpdir(), 'deferred-recovery-'));
  roots.push(data);
  const journal = createMaintenanceJournal(data);
  fs.mkdirSync(journal.directory, { recursive: true });
  return { data, journal };
}
const interrupt = journal => {
  fs.mkdirSync(journal.lock);
  fs.writeFileSync(join(journal.directory, 'pending-x.json'), '{}');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(journal.lock, old, old);
};

describe('update self-heals an interrupted maintenance transaction', () => {
  it('archives the stale lock and leaves admission open', async () => {
    const { data, journal } = fixture();
    interrupt(journal);
    const messages = [];
    const recovered = await recoverInterruptedTransaction({ journal, emit: m => messages.push(m),
      recover: reason => recoverMaintenanceTransaction(reason, { data, processes: stopped }) });
    expect(recovered).toBe(true);
    expect(journal.exists(journal.lock)).toBe(false);
    expect(journal.read().hold).toBeNull();
  });

  it('leaves a young lock alone and reports a refusal without throwing', async () => {
    const { data, journal } = fixture();
    fs.mkdirSync(journal.lock);
    expect(await recoverInterruptedTransaction({ journal, emit: () => {} })).toBe(false);
    fs.rmdirSync(journal.lock);
    interrupt(journal);
    const messages = [];
    const running = async () => [{ name: 'portos-server', status: 'online', pid: 99 }];
    expect(await recoverInterruptedTransaction({ journal, emit: m => messages.push(m),
      recover: reason => recoverMaintenanceTransaction(reason, { data, processes: running }) })).toBe(false);
    expect(journal.exists(journal.lock)).toBe(true);
    expect(messages[0]).toContain('Stop portos-server');
  });
});

describe('a busy maintenance journal', () => {
  it('delays the updater and does not stop it', async () => {
    const repo = fs.mkdtempSync(join(tmpdir(), 'deferred-busy-'));
    roots.push(repo);
    installUpdateTestSupervisor(repo, { standalone: true });
    const journal = createMaintenanceJournal(join(repo, 'data'));
    const ended = spawnSync(process.execPath, ['-e', '']).pid;
    journal.transaction(state => state.operations.push({
      id: '7d0b5a52-3a3c-4c0e-9d0e-0a3f6f6b1c11', kind: 'deferred-update-launch', resource: '{}', pid: ended, startedAt: '2026-01-01T00:00:00.000Z',
    }));
    fs.mkdirSync(journal.lock);
    // A standalone process in a disposable install, not a test worker that writes this checkout's data.
    const env = { ...process.env, PORTOS_DATA_ROOT: repo };
    delete env.VITEST;
    const updater = spawn(process.execPath, ['scripts/deferred-update.mjs', '--recover'], { cwd: repo, env, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = '';
    updater.stderr.on('data', chunk => { errors += chunk; });
    setTimeout(() => fs.rmdirSync(journal.lock), 2000);
    const [code] = await once(updater, 'close');
    expect({ code, errors }).toEqual({ code: 0, errors: '' });
    expect(journal.read().operations).toEqual([]);
  });
});
