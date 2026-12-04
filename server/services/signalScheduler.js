/**
 * Signal Desktop Sync Scheduler (#2154)
 *
 * Registers an interval job that periodically runs the incremental Signal
 * ingestion (see signalSync.js). Shape shared with the iMessage/Spotify/YouTube
 * schedulers via `createSyncScheduler` (server/services/createSettingsGatedScheduler.js).
 *
 * OFF by default: the scheduler is only registered when the `signal` instance
 * feature (and its `comms` group) is enabled AND the user has opted in via
 * Settings → Signal (`settings.signal.enabled`). Reading the SQLCipher DB needs
 * the keychain-wrapped key + a DB snapshot, so we never poll it silently. The
 * interval, `enabled`, and instance feature enablement are reconciled on every
 * settings save by `createSyncScheduler` (createSettingsGatedScheduler.js), and
 * both are also re-read on every tick so disabling mid-tick skips the run.
 *
 * No LLM calls happen on this path — ingestion is deterministic — so the
 * no-cold-bootstrap AI policy does not gate it; the opt-in is purely about
 * key/DB access + user intent.
 */

import { createSyncScheduler } from './createSettingsGatedScheduler.js';
import { getSignalConfig, runSync, readSyncState } from './signalSync.js';

/**
 * Start the Signal sync scheduler. No-ops when disabled in settings or when the
 * `signal` instance feature is disabled.
 */
export const startSignalScheduler = createSyncScheduler({
  id: 'signal-sync',
  label: 'Signal',
  icon: '🔒',
  source: 'signalScheduler',
  featureId: 'signal',
  getConfig: getSignalConfig,
  runSync,
  getLastRunAt: async () => (await readSyncState()).lastRunAt,
});
