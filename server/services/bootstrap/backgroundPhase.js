/** Post-route background service initialization and media-queue-dependent startup hooks. */

import { adoptNpmGlobalBinDir } from '../../lib/npmGlobalBin.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { setUserCatalogTypes } from '../../lib/catalog/catalogTypes.js';
import { logFailureWithStack as logBootstrapFailure } from '../../lib/failureLogging.js';
import { logEidoverseStartupDeferred } from '../../lib/eidoverse/eidoverseStartupLog.js';
import { initCosAfterSpawner } from '../bootstrapSequence.js';
import { reconcileDeadOwnerReservations } from '../deadOwnerReservations.js';
import { startHarnessActionRecovery } from '../harnessActionRecovery.js';
import * as cos from '../cos/cos.js';
import * as telegram from '../telegram.js';
import * as telegramBridge from '../telegramBridge.js';
import { getSettings as getInitSettings } from '../settings.js';
import { readUserTypes as readUserTypeSlice } from '../catalogUserTypes/store.js';
import { getVoiceConfig } from '../voice/config.js';
import { reconcile as reconcileVoice } from '../voice/bootstrap.js';
import { initVoiceTimers } from '../voice/timers.js';
import { startUpdateScheduler, clearStaleUpdateInProgress, processUpdateMarker } from '../updateChecker.js';
import { captureBootCommit } from '../installState.js';
import { restoreLoops } from '../loops.js';
import { recoverStuckAnalyses } from '../writersRoom/analysisSnapshots.js';
import { recoverStuckGeneratingStages, recoverStuckAutoRuns, recoverStuckAutopilots } from '../pipeline/recovery.js';
import { requireAutonomousJobIncidentCleanup, requireMusicVideoRecovery } from '../bootHookRegistry.js';
import { recoverInterruptedBlenderModels, recoverInterruptedImageTo3dModels, recoverInterruptedThreejsModels } from '../modelRecovery.js';
import { initSpriteLocalAnimationHook } from '../sprites/localAnimationJobHook.js';
import { initMortalLoomStore } from '../mortalLoomStore.js';
import { initCatalogUniverseFiling } from '../catalog/catalogUniverseFiling.js';
import { startHostedSessionSweep } from '../fableLoom/hostedSessionRegistry.js';
import { initImageGenQuotaHook } from '../imageGenQuota.js';
import { isInstanceFeatureEnabled } from '../instanceFeatures.js';
import { startBackgroundSchedulers } from './schedulersPhase.js';

/**
 * Fire-and-forget service inits + scheduler arming. None of these block the
 * server from listening; each logs its own failure and the boot continues.
 */
