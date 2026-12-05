/** Remove legacy branch reconciliation tracking for registrations that no longer exist. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomic } from './_lib.js';

const SCHEDULE_PATH = 'cos/task-schedule.json';
export const OWNED_OUTPUT_PATHS = [SCHEDULE_PATH];

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const readIfPresent = async path => {
  const raw = await readFile(path, 'utf8').catch(err => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  return raw === null ? null : JSON.parse(raw);
};

export default {
  async up({ rootDir }) {
    const schedulePath = join(rootDir, 'data', SCHEDULE_PATH);
    const schedule = await readIfPresent(schedulePath);
    const execution = schedule?.executions?.['task:branch-reconcile'];
    if (!isRecord(execution)) return;

    // The registry is keyed by registration ID. Archived apps are still registered
    // and can return; do not infer ownership from a name, repository, or checkout.
    const registry = await readIfPresent(join(rootDir, 'data', 'apps.json'));
    if (!isRecord(registry?.apps)) return;

    let changed = false;
    if (isRecord(execution.perApp)) {
      for (const id of Object.keys(execution.perApp)) {
        if (Object.hasOwn(registry.apps, id)) continue;
        delete execution.perApp[id];
        changed = true;
      }
    }

    // Older releases emitted an untargeted "Repository" outcome. Keep global
    // cadence/history and other tasks; only this outcome no longer has a target.
    if (Object.hasOwn(execution, 'branchReconcileOutcome')) {
      delete execution.branchReconcileOutcome;
      changed = true;
    }
    if (changed) await writeJsonAtomic(schedulePath, schedule);
  },
};
