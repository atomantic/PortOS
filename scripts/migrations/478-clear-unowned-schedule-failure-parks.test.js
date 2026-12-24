import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import migration from './478-clear-unowned-schedule-failure-parks.js';

it('removes unowned global and app parks and alerts while preserving owned and unrelated history', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'schedule-failure-parks-'));
  try {
    const schedulePath = join(rootDir, 'data/cos/task-schedule.json');
    const notificationsPath = join(rootDir, 'data/notifications.json');
    const unowned = 'app-checkout-recovery';
    const owned = 'claim-issue';
    const custom = 'example-custom-task';
    const history = { lastRun: '2026-01-01T00:00:00Z', count: 2 };
    const park = {
      ...history, consecutiveFailures: 5, lastFailureAt: '2026-01-01T00:00:00Z',
      lastErrorCategory: 'task-blocked', failureParkedAt: '2026-01-01T00:00:00Z', failureParkReason: 'task-blocked',
    };
    const record = { ...park, perApp: { 'app-1': park } };
    const schedule = { version: 2, tasks: { [custom]: { enabled: true } }, executions: {
      [`task:${unowned}`]: record, [`task:${owned}`]: record, [`task:${custom}`]: record,
    } };
    const notification = (taskType, appId = null) => ({
      type: 'agent_warning', metadata: { taskType, appId, failureParkKey: appId ? `${taskType}:${appId}` : taskType },
    });
    const keep = [notification(owned), notification(custom), { type: 'agent_warning', metadata: { taskType: unowned } }];
    await mkdir(join(rootDir, 'data/cos'), { recursive: true });
    await writeFile(schedulePath, JSON.stringify(schedule));
    await writeFile(notificationsPath, JSON.stringify({ version: 1, notifications: [...keep, notification(unowned), notification(unowned, 'app-1')] }));

    await migration.up({ rootDir });
    expect(JSON.parse(await readFile(schedulePath, 'utf8'))).toEqual({
      ...schedule, executions: {
        ...schedule.executions, [`task:${unowned}`]: { ...history, perApp: { 'app-1': history } },
      },
    });
    expect(JSON.parse(await readFile(notificationsPath, 'utf8'))).toEqual({ version: 1, notifications: keep });

    const writeTimes = async () => Promise.all([schedulePath, notificationsPath].map(async path => (await stat(path)).mtimeMs));
    const before = await writeTimes();
    await migration.up({ rootDir });
    expect(await writeTimes()).toEqual(before);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
