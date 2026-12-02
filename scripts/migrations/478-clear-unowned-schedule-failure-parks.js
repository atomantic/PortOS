import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SELF_IMPROVEMENT_TASK_TYPES, taskExecutionKey } from '../../server/lib/scheduledTaskTypes.js';
import { writeJsonAtomic } from './_lib.js';

const SCHEDULE_PATH = 'cos/task-schedule.json';
const NOTIFICATIONS_PATH = 'notifications.json';
export const OWNED_OUTPUT_PATHS = [SCHEDULE_PATH, NOTIFICATIONS_PATH];

const LEDGER_FIELDS = ['consecutiveFailures', 'lastFailureAt', 'lastErrorCategory', 'failureParkedAt', 'failureParkReason'];

async function readIfPresent(path) {
  const raw = await readFile(path, 'utf8').catch(err => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  return raw === null ? null : JSON.parse(raw);
}

export default {
  async up({ rootDir }) {
    const schedulePath = join(rootDir, 'data', SCHEDULE_PATH);
    const notificationsPath = join(rootDir, 'data', NOTIFICATIONS_PATH);
    const schedule = await readIfPresent(schedulePath);
    const notifications = await readIfPresent(notificationsPath);
    // Built-ins can be absent from an older snapshot. Custom entries and old
    // spellings also remain owned once the schedule's compatibility rules run.
    const owned = new Set([
      ...SELF_IMPROVEMENT_TASK_TYPES,
      ...Object.keys(schedule?.tasks || {}),
      ...Object.keys(schedule?.selfImprovement || {}),
      ...Object.keys(schedule?.appImprovement || {}),
    ].map(taskExecutionKey));

    let changed = false;
    for (const [key, record] of Object.entries(schedule?.executions || {})) {
      if (!record || !key.startsWith('task:') || owned.has(taskExecutionKey(key))) continue;
      for (const scope of [record, ...Object.values(record.perApp || {})]) {
        if (!scope) continue;
        for (const field of LEDGER_FIELDS) {
          if (!Object.hasOwn(scope, field)) continue;
          delete scope[field];
          changed = true;
        }
      }
    }

    if (changed) await writeJsonAtomic(schedulePath, schedule);
    if (notifications) {
      const remaining = notifications.notifications.filter(note => {
        const metadata = note?.metadata;
        return note?.type !== 'agent_warning' || !metadata?.failureParkKey || typeof metadata.taskType !== 'string'
        || owned.has(taskExecutionKey(metadata.taskType));
      });
      if (remaining.length < notifications.notifications.length) {
        await writeJsonAtomic(notificationsPath, { ...notifications, notifications: remaining });
      }
    }
  },
};
