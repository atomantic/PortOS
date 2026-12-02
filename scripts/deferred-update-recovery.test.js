import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMaintenanceJournal } from '../server/lib/maintenanceJournal.js';
import { recoverInterruptedTransaction } from './deferred-update.mjs';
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
