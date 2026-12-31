/** Verify a dead backup's run identity and settle its surviving rsync and pg_dump writers. */
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isProbeablePid } from '../processLiveness.js';
import { PATHS } from '../paths.js';
import { snapshotMaintenanceProcesses } from '../processSnapshot.js';
import { escapeRegExp } from '../textUtils.js';
import { MACHINE_HOST } from './snapshotIdentity.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Read-only checks may match broad command text. Sending a signal requires the
// actual backup tool, its final output argument, and proof of this reservation.
export async function settleBackupProcesses(op, {
  snapshot = snapshotMaintenanceProcesses, signal = process.kill, dataDir = PATHS.data,
  marker = readBackupOwner, wait = (ms) => delay(ms),
} = {}) {
  const outputSuffix = new RegExp(`/snapshots/[^/]+/${escapeRegExp(op.resource)}/(data|portos-db\\.sql)$`);
  async function survivors() {
    const matches = [];
    for (const proc of await snapshot()) {
      if (!isProbeablePid(proc.pid) || proc.pid === process.pid || String(proc.state).startsWith('Z')) continue;
      const command = String(proc.command).trim().replaceAll('\\', '/');
      if (!command.includes(op.resource)) continue;
      const tool = /^(?:"[^"]*\/([^"/]+)"|(?:\S*\/)?([^\s/]+))\s+(.*)$/i.exec(command);
      if (!tool) continue;
      const name = (tool[1] ?? tool[2]).replace(/\.exe$/i, '').toLowerCase();
      if (name !== 'pg_dump' && name !== 'rsync') continue;
      const args = tool[3].replaceAll('"', '');
      const ownSource = ` ${dataDir.replaceAll('\\', '/')}/ `;
      const sourceAt = args.lastIndexOf(ownSource);
      const separator = name === 'pg_dump' ? ' -f ' : sourceAt >= 0 ? ownSource : ' . ';
      const index = args.lastIndexOf(separator);
      if (index < 0) continue;
      const output = args.slice(index + separator.length);
      const match = outputSuffix.exec(output);
      if (!match || match[1] !== (name === 'pg_dump' ? 'portos-db.sql' : 'data')) continue;
      // New markers bind the destination to a journal UUID even when two
      // installs started in the same second. Legacy sending rsync carries
      // the install's exact data root. Other legacy matches stay held.
      const owner = await marker(join(dirname(dirname(output)), `.${op.resource}.in-progress`));
      const [processId, runId, ...extra] = typeof owner === 'string' ? owner.split(':') : [];
      if (!UUID.test(processId) || extra.length || (runId !== undefined && !UUID.test(runId))) {
        throw new Error('Backup writer ownership needs inspection');
      }
      if (runId && runId !== op.id) continue;
      if (!runId && !(name === 'rsync' && sourceAt >= 0) && !await configuredSnapshotOutput(output, op.resource)) {
        throw new Error('Legacy backup writer ownership needs inspection');
      }
      if (!Number.isFinite(proc.startedAt)) throw new Error('Backup writer start time is unavailable');
      matches.push(proc);
    }
    return matches;
  }
  for (const action of ['SIGTERM', 'SIGKILL']) {
    const observed = await survivors();
    if (!observed.length) return;
    for (const previous of observed) {
      const current = (await survivors()).find(row => row.pid === previous.pid && row.startedAt === previous.startedAt && row.command === previous.command);
      if (!current) continue;
      try { signal(current.pid, action); }
      catch (err) { if (err.code !== 'ESRCH') throw err; }
    }
    await wait(250);
  }
  if ((await survivors()).length) throw new Error('An interrupted backup writer is still running');
}

async function readBackupOwner(path) {
  const stat = await lstat(path).catch(err => { if (err.code !== 'ENOENT') throw err; });
  return stat?.isFile() && stat.size <= 128 ? readFile(path, 'utf8') : null;
}

async function configuredSnapshotOutput(output, snapshotId) {
  const file = join(PATHS.data, 'settings.json');
  const dest = JSON.parse(await readFile(file, 'utf8')).backup?.destPath;
  return Boolean(dest && resolve(dirname(output)) === resolve(dest, 'snapshots', MACHINE_HOST, snapshotId));
}
