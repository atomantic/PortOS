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
    `pg_dump -f /other${dir}/portos-db.sql`,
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
