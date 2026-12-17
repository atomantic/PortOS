/** Reconcile settings-gated eventScheduler registrations and optional boot catch-up. */

import { schedule, cancel, getEvent, parseCronToPrevRun } from './eventScheduler.js';
import { getSettingsWithStatus, settingsEvents } from './settings.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';

const CORRUPT_SETTINGS_RETRY_MS = 60_000;
const RECONCILIATION_RETRY_DELAYS_MS = [5_000, 15_000, 60_000, 300_000];
const CATCHUP_BOOT_DELAY_MS = 5 * 60_000;

async function readStrictSettings() {
  return getSettingsWithStatus().catch(() => ({ corrupt: true }));
}

/**
 * A fixed id accepts one registration or null. Without an id, toRegistration
 * returns entries with distinct ids, allowing each job to reconcile independently.
 * Domain callbacks derive the schedule, run the work and report domain-specific logs.
 */
export function createSettingsGatedScheduler({
  id, label, source, toRegistration, run,
  readSettings = readStrictSettings, useSettingsSnapshot = true, listenForSettings = true,
  listenForInvalidation = useSettingsSnapshot,
  inventorySource,
  getLastRunAt, checkEvent = false, cancelOnInitialDisable = false,
  onDisabled, onRegistered, onRegistrationError, onChange, catchUp,
  resyncLabel = label,
}) {
  const queue = createFileWriteQueue();
  const registered = new Map();
  let disabled;
  // A stopped reconciliation may still be awaiting settings, inventory or history.
  let generation = 0;
  let retryTimer;
  let retryTier = 0;
  let catchUpPending = false;
  let catchUpEvaluated = false;

  function clearRetry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryTier = 0;
  }

  function scheduleRetry(delay, failed, retryAttempt = 0) {
    if (retryTimer) return false;
    const pendingRetry = setTimeout(() => {
      reconcile(undefined, { pendingRetry, retryAttempt }).catch(failed);
    }, delay);
    retryTimer = pendingRetry;
    pendingRetry.unref?.();
    return true;
  }

  function scheduleCorruptRetry() {
    scheduleRetry(CORRUPT_SETTINGS_RETRY_MS, err =>
      console.error(`❌ scheduler: ${label}: corrupt-settings retry failed: ${err.message}`));
  }

  async function maybeCatchUp(registration, settings, currentGeneration) {
    if (!catchUp || !catchUpPending || catchUpEvaluated || !registered.has(id)) return;
    catchUpEvaluated = true;
    const { cron, timezone } = registration;
    try {
      const prevRun = parseCronToPrevRun(cron, new Date(), timezone);
      if (!prevRun || !await catchUp.missed(prevRun, settings)) return;
      if (currentGeneration !== generation) return;
      console.log(`${catchUp.label}: missed slot ${prevRun.toISOString()} — catching up in ${CATCHUP_BOOT_DELAY_MS / 60_000}m`);
      schedule({
        id: catchUp.id, type: 'once', delayMs: CATCHUP_BOOT_DELAY_MS,
        handler: () => run(undefined, 'missed-slot catch-up'), metadata: { source },
      });
    } catch (err) {
      console.error(`❌ scheduler: ${label}: missed-slot check failed: ${err.message}`);
    }
  }

  async function register(entry, settings, currentGeneration) {
    const { id: eventId, key, cron, recurrence, intervalMs, timezone, metadata } = entry;
    const signature = JSON.stringify([cron, recurrence, intervalMs, timezone]);
    if (registered.get(eventId) === signature && (!checkEvent || getEvent(eventId))) return false;
    const timing = recurrence ? { type: 'recurrence', recurrence }
      : cron ? { type: 'cron', cron } : { type: 'interval', intervalMs };
    const lastRunAt = getLastRunAt ? await getLastRunAt() : null;
    if (currentGeneration !== generation) return false;
    if (catchUp?.cancelOnChange && registered.has(eventId)) cancel(catchUp.id);
    registered.delete(eventId);
    try {
      const event = schedule({
        id: eventId, ...timing, ...(timezone && { timezone }), ...(getLastRunAt && { lastRunAt }),
        handler: () => run(key, 'scheduled'), metadata: { source, ...metadata },
      });
      if (event?.nextRunAt === null) {
        cancel(eventId);
        if (!onRegistrationError) throw new Error('Schedule has no next run time');
        onRegistrationError(entry);
        return false;
      }
    } catch (err) {
      if (!onRegistrationError) throw err;
      onRegistrationError(entry, err);
      return false;
    }
    registered.set(eventId, signature);
    onRegistered?.(entry, settings);
    return true;
  }

  function reconcile(snapshot, { catchUpMissedSlot = false, inventory, pendingRetry, retryAttempt = 0 } = {}) {
    const currentGeneration = generation;
    return queue(async () => {
      if (currentGeneration !== generation) return registered.size;
      if (pendingRetry !== undefined) {
        // A queued retry may have been superseded by a successful reconciliation.
        if (pendingRetry !== retryTimer) return registered.size;
        retryTimer = undefined;
      }
      catchUpPending ||= catchUpMissedSlot;
      let read;
      let desired;
      try {
        read = snapshot == null ? await readSettings() : { settings: snapshot };
        if (currentGeneration !== generation) return registered.size;
        if (read.corrupt) {
          console.error(`❌ scheduler: ${label}: settings unreadable — keeping current registration and scheduling a retry`);
          scheduleCorruptRetry();
          return registered.size;
        }
        if (inventorySource && inventory == null) {
          try {
            inventory = await inventorySource.read();
          } catch (err) {
            if (currentGeneration !== generation) return registered.size;
            const { onError, retryDelays } = inventorySource;
            onError(err, registered.size);
            if (scheduleRetry(retryDelays[retryTier], error =>
              console.error(`❌ scheduler: ${resyncLabel} reconciliation retry failed: ${error.message}`))) {
              retryTier = Math.min(retryTier + 1, retryDelays.length - 1);
            }
            return registered.size;
          }
        }
        if (currentGeneration !== generation) return registered.size;
        desired = await toRegistration(read.settings, inventory);
      } catch (err) {
        if (currentGeneration !== generation) return registered.size;
        const delay = RECONCILIATION_RETRY_DELAYS_MS[retryAttempt];
        if (delay !== undefined) {
          scheduleRetry(delay, error =>
            console.error(`❌ scheduler: ${resyncLabel} reconciliation retry failed: ${error.message}`), retryAttempt + 1);
        }
        throw err;
      }
      if (currentGeneration !== generation) return registered.size;
      const entries = id ? (desired ? [{ ...desired, id }] : []) : desired;
      const nextIds = new Set(entries.map(entry => entry.id));
      let changed = false;
      for (const eventId of registered.keys()) {
        if (nextIds.has(eventId)) continue;
        cancel(eventId);
        registered.delete(eventId);
        changed = true;
      }
      if (id && !desired && !disabled) {
        if (cancelOnInitialDisable && disabled === undefined) cancel(id);
        if (catchUp?.cancelOnChange && changed) cancel(catchUp.id);
        onDisabled?.(changed, read.settings);
      }
      changed ||= disabled === undefined;
      disabled = entries.length === 0;
      for (const entry of entries) {
        changed = await register(entry, read.settings, currentGeneration) || changed;
      }
      if (currentGeneration !== generation) return registered.size;
      if (changed) onChange?.(entries.length);
      if (desired) await maybeCatchUp(desired, read.settings, currentGeneration);
      if (currentGeneration === generation) {
        catchUpPending = false;
        clearRetry();
      }
      return registered.size;
    });
  }

  function stop() {
    generation++;
    for (const eventId of registered.keys()) cancel(eventId);
    registered.clear();
    if (catchUp) cancel(catchUp.id);
    disabled = undefined;
    catchUpPending = false;
    catchUpEvaluated = false;
    clearRetry();
  }

  if (listenForSettings) {
    const updateAction = useSettingsSnapshot ? 're-sync' : 'reconciliation';
    settingsEvents.on('settings:updated', (settings) =>
      reconcile(useSettingsSnapshot ? settings : undefined).catch(err =>
        console.error(`❌ scheduler: ${resyncLabel} ${updateAction} failed: ${err.message}`)));
    if (listenForInvalidation) {
      settingsEvents.on('settings:invalidated', () => reconcile().catch(err =>
        console.error(`❌ scheduler: ${resyncLabel} invalidation re-sync failed: ${err.message}`)));
    }
  }
  return { reconcile, stop };
}

