/**
 * Make every label the claim-issue / claim-work tasks skip explicit in
 * `taskMetadata.issueExcludeLabels`.
 *
 * Until now the detector, the claim prompt and the claim open-issues preload
 * always skipped `triage`, `blocked`, `needs-input`, `future`, `wontfix`,
 * `question` and `discussion` on top of the configured list, and the preload
 * also dropped `help wanted`. Those are now ordinary entries of the configured
 * list, so existing installs get them written into the stored global list
 * (merged with whatever the user already excluded) and into any per-app
 * override list, which replaces the global list rather than adding to it.
 *
 * `in-progress` is the locked claim marker and is never stored here.
 * Idempotent: labels already present are not added twice.
 */
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const TASK_TYPES = ['claim-issue', 'claim-work'];
export const SEEDED_EXCLUDE_LABELS = ['triage', 'blocked', 'needs-input', 'future', 'wontfix', 'question', 'discussion', 'help wanted'];

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function mergeLabels(existing) {
  const out = [];
  const seen = new Set();
  for (const label of [...SEEDED_EXCLUDE_LABELS, ...(Array.isArray(existing) ? existing : [])]) {
    if (typeof label !== 'string' || !label.trim()) continue;
    const key = label.trim().toLowerCase();
    if (key === 'in-progress' || seen.has(key)) continue;
    seen.add(key);
    out.push(label.trim());
  }
  return out;
}

function sameList(a, b) {
  return Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);
}

// Global task: a missing list behaved as "no extras", so seed the defaults.
function seedGlobal(task) {
  if (!isRecord(task)) return false;
  if (task.taskMetadata === null) return false;
  if (!isRecord(task.taskMetadata)) task.taskMetadata = {};
  const next = mergeLabels(task.taskMetadata.issueExcludeLabels);
  if (sameList(task.taskMetadata.issueExcludeLabels, next)) return false;
  task.taskMetadata.issueExcludeLabels = next;
  return true;
}

// Per-app override: only a stored array was an override; an absent key inherits.
function seedOverride(override) {
  const meta = override?.taskMetadata;
  if (!isRecord(meta) || !Array.isArray(meta.issueExcludeLabels)) return false;
  const next = mergeLabels(meta.issueExcludeLabels);
  if (sameList(meta.issueExcludeLabels, next)) return false;
  meta.issueExcludeLabels = next;
  return true;
}

export default {
  async up({ rootDir }) {
    let scheduleChanged = 0;
    let overridesChanged = 0;
    const schedulePath = join(rootDir, 'data', 'cos', 'task-schedule.json');
    const schedule = await readJsonOrNull(schedulePath);
    if (isRecord(schedule)) {
      if (!isRecord(schedule.tasks)) schedule.tasks = {};
      for (const taskType of TASK_TYPES) {
        if (!isRecord(schedule.tasks[taskType])) schedule.tasks[taskType] = { taskMetadata: {} };
        if (seedGlobal(schedule.tasks[taskType])) scheduleChanged += 1;
      }
      if (scheduleChanged) await writeJsonAtomic(schedulePath, schedule);
    }

    const appsPath = join(rootDir, 'data', 'apps.json');
    const apps = await readJsonOrNull(appsPath);
    if (isRecord(apps?.apps)) {
      for (const app of Object.values(apps.apps)) {
        if (!isRecord(app?.taskTypeOverrides)) continue;
        for (const taskType of TASK_TYPES) {
          if (seedOverride(app.taskTypeOverrides[taskType])) overridesChanged += 1;
        }
      }
      if (overridesChanged) await writeJsonAtomic(appsPath, apps);
    }
    if (scheduleChanged || overridesChanged) {
      console.log(`🏷️  Seeded explicit claim exclude labels on ${scheduleChanged} task(s) and ${overridesChanged} app override(s)`);
    }
    return { scheduleChanged, overridesChanged };
  },
};
