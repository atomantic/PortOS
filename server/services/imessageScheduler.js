/**
 * iMessage Sync Scheduler (#2151)
 *
 * Registers an interval job that periodically runs the incremental iMessage
 * ingestion (see imessageSync.js). Shape shared with the Signal/Spotify/YouTube
 * schedulers via `createSyncScheduler` (server/services/createSettingsGatedScheduler.js).
 *
 * OFF by default: the scheduler is only registered when the `imessage` instance
 * feature (and its `comms` group) is enabled AND the user has opted in via the
 * iMessage Settings drawer on Comms → Messages → iMessage
 * (`settings.imessage.enabled`). Reading chat.db needs macOS Full Disk Access,
 * so we never poll it silently. The interval, `enabled`, and instance feature
 * enablement are reconciled on every settings save by `createSyncScheduler`
 * (createSettingsGatedScheduler.js), and both are also re-read on every tick so
 * disabling mid-tick skips the run.
 *
 * No LLM calls happen on this path — ingestion is deterministic — so the
 * no-cold-bootstrap AI policy does not gate it; the opt-in is purely about Full
 * Disk Access + user intent.
 */

import { createSyncScheduler } from './createSettingsGatedScheduler.js';
import { getImessageConfig, runSync, readSyncState } from './imessageSync.js';

/**
 * Start the iMessage sync scheduler. No-ops when disabled in settings or when
 * the `imessage` instance feature is disabled.
 */
export const startImessageScheduler = createSyncScheduler({
  id: 'imessage-sync',
  label: 'iMessage',
  icon: '💬',
  source: 'imessageScheduler',
  featureId: 'imessage',
  getConfig: getImessageConfig,
  runSync,
  getLastRunAt: async () => (await readSyncState()).lastRunAt,
});
