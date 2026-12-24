/**
 * Remove the settings the retired Layered Intelligence task left behind (#25785).
 *
 * - `data/cos/task-schedule.json`: the schedule store keeps task types it does not know, so the stored task
 *   would stay on the Schedule page with a Run now that starts an agent on the fallback prompt. Its execution
 *   record and queued requests go with it.
 * - `data/apps.json`: each app's `layeredIntelligence` config and its schedule override for the task.
 * - `data/settings.json`: the install-wide `layeredIntelligence` block, which the settings save now refuses.
 *
 * The proposal history in `data/cos/li-outcomes` stays: the user deletes it under Data Manager → Retired
 * feature data. Idempotent: a second run finds nothing to change and writes nothing.
 */
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const TASK_TYPE = 'layered-intelligence';
const CONFIG_KEY = 'layeredIntelligence';
const SCHEDULE_PATH = 'cos/task-schedule.json';
export const OWNED_OUTPUT_PATHS = [SCHEDULE_PATH];

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function dropKey(record, key) {
  if (!isRecord(record) || !Object.hasOwn(record, key)) return false;
  delete record[key];
  return true;
}

function cleanSchedule(schedule) {
  const task = dropKey(schedule.tasks, TASK_TYPE);
  const execution = dropKey(schedule.executions, `task:${TASK_TYPE}`);
  const requests = schedule.onDemandRequests;
  const queued = Array.isArray(requests) && requests.some(request => request?.taskType === TASK_TYPE);
  if (queued) schedule.onDemandRequests = requests.filter(request => request?.taskType !== TASK_TYPE);
  return task || execution || queued;
}

function cleanApps(document) {
  if (!isRecord(document.apps)) return false;
  return Object.values(document.apps).filter((app) => {
    const config = dropKey(app, CONFIG_KEY);
    return dropKey(app?.taskTypeOverrides, TASK_TYPE) || config;
  }).length > 0;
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
    const settings = await rewrite(join(rootDir, 'data', 'settings.json'), document => dropKey(document, CONFIG_KEY));
    if (schedule || apps || settings) console.log('🧹 Removed the retired Layered Intelligence settings');
    return { schedule, apps, settings };
  },
};
