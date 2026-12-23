/**
 * Remove what the retired `pr-watcher` and `issue-watcher` scheduled tasks left on disk (#25789).
 *
 * - `data/cos/task-schedule.json`: the schedule store keeps task types it does not know, so each stored task
 *   would stay on the Schedule page with a Run now that starts an agent on the fallback prompt. Its execution
 *   record and queued requests go with it.
 * - `data/apps.json`: each app's switch for either task, and the PR watcher's high-water mark.
 * - `data/notifications.json`: the failure-park notice for either task, which nothing can clear now.
 *
 * `pendingMergePrs` (the merge queue) and `issueWatcherState` (the PR reviewer's pending approvals and
 * handbacks, stored under its first owner's name) are live data and stay exactly as written.
 *
 * Idempotent: a second run finds nothing to change and writes nothing.
 */
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const TASK_TYPES = ['pr-watcher', 'issue-watcher'];
const SCHEDULE_PATH = 'cos/task-schedule.json';
const NOTIFICATIONS_PATH = 'notifications.json';
export const OWNED_OUTPUT_PATHS = [SCHEDULE_PATH, NOTIFICATIONS_PATH];

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isRetired = value => TASK_TYPES.includes(value);

function dropKeys(record, keys) {
  if (!isRecord(record)) return false;
  const present = keys.filter(key => Object.hasOwn(record, key));
  for (const key of present) delete record[key];
  return present.length > 0;
}

function dropEntries(owner, field, isStale) {
  const entries = owner?.[field];
  if (!Array.isArray(entries) || !entries.some(isStale)) return false;
  owner[field] = entries.filter(entry => !isStale(entry));
  return true;
}

function cleanSchedule(schedule) {
  const tasks = dropKeys(schedule.tasks, TASK_TYPES);
  const executions = dropKeys(schedule.executions, TASK_TYPES.map(type => `task:${type}`));
  const requests = dropEntries(schedule, 'onDemandRequests', request => isRetired(request?.taskType));
  return tasks || executions || requests;
}

function cleanApps(document) {
  if (!isRecord(document.apps)) return false;
  return Object.values(document.apps).filter((app) => {
    const overrides = dropKeys(app?.taskTypeOverrides, TASK_TYPES);
    const cursor = dropKeys(app, ['prWatcherState']);
    const legacy = dropEntries(app, 'disabledTaskTypes', isRetired);
    return overrides || cursor || legacy;
  }).length > 0;
}

// Park keys are `type` or `type:appId`.
function cleanNotifications(stored) {
  return dropEntries(stored, 'notifications', note => isRetired(String(note?.metadata?.failureParkKey || '').split(':')[0]));
}

async function rewrite(path, clean) {
  const document = await readJsonOrNull(path);
  if (!isRecord(document) || !clean(document)) return false;
  await writeJsonAtomic(path, document);
  return true;
}

export default {
  async up({ rootDir }) {
    const schedule = await rewrite(join(rootDir, 'data', SCHEDULE_PATH), cleanSchedule);
    const apps = await rewrite(join(rootDir, 'data', 'apps.json'), cleanApps);
    const notifications = await rewrite(join(rootDir, 'data', NOTIFICATIONS_PATH), cleanNotifications);
    if (schedule || apps || notifications) console.log('🧹 Removed the retired PR watcher and issue watcher tasks');
    return { schedule, apps, notifications };
  },
};
