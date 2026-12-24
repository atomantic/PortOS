/**
 * Remove the saved rows and app overrides of the two retired scheduled task types (#25790).
 *
 * `user-action-review` and `media-render-research` were registered in
 * server/services/taskScheduleRegistry.js and now are not. Their saved schedule rows
 * (data/cos/task-schedule.json `tasks`) and per-app `taskTypeOverrides` would otherwise sit
 * in the store as keys no code reads. The work they did is covered by the operator's own
 * tools now, so nothing is moved into another task. Execution history is left alone, as the
 * retired-type migrations before it did. Idempotent: a second run finds nothing and writes nothing.
 */
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const RETIRED_TASK_TYPES = ['user-action-review', 'media-render-research'];

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

export default {
  async up({ rootDir }) {
    let removedRows = 0;
    let removedOverrides = 0;

    const schedulePath = join(rootDir, 'data', 'cos', 'task-schedule.json');
    const schedule = await readJsonOrNull(schedulePath);
    if (isObject(schedule?.tasks)) {
      for (const taskType of RETIRED_TASK_TYPES) {
        if (!Object.hasOwn(schedule.tasks, taskType)) continue;
        delete schedule.tasks[taskType];
        removedRows += 1;
      }
      if (removedRows > 0) await writeJsonAtomic(schedulePath, schedule);
    }

    const appsPath = join(rootDir, 'data', 'apps.json');
    const apps = await readJsonOrNull(appsPath);
    if (isObject(apps?.apps)) {
      for (const app of Object.values(apps.apps)) {
        if (!isObject(app?.taskTypeOverrides)) continue;
        for (const taskType of RETIRED_TASK_TYPES) {
          if (!Object.hasOwn(app.taskTypeOverrides, taskType)) continue;
          delete app.taskTypeOverrides[taskType];
          removedOverrides += 1;
        }
      }
      if (removedOverrides > 0) await writeJsonAtomic(appsPath, apps);
    }

    if (removedRows + removedOverrides > 0) {
      console.log(`🧹 Removed ${removedRows} retired task schedule row(s) and ${removedOverrides} app override(s)`);
    }
    return { removedRows, removedOverrides, updated: removedRows + removedOverrides };
  }
};