/** Adapt interval sync domains, whose own config getters also serve their tick handlers. */
export function createSyncScheduler({ id, label, icon, source, featureId, getConfig, runSync, getLastRunAt, listenForSettings }) {
  const logLabel = `${icon} ${label} sync scheduler`;
  // Lazy import keeps instanceFeatures.js (and its DB-reaching userActions edge)
  // out of the static closure of schedulers that have no instance-feature gate.
  const isFeatureEnabled = featureId
    ? async () => (await import('./instanceFeatures.js')).isInstanceFeatureEnabled(featureId)
    : null;
  const scheduler = createSettingsGatedScheduler({
    id, label: logLabel, source, listenForSettings, useSettingsSnapshot: false,
    listenForInvalidation: Boolean(featureId), checkEvent: true,
    readSettings: async () => {
      if (isFeatureEnabled && !await isFeatureEnabled()) {
        return { settings: { enabled: false, featureDisabled: true } };
      }
      return { settings: await getConfig() };
    },
    toRegistration: ({ enabled, intervalMinutes }) =>
      enabled && Number.isFinite(intervalMinutes) && intervalMinutes > 0 ? { intervalMs: intervalMinutes * 60_000 } : null,
    getLastRunAt: async () => {
      if (!getLastRunAt) return null;
      try {
        return await getLastRunAt();
      } catch (err) {
        console.warn(`⚠️ scheduler: ${logLabel}: failed to read lastRunAt: ${err.message}`);
        return null;
      }
    },
    onDisabled: (_, settings) => console.log(
      settings?.featureDisabled
        ? `${logLabel}: feature disabled on this instance — skipping`
        : settings?.enabled
          ? `${logLabel}: invalid sync interval — skipping`
          : `${logLabel}: disabled in settings — skipping`,
    ),
    onRegistered: (_, { intervalMinutes }) => console.log(`${logLabel}: registered every ${intervalMinutes}min`),
    run: async () => {
      if (isFeatureEnabled && !await isFeatureEnabled()) {
        console.log(`${logLabel}: feature disabled since registration — skipping run`);
        return;
      }
      if (!(await getConfig()).enabled) {
        console.log(`${logLabel}: disabled since registration — skipping run`);
        return;
      }
      const result = await runSync();
      if (result?.ok === false) throw new Error(result.error || `${label} sync reported failure`);
    },
  });
  return async () => { await scheduler.reconcile(); };
}
