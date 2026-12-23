/**
 * Retire what the removed goal-fidelity review (#25527) left on disk.
 *
 * - `settings.codeReview.goalFidelity`: the code review settings schema is strict, so the stored block would
 *   refuse every later save of the Code Reviewers settings.
 * - `settings.codeReview.reviewerHealth.<local backend>`: the review was the only writer of an unpaused
 *   `provider_error` entry for a local model. Left behind, the Code Reviewers page would keep showing its
 *   failure count against that reviewer until the reviewer next succeeds.
 * - Releases before the verdict became a note could HOLD a delivered run: a Review Hub item, a scheduled task
 *   type's failure ledger (which can park the type) and its park notification. Nothing produces or clears these
 *   now, so they are released here. Tasks are in PostgreSQL: db-migration 049 completes the ones still blocked.
 *
 * Agent records keep `result.goalFidelity`; the agent card still shows it.
 *
 * Idempotent: a second run finds nothing to change and writes nothing.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const ITEMS_PATH = 'review/items.json';
const SCHEDULE_PATH = 'cos/task-schedule.json';
const NOTIFICATIONS_PATH = 'notifications.json';
export const OWNED_OUTPUT_PATHS = [ITEMS_PATH, SCHEDULE_PATH, NOTIFICATIONS_PATH];

const MIGRATION = '510-retire-goal-fidelity-review';
const HOLD_CATEGORY = 'goal-fidelity-rethink';
const LOCAL_BACKENDS = ['lmstudio', 'ollama', 'mtplx'];
const LEDGER_FIELDS = ['consecutiveFailures', 'lastFailureAt', 'lastErrorCategory', 'failureParkedAt', 'failureParkReason', 'failureParkFixCommit'];

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

async function retireSettings(dataDir) {
  const path = join(dataDir, 'settings.json');
  const settings = await readJsonOrNull(path);
  const codeReview = settings?.codeReview;
  if (!isPlainObject(codeReview)) return false;
  let changed = false;
  if (Object.hasOwn(codeReview, 'goalFidelity')) {
    delete codeReview.goalFidelity;
    changed = true;
  }
  const health = codeReview.reviewerHealth;
  if (isPlainObject(health)) {
    for (const backend of LOCAL_BACKENDS) {
      const entry = health[backend];
      if (entry?.reason !== 'provider_error' || entry.pausedUntil || entry.code) continue;
      delete health[backend];
      changed = true;
    }
  }
  if (changed) await writeJsonAtomic(path, settings);
  return changed;
}

async function dismissHolds(dataDir) {
  const path = join(dataDir, ITEMS_PATH);
  const items = await readJsonOrNull(path);
  if (!Array.isArray(items)) return 0;
  const now = new Date().toISOString();
  let dismissed = 0;
  for (const item of items) {
    if (item?.status !== 'pending' || item.metadata?.category !== 'goal-fidelity') continue;
    item.status = 'dismissed';
    item.updatedAt = now;
    item.metadata.dismissedByMigration = MIGRATION;
    dismissed += 1;
  }
  if (dismissed) await writeJsonAtomic(path, items);
  return dismissed;
}

// A hold was a delivered run, which resets the ledger today. Returns the park keys (`type` or `type:appId`)
// of the ledgers it cleared, so their notifications go with them.
async function releaseLedgers(dataDir) {
  const path = join(dataDir, SCHEDULE_PATH);
  const schedule = await readJsonOrNull(path);
  const released = new Set();
  if (!isPlainObject(schedule?.executions)) return released;
  for (const [key, record] of Object.entries(schedule.executions)) {
    if (!key.startsWith('task:') || !isPlainObject(record)) continue;
    const taskType = key.slice('task:'.length);
    const scopes = [[taskType, record], ...Object.entries(record.perApp || {}).map(([appId, scope]) => [`${taskType}:${appId}`, scope])];
    for (const [parkKey, scope] of scopes) {
      // The park reason says why a type is parked; a later held run only overwrote lastErrorCategory.
      if ((scope?.failureParkReason || scope?.lastErrorCategory) !== HOLD_CATEGORY) continue;
      for (const field of LEDGER_FIELDS) delete scope[field];
      released.add(parkKey);
    }
  }
  if (released.size) await writeJsonAtomic(path, schedule);
  return released;
}

async function removeParkNotifications(dataDir, released) {
  const path = join(dataDir, NOTIFICATIONS_PATH);
  const stored = await readJsonOrNull(path);
  if (!Array.isArray(stored?.notifications)) return 0;
  const remaining = stored.notifications.filter((note) => {
    const parkKey = note?.metadata?.failureParkKey;
    return !parkKey || (!released.has(parkKey) && note.metadata.lastErrorCategory !== HOLD_CATEGORY);
  });
  const removed = stored.notifications.length - remaining.length;
  if (removed) await writeJsonAtomic(path, { ...stored, notifications: remaining });
  return removed;
}

export default {
  async up({ rootDir }) {
    const dataDir = join(rootDir, 'data');
    const settings = await retireSettings(dataDir);
    const dismissed = await dismissHolds(dataDir);
    const released = await releaseLedgers(dataDir);
    const notifications = await removeParkNotifications(dataDir, released);
    if (settings || dismissed || released.size || notifications) {
      console.log(`🧹 Retired the goal-fidelity review: settings ${settings ? 'cleared' : 'unchanged'}, ${dismissed} hold(s) dismissed, ${released.size} failure ledger(s) released`);
    }
    return { settings, dismissed, released: released.size, notifications };
  },
};
