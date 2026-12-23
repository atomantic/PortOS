/**
 * Remove what the retired `development-watchdog` scheduled task left on disk (#25783).
 *
 * - `data/cos/task-schedule.json`: the schedule store keeps task types it does not know, so the stored task
 *   would stay on the Schedule page with a Run now that starts an agent on the fallback prompt. Its execution
 *   record and queued requests go with it.
 * - `data/apps.json`: each app's switch for the task, which no page can change any more.
 * - `data/cos/state.json`: the 24 old scan results that nothing read, and the queue counts in the maintenance
 *   baseline. The next scan would drop the results, but an install with the maintainer role off never scans.
 *
 * Idempotent: a second run finds nothing to change and writes nothing.
 */
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const TASK_TYPE = 'development-watchdog';
const SCHEDULE_PATH = 'cos/task-schedule.json';
export const OWNED_OUTPUT_PATHS = [SCHEDULE_PATH];
const DISPATCH_METRICS = ['dispatched', 'duplicateAdmissionsPrevented', 'actualDuplicateDispatches', 'deterministicActions'];

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function dropKeys(record, keys) {
  if (!isRecord(record)) return false;
  const present = keys.filter(key => Object.hasOwn(record, key));
  for (const key of present) delete record[key];
  return present.length > 0;
}

function cleanSchedule(schedule) {
  let changed = dropKeys(schedule.tasks, [TASK_TYPE]);
  if (dropKeys(schedule.executions, [`task:${TASK_TYPE}`])) changed = true;
  const requests = schedule.onDemandRequests;
  if (Array.isArray(requests) && requests.some(request => request?.taskType === TASK_TYPE)) {
    schedule.onDemandRequests = requests.filter(request => request?.taskType !== TASK_TYPE);
    changed = true;
  }
  return changed;
}

function cleanApps(document) {
  if (!isRecord(document.apps)) return false;
  return Object.values(document.apps).filter(app => dropKeys(app?.taskTypeOverrides, [TASK_TYPE])).length > 0;
}

function cleanState(state) {
  const history = dropKeys(state.developmentWatchdog, ['history']);
  return dropKeys(state.persistentMindMaintenanceContext?.baseline, DISPATCH_METRICS) || history;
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
    const state = await rewrite(join(rootDir, 'data', 'cos', 'state.json'), cleanState);
    if (schedule || apps || state) console.log('🧹 Removed the retired development watchdog task and its old scan results');
    return { schedule, apps, state };
  },
};
