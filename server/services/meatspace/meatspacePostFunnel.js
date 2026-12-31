/**
 * Stores and reads the per-day, per-surface POST prompt funnel.
 *
 * Storage: `file-primary` (`data/meatspace/post-funnel.json`) — machine-local, never
 * federated. Day flags only, no content, pruned past the report window. Losing
 * a day is acceptable, so there is no ledger or retry.
 */

import { join } from 'node:path';
import { atomicWrite, ensureDir, PATHS, readJSONFileStrict } from '../../lib/fileUtils.js';
import { scrubHomePath } from '../../lib/homePath.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { isPlainObject } from '../../lib/objects.js';
import {
  markPostFunnelStep,
  POST_FUNNEL_RETENTION_DAYS,
  summarizePostFunnel,
} from '../../lib/post/postFunnel.js';
import { ymdShift } from '../../lib/post/postStreak.js';
import { userLocalToday } from '../userTimezone.js';
import { getPostConfig } from './postConfig.js';

const funnelFile = () => join(PATHS.meatspace, 'post-funnel.json');
const queueWrite = createFileWriteQueue();

/** `null` means unreadable. An absent file is a valid empty history. */
async function loadDays() {
  const { ok, value } = await readJSONFileStrict(funnelFile(), { days: {} }, { allowArray: false });
  return ok && isPlainObject(value?.days) ? value.days : null;
}

async function readReminderStatus(postConfig) {
  if (postConfig !== undefined) {
    if (!isPlainObject(postConfig) || postConfig.status === 'unavailable') return 'unavailable';
    return postConfig.reminder?.enabled ? 'ok' : 'disabled';
  }
  try {
    const config = await getPostConfig();
    if (!isPlainObject(config) || config.status === 'unavailable') return 'unavailable';
    return config.reminder?.enabled ? 'ok' : 'disabled';
  } catch {
    return 'unavailable';
  }
}

export async function readPostFunnel(today, { activeDates = [], postConfig } = {}) {
  const [days, reminderStatus] = await Promise.all([loadDays(), readReminderStatus(postConfig)]);
  if (!days) return { status: 'unavailable', reason: 'post-funnel-read-failed' };
  return {
    status: 'ok',
    unit: 'days',
    surfaces: summarizePostFunnel(days, today, { reminderStatus, activeDates }),
  };
}

/** Never rejects: a measurement failure must not break practice or a reminder. */
export function recordPostFunnelStep(step, surface) {
  return queueWrite(async () => {
    const days = await loadDays();
    // Leave an unreadable file alone rather than replacing its history.
    if (!days) return;
    const today = await userLocalToday();
    const before = days[today] || {};
    const after = markPostFunnelStep(before, step, surface);
    if (JSON.stringify(after) === JSON.stringify(before)) return;
    const oldest = ymdShift(today, -(POST_FUNNEL_RETENTION_DAYS - 1));
    const kept = Object.fromEntries(Object.entries(days).filter(([date]) => date >= oldest));
    await ensureDir(PATHS.meatspace);
    await atomicWrite(funnelFile(), { days: { ...kept, [today]: after } });
  }).catch((error) => {
    console.log(`⚠️ POST funnel not recorded (${step}): ${scrubHomePath(error?.message || String(error))}`);
  });
}
