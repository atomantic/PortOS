import { expect, it } from 'vitest';
import { settleBackupProcesses } from './writerSettlement.js';

it('settles only tools writing this interrupted snapshot and verifies exit after escalation', async () => {
  const op = { id: '00000000-0000-4000-8000-000000000001', resource: '2026-01-01T00-00-00' };
  const dir = `/external volume/snapshots/example/${op.resource}`;
  const commands = [
    `    rsync --archive /install/data/ ${dir}/data`,
    `"/Program Files/postgres/pg_dump.exe" -h localhost -f "${dir}/portos-db.sql"`,
    `node script.js ${dir}/data`,
    `rsync --archive ${dir}/data/ /install/data`,
    `pg_dump -h localhost -f /other${dir}/portos-db.sql`,
  ];
  let rows = commands.map((command, i) => ({ pid: 110 + i, startedAt: 10, command, state: 'S' }));
  const signals = [];
  await settleBackupProcesses(op, { dataDir: '/install/data', snapshot: async () => rows,
    marker: async path => `00000000-0000-4000-8000-000000000002:${path.startsWith('/other') ? '00000000-0000-4000-8000-000000000003' : op.id}`,
    wait: async () => {}, signal: (pid, action) => {
      signals.push([pid, action]);
      if (pid === 110 || action === 'SIGKILL') rows = rows.filter(row => row.pid !== pid);
    },
  });
  expect(signals).toEqual([[110, 'SIGTERM'], [111, 'SIGTERM'], [111, 'SIGKILL']]);
});

it('holds an ambiguous writer and never signals a PID reused between inventory reads', async () => {
  const op = { id: '00000000-0000-4000-8000-000000000001', resource: '2026-01-01T00-00-00' };
  const writer = { pid: 113, startedAt: 10, state: 'S', command: `rsync --archive /install/data/ /dest/snapshots/example/${op.resource}/data` };
  const signals = [];
  const options = { dataDir: '/install/data', signal: pid => signals.push(pid), wait: async () => {} };
  await expect(settleBackupProcesses(op, { ...options, snapshot: async () => [writer], marker: async () => null }))
    .rejects.toThrow('ownership needs inspection');
  let samples = 0;
  await settleBackupProcesses(op, { ...options,
    marker: async () => `00000000-0000-4000-8000-000000000002:${op.id}`,
    snapshot: async () => ++samples === 1 ? [writer] : [{ ...writer, startedAt: 20, command: 'node unrelated.js' }],
  });
  expect(signals).toEqual([]);
});

const OP = { id: '00000000-0000-4000-8000-000000000001', resource: '2026-01-01T00-00-00' };
const DIR = `/external volume/snapshots/example/${OP.resource}`;
const OWNER = `00000000-0000-4000-8000-000000000002:${OP.id}`;
const settleOptions = (rows, signal) => ({
  dataDir: '/install/data', snapshot: async () => rows.current, marker: async () => OWNER, wait: async () => {}, signal,
});

it('signals only pg_dump and rsync writers, never another tool that names this snapshot', async () => {
  const rows = { current: [{ pid: 120, startedAt: 10, state: 'S', command: `node tool.js /install/data/ ${DIR}/data` }] };
  const signals = [];
  await settleBackupProcesses(OP, settleOptions(rows, (pid, action) => signals.push([pid, action])));
  expect(signals).toEqual([]);
});

it('refuses to report the run settled while a writer survives SIGKILL', async () => {
  const rows = { current: [{ pid: 130, startedAt: 10, state: 'S', command: `rsync --archive /install/data/ ${DIR}/data` }] };
  const signals = [];
  await expect(settleBackupProcesses(OP, settleOptions(rows, (pid, action) => signals.push(action))))
    .rejects.toThrow('An interrupted backup writer is still running');
  expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
});

it('refuses a writer whose start time is unknown before signalling it', async () => {
  const rows = { current: [{ pid: 131, startedAt: null, state: 'S', command: `rsync --archive /install/data/ ${DIR}/data` }] };
  const signals = [];
  await expect(settleBackupProcesses(OP, settleOptions(rows, (pid, action) => signals.push(action))))
    .rejects.toThrow('Backup writer start time is unavailable');
  expect(signals).toEqual([]);
});

it('treats a writer that exits as the signal lands as settled, but rethrows other signal failures', async () => {
  const exited = { current: [{ pid: 132, startedAt: 10, state: 'S', command: `rsync --archive /install/data/ ${DIR}/data` }] };
  const gone = Object.assign(new Error('no such process'), { code: 'ESRCH' });
  await expect(settleBackupProcesses(OP, settleOptions(exited, (pid) => {
    exited.current = [];
    throw gone;
  }))).resolves.toBeUndefined();

  const denied = { current: [{ pid: 133, startedAt: 10, state: 'S', command: `rsync --archive /install/data/ ${DIR}/data` }] };
  const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  await expect(settleBackupProcesses(OP, settleOptions(denied, () => { throw eperm; })))
    .rejects.toBe(eperm);
});