export const startBackgroundServices = ({ spawnerReady, io, httpsEnabled, port }, {
  armHostedSessions = startHostedSessionSweep
} = {}) => {
  // A crashed process leaks settled reservations that finish() never reached.
  // Stamp uncertain publications before later boot steps read the journal.
  // Ordinary publication stamping is synchronous before backup recovery waits
  // for orphaned children. Smoke boot skips this whole function.
  reconcileDeadOwnerReservations()
    .then(() => import('../../lib/backupSnapshotBoundary.js'))
    .then(({ recoverDeadBackupCut }) => recoverDeadBackupCut())
    .catch(err => logBootstrapFailure('❌ Interrupted backup recovery failed', err));
  // Detached-launch writer records a restart stranded would otherwise block the
  // database cutover preflight; sweep the proven-quiescent ones. File I/O and
  // `ps` only, no provider calls.
  import('../../lib/detachedSpawn.js')
    .then(({ sweepQuiescentWriters }) => sweepQuiescentWriters())
    .then(({ retired, skipped }) => console.log(skipped
      ? `⏭️ Detached writer sweep skipped (${skipped})`
      : `🧹 Detached writer sweep retired ${retired} quiescent record(s)`))
    .catch((err) => logBootstrapFailure('❌ Detached writer sweep failed', err));
  startHarnessActionRecovery();

  // Keep the opt-in agent API key file current (Settings > Security). A no-op
  // beyond one settings read while the key is off. Disabled under smoke boot
  // with the rest of this function, so a smoke run never writes to $HOME.
  import('../agent/agentKey.js')
    .then(({ initAgentKey }) => initAgentKey({ httpsEnabled, port }))
    .catch((err) => logBootstrapFailure('❌ Agent API key init failed', err));

  // Put npm's global bin directory on PATH before anything spawns a provider
  // CLI. npm's prefix need not be the directory the host's Node installer put
  // on PATH, and a CLI installed there is invisible to the bare-name spawn a
  // TUI provider uses until it is adopted. One `npm prefix -g` child, never an
  // AI provider call — safe under AGENTS.md's no-cold-bootstrap rule, on the
  // same footing as the `--version` probes providerPrerequisites.js already
  // runs. The CoS runner is a separate process and adopts it separately.
  adoptNpmGlobalBinDir().catch((err) => logBootstrapFailure('❌ npm global bin adoption failed', err));

  // Explicit call (not a module-level side effect) so test imports of cos.js
  // don't spin up its event listeners and timers. The spawner gate itself lives
  // in bootstrapSequence.js.
  initCosAfterSpawner({ spawnerReady, initCos: () => cos.init(), isStopping: isHostShuttingDown });

  // Restore only an installed, opted-in world, then its bridge, resident
  // presence, and pending design. No install, download, or AI provider call.
  // startBackgroundServices is disabled during smoke boot.
  import('../eidoverse/eidoverseRuntime.js')
    .then(({ reconcileEidoverseRuntime }) => reconcileEidoverseRuntime())
    .then((result) => {
      if (result.running) console.log('🌐 Eidoverse runtime and resident presence restored');
    })
    .catch(logEidoverseStartupDeferred);

  // Stitch Loop reporting: a daily timer exists only while the off-by-default
  // `stitch-loop` feature is on; toggles reconcile through settings events.
  import('../portosMetrics/stitchReporting.js')
    .then(({ startStitchReportingSchedule }) => startStitchReportingSchedule())
    .catch(err => logBootstrapFailure('⚠️ Stitch Loop reporting schedule deferred', err));
  import('../stitchBrowser/automation.js')
    .then(({ startStitchBrowserSchedule }) => startStitchBrowserSchedule())
    .catch(err => logBootstrapFailure('⚠️ Stitch browser schedule deferred', err));

  // Docker containment (#12844): sweep containers/volumes a crash or restart
  // left behind — only when the user turned the feature on, so a fresh install
  // makes no Docker call at boot.
  import('../dockerContainment.js')
    .then(async ({ reconcileDockerContainment }) => {
      if (await isInstanceFeatureEnabled('docker-containment')) await reconcileDockerContainment({ enabled: true, reason: 'boot' });
    })
    .catch(err => logBootstrapFailure('⚠️ Docker containment boot reconcile deferred', err));

  // Blender setup: re-run the saved configuration's own check when it last
  // passed and has not changed, so the lane is ready without a manual check
  // after every restart. PortOS's synthetic probe scripts and fixed test scene
  // only (no project code, no provider call); an install that never passed a
  // check starts no process here.
  import('../codeAnimation/execution.js')
    .then(({ rearmCodeAnimationExecution }) => rearmCodeAnimationExecution())
    .catch(err => logBootstrapFailure('❌ Blender setup re-check failed', err));

  // Film batches a restart interrupted (Music Video, Code Animation, World Builder): the owner queued
  // these shots, and they render on this machine.
  import('../film/bootResume.js')
    .then(({ scheduleFilmBatchResume }) => scheduleFilmBatchResume())
    .catch(err => logBootstrapFailure('❌ Film batch recovery failed', err));

  // Inbox recovery is deferred until after initSyncLog() (see the ensureSelf chain
  // in runBootSequence) — it mutates inbox entries, which are now synced brain
  // records, so its inbox writes append to sync_log.jsonl and MUST run
  // after the log's currentSeq is loaded, or they'd write low/duplicate sequence
  // numbers and corrupt peer cursors.
  recoverStuckAnalyses().catch(err => logBootstrapFailure('❌ Writers Room recovery failed', err));
  recoverStuckGeneratingStages().catch(err => logBootstrapFailure('❌ Pipeline text-stage recovery failed', err));
  recoverStuckAutoRuns().catch(err => logBootstrapFailure('❌ Pipeline auto-run recovery failed', err));
  recoverStuckAutopilots().catch(err => logBootstrapFailure('❌ Pipeline autopilot recovery failed', err));
  // Registered in registerBootHooks() above. The render pipeline is not a static boot import (#17692).
  const musicVideoRecovery = requireMusicVideoRecovery();
  musicVideoRecovery.recoverRenders().catch(err => logBootstrapFailure('❌ Music Video recovery failed', err));
  musicVideoRecovery.recoverExcerpts().catch(err => logBootstrapFailure('❌ Music Video excerpt recovery failed', err));
  musicVideoRecovery.recoverSongRevisions().catch(err => logBootstrapFailure('❌ Music Video song revision recovery failed', err));
  requireAutonomousJobIncidentCleanup()().catch(err => logBootstrapFailure('❌ Autonomous job incident notification cleanup failed', err));
  // A provider child cannot survive a server restart. Make interrupted
  // Three.js generations retryable; this is state recovery only, never a
  // cold-bootstrap provider call.
  recoverInterruptedThreejsModels().catch(err => logBootstrapFailure('❌ Three.js model recovery failed', err));
  recoverInterruptedImageTo3dModels().catch(err => logBootstrapFailure('❌ Image-to-3D model recovery failed', err));
  recoverInterruptedBlenderModels().catch(err => logBootstrapFailure('❌ Blender model recovery failed', err));
  startBackgroundSchedulers({ io, armHostedSessions });
  // Warm the catalog user-type registry from the user-type store (Postgres as of
  // #1001; the settings.json slice under the escape hatch) before any catalog
  // request can land, so user-defined types validate + mint ids immediately on
  // boot. The store's PG backend self-runs ensureSchema + the one-time settings→DB
  // import, so this is safe even though it fires before the boot DB gate. No
  // settings:updated listener anymore: the registry's only writers are the
  // `/api/catalog/types` routes and the sync merge, both of which call
  // setUserCatalogTypes(next) directly — a settings save no longer touches types,
  // and a listener reading the now-absent settings key would wipe the registry.
  readUserTypeSlice()
    .then(list => setUserCatalogTypes(Array.isArray(list) ? list : []))
    .catch(err => logBootstrapFailure('❌ Catalog user-type warm failed', err));
  // Initialize Telegram (manual bot or MCP bridge based on settings)
  getInitSettings().then(s => {
    if (s.telegram?.method === 'mcp-bridge') {
      telegramBridge.init().catch(err => logBootstrapFailure('❌ TG Bridge init failed', err));
    } else {
      telegram.init().catch(err => logBootstrapFailure('❌ Telegram init failed', err));
    }
  }).catch(err => logBootstrapFailure('❌ Telegram settings read failed', err));
  // Reconcile voice stack (start portos-whisper if voice.enabled)
  getVoiceConfig().then(cfg => reconcileVoice(cfg, { allowSetup: false })).catch(err => logBootstrapFailure('❌ Voice reconcile failed', err));
  // Re-arm any voice timers that survived a restart (independent of voice.enabled —
  // a pending reminder should still fire even if voice is currently off).
  initVoiceTimers().catch(err => logBootstrapFailure('❌ Voice timer init failed', err));
  // Check for update completion marker from a previous update cycle. The full
  // read/validate/record/cleanup lifecycle lives in updateChecker.js.
  processUpdateMarker().catch(err => logBootstrapFailure('❌ Update marker processing failed', err));

  // Record an update that finished while the server was down, and clear a stale updateInProgress
  clearStaleUpdateInProgress().catch(err => logBootstrapFailure('❌ Stale update recovery failed', err));

  // Capture the commit this process booted at, so /api/update/status can detect
  // a bare `git pull` that advanced on-disk HEAD without restarting (issue #1779).
  // Best-effort — a tarball/non-git install just yields no boot commit.
  captureBootCommit().catch(err => logBootstrapFailure('❌ Boot commit capture failed', err));

  // Start periodic update checker (checks GitHub releases every 30 min)
  startUpdateScheduler();

  // Restore any active loops from previous session
  restoreLoops().catch(err => logBootstrapFailure('❌ Loop restore failed', err));

  // One-time disk scan (no provider calls): file downloads already on this
  // machine into the shared "External" media collection.
  import('../externalMediaCollection.js')
    .then(m => m.backfillExternalMediaCollection())
    .catch(err => logBootstrapFailure('❌ External collection backfill failed', err));
};

/** Wire startup observers once the media queue has restored its persisted jobs. */
export const initMediaJobDependentHooks = () => {
  // These operate on the restored archive, catalog events and generator quota
  // events respectively. None can wait for a tagged media-queue completion.
  initSpriteLocalAnimationHook();
  initCatalogUniverseFiling();
  initImageGenQuotaHook();
  // Best-effort pre-materialize the MortalLoom iCloud store so the
  // dashboard's proactive-alerts poll (and other readers) don't trigger
  // on-demand downloads that surface as EAGAIN. `brctl download` only
  // materializes the file — it does not pin against future eviction, so
  // the retry-on-EAGAIN path inside the store is what guarantees the
  // hardening. Fire-and-forget — failures are logged.
  initMortalLoomStore().catch((err) => {
    logBootstrapFailure('⚠️ MortalLoom store init failed', err, console.warn);
  });
};
