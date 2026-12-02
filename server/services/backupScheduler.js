/**
 * Backup Scheduler Service
 *
 * Registers a daily cron job for automated backups using eventScheduler.
 * The registration is re-synced on every settings save (via settings.js's
 * `settingsEvents` bus), so enabling backups — or setting `destPath` — after
 * boot registers the cron immediately instead of waiting for a restart, and
 * disabling backups cancels it.
 */

import { createSettingsGatedScheduler } from './createSettingsGatedScheduler.js';
import { getSettingsWithStatus } from './settings.js';
import { getUserTimezone, getTimezoneUpdatedAt } from './userTimezone.js';
import { resolveBackupConfig } from '../lib/backupConfig.js';

/**
 * Re-read settings and run a backup if it is still wanted — the cron handler
 * body, shared with the missed-slot catch-up (#8456) so both paths respect a
 * disable/destPath-clear that happened after registration/detection.
 * Returns `{ skipped: true, reason }` when no snapshot was taken, so the
 * scheduler records the slot as skipped instead of as a successful run (#12023).
 * @param {string} logReason - what triggered this run, for the log line
 */
async function runScheduledBackup(logReason) {
  const { corrupt, settings: fresh } = await getSettingsWithStatus();
  // Let eventScheduler record the failure instead of treating the forgiving
  // reader's empty fallback as a successful disabled/destination-cleared skip.
  if (corrupt) throw new Error('Backup settings unreadable — scheduled run was not started');
  const effective = resolveBackupConfig(fresh.backup);
  if (!effective.enabled) {
    console.log('💾 Backup scheduler: disabled since registration — skipping run');
    return { skipped: true, reason: 'disabled since registration' };
  }
  if (!effective.destPath) {
    console.log('💾 Backup scheduler: destPath cleared since registration — skipping run');
    return { skipped: true, reason: 'destination cleared since registration' };
  }
  const excludePaths = fresh.backup?.excludePaths || [];
  const disabledDefaultExcludes = fresh.backup?.disabledDefaultExcludes || [];
  console.log(`💾 Backup scheduler: running ${logReason} backup`);
  const { runBackup } = await import('./backup.js');
  const result = await runBackup(effective.destPath, null, { excludePaths, disabledDefaultExcludes, retentionCount: effective.retentionCount });
  if (result?.skipped) {
    console.log(`⏭️ Backup scheduler: ${logReason} backup skipped — a backup is already running`);
    return { skipped: true, reason: 'already running' };
  }
  // runBackup has already saved the partial snapshot and its degraded status.
  if (result?.status === 'degraded') throw new Error(result.error || 'Backup completed with degraded status');
}

/** A successful backup and configuration changes provide floors for boot catch-up. */
async function missedBackupSlot(prevRun, settings) {
  const { getState } = await import('./backup.js');
  const state = await getState().catch(() => null);
  // Older installs recorded only attempts; only an ok legacy result proves success.
  const lastSuccess = Object.hasOwn(state ?? {}, 'lastSuccessfulRun')
    ? state.lastSuccessfulRun : (state?.status === 'ok' ? state.lastRun : null);
  if (lastSuccess && new Date(lastSuccess).getTime() >= prevRun.getTime()) return false;

  const configUpdatedAt = Number(settings?.backupConfigUpdatedAt) || 0;
  const timezoneUpdatedAt = (await getTimezoneUpdatedAt().catch(() => null)) || 0;
  const cutoff = Math.max(configUpdatedAt, timezoneUpdatedAt);
  if (cutoff && prevRun.getTime() < cutoff) {
    console.log(`💾 Backup scheduler: missed slot (${prevRun.toISOString()}) predates last config/timezone change — skipping catch-up`);
    return false;
  }
  return true;
}

const scheduler = createSettingsGatedScheduler({
  id: 'backup-daily',
  label: 'Backup scheduler',
  resyncLabel: 'Backup schedule',
  source: 'backupScheduler',
  toRegistration: async (settings) => {
    const config = resolveBackupConfig(settings?.backup);
    return config.scheduled ? { cron: config.cronExpression, timezone: await getUserTimezone().catch(() => 'UTC') } : null;
  },
  run: (_, reason) => runScheduledBackup(reason),
  catchUp: { id: 'backup-missed-slot-catchup', label: '💾 Backup scheduler', missed: missedBackupSlot },
  onDisabled: (wasScheduled) => console.log(wasScheduled
    ? '💾 Backup scheduler: disabled or destPath cleared — cron cancelled'
    : '💾 Backup scheduler: disabled or no destPath configured — nothing scheduled'),
  onRegistered: ({ cron }) => console.log(`💾 Backup scheduler: registered daily backup at cron "${cron}"`),
  onRegistrationError: ({ cron }, err) => console.error(err
    ? `❌ Backup scheduler: cron "${cron}" rejected — no backup scheduled: ${err.message}`
    : `❌ Backup scheduler: cron "${cron}" has no next run time — no backup scheduled`),
});

export async function syncBackupSchedule(settings, options) {
  return Boolean(await scheduler.reconcile(settings, options));
}

export function startBackupScheduler() {
  return syncBackupSchedule(undefined, { catchUpMissedSlot: true });
}

export function stopBackupScheduler() {
  scheduler.stop();
  console.log('💾 Backup scheduler: stopped');
}
