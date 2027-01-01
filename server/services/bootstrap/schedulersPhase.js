/** Start configured schedulers, timers, and their startup recovery in registration order. */

import { startIdleReaper } from '../../lib/managedDaemon.js';
import { armCommissionScheduler } from '../bootstrapSequence.js';
import { startBackupScheduler } from '../backupScheduler.js';
import { startAutoUpdateScheduler } from '../autoUpdateScheduler.js';
import { startSoftwareAutoMaintenanceScheduler } from '../software/softwareAutoMaintenance.js';
import { startPrivacyRecheckScheduler } from '../privacy/privacyRecheckScheduler.js';
import { startMaintenanceRunScheduler } from '../maintenanceRun.js';
import { startNotificationResolveListener } from '../github/githubNotificationResolveTask.js';
import { startProjectReviewListener } from '../projectReview/projectReviewService.js';
import { startReferenceWatchCompletionListener } from '../cos/referenceWatchCompletion.js';
import { startSeriesAutopilotScheduler } from '../seriesAutopilotScheduler.js';
import { startCommissionScheduler } from '../creativeCommissions/scheduler.js';
import { failInterruptedSketches, takeMediaRating } from '../creativeSketches/store.js';
import { settleInterruptedResearch } from '../research/runs.js';
import { syncResearchSchedules } from '../research/schedules.js';
import { onMediaRating } from '../mediaAnnotations.js';
import { startEidoverseControllerSupervisor } from '../eidoverse/eidoverseControllerRuntime.js';
import { startImessageScheduler } from '../imessageScheduler.js';
import { startSignalScheduler } from '../signalScheduler.js';
import { startSpotifyScheduler } from '../spotifyScheduler.js';
import { startYoutubeScheduler } from '../youtubeScheduler.js';
import { startYoutubeCommentWatcher } from '../youtubeCommentWatcher.js';
import { startXSavedWatchScheduler } from '../xSavedScheduler.js';
import { startActivityDigestScheduler } from '../activityDigestScheduler.js';
import { startTwinEnrichmentScheduler } from '../twinEnrichmentScheduler.js';
import { startTasteMemoryScheduler } from '../digitalTwin/tasteMemoryScheduler.js';
import { startOrphanShellGc } from '../importerOrphanGc.js';
import { startImageRefsGc } from '../imageRefsGc.js';
import { startImageCleanTmpGc } from '../imageCleanTmpGc.js';
import { startSharedCopyGc } from '../sharedCopyGc.js';
import { startOrphanedPartialGc } from '../orphanedPartialGc.js';
import { startTribePurge } from '../tribePurge.js';
import { startScreenshotsGc } from '../screenshotsGc.js';
import { startContinuityReportFrameGc } from '../continuityAudit/reportFrameGc.js';
import { initBridge as initBrainMemoryBridge, refreshDailyLogMemories } from '../brain/brainMemoryBridge.js';
import { initBrainAskErasure } from '../brain/brainAskSources.js';
import { initConversationDuplicates } from '../brain/conversationDuplicates.js';
import { initConversationErasure } from '../brain/conversationErasure.js';
import { initObsidianMirror } from '../brain/brainJournal.js';
import { initDrillCache } from '../meatspace/meatspacePostDrillCache.js';
import { registerPostReminderSchedule } from '../meatspace/meatspacePostReminder.js';
import { registerAutobiographyReminderSchedule } from '../autobiographyReminder.js';
import { backfillAllCommissionFeedback } from '../creativeCommissions/store.js';
import { backfillProjectCommissionIds } from '../creativeCommissions/projectControl.js';
import { logFailureWithStack as logBootstrapFailure } from '../../lib/failureLogging.js';

export function startBackgroundSchedulers({ io, armHostedSessions }) {
  // Arm the managed-model-server idle reaper. Timer only — it reads timestamps
  // and may stop a PM2 process, and makes no AI provider call, so it is safe
  // under AGENTS.md's "No cold-bootstrap LLM calls". Off in practice until the
  // user sets an idle window (0 = never, the default).
  startIdleReaper();
  // Always-on count-only native telemetry; no provider calls or process actions.
  import('../fileDescriptorPressure.js')
    .then(({ startFileDescriptorPressureMonitor }) => startFileDescriptorPressureMonitor())
    .catch(err => logBootstrapFailure('❌ File descriptor pressure monitor init failed', err));
  // Arm the FableLoom hosted-session sweeper. Timer only — it walks in-memory
  // QR play sessions and tears down the ones past their TTL, making no AI
  // provider call, so it is safe under AGENTS.md's "No cold-bootstrap LLM calls".
  armHostedSessions({ io });
  // Initialize activity-digest scheduler — OFF by default; drafts daily-log
  // auto-summaries from the Human Activity timeline only when the user enables it
  // (Settings → Daily Log → Activity Digest). Silent + no LLM calls until then.
  startActivityDigestScheduler();
  // Initialize twin-enrichment scheduler — LLM-free daily rollup of observed
  // taste + chronotype evidence from the Human Activity timeline (#2156). No
  // provider calls.
  startTwinEnrichmentScheduler();
  // Learn taste from the user's own reactions, off until they turn it on in Digital Twin > Taste (#25739).
  startTasteMemoryScheduler().catch(err => logBootstrapFailure('❌ Taste memory scheduler init failed', err));
  // Initialize brain→memory bridge (mirrors brain data into CoS memory for semantic search)
  initBrainMemoryBridge();
  // Memory copies of old Daily Log days still quote Google events (#26186). Text only, no provider call.
  refreshDailyLogMemories().catch(err => logBootstrapFailure('❌ Daily Log memory refresh failed', err));
  // Deleting a Brain record also blanks its copies in saved Ask conversations.
  initBrainAskErasure();
  // Deleting an imported conversation on another machine also removes its text and images here.
  void initConversationErasure();
  // One memory per imported conversation, also for copies that arrive from another machine. No provider call at boot.
  void initConversationDuplicates();
  // Days that arrive from, or are deleted on, another machine reach the Obsidian mirror.
  initObsidianMirror();
  // Load any on-disk POST drill cache into memory. Does NOT trigger LLM calls —
  // cache fill only happens on explicit user request (see meatspacePostRoutes.js).
  initDrillCache().catch(err => logBootstrapFailure('❌ POST drill cache init failed', err));
  // Register the optional daily POST reminder (opt-in, off by default) if the
  // user has enabled it — deterministic cron nudge, no LLM calls.
  // catchUpMissedSlot: true so a reminder whose slot elapsed while the server
  // was down (or during a redeploy) still fires once we're back up, instead of
  // silently waiting for tomorrow's tick (#2015).
  registerPostReminderSchedule({ catchUpMissedSlot: true }).catch(err => logBootstrapFailure('❌ POST reminder init failed', err));
  // Register the optional daily autobiography story prompt (opt-in, off by
  // default, and only when the instance feature is on) — deterministic prompt
  // bank, no LLM calls. Same catch-up rationale as the POST reminder above.
  registerAutobiographyReminderSchedule({ catchUpMissedSlot: true }).catch(err => logBootstrapFailure('❌ Autobiography reminder init failed', err));
  // Initialize backup scheduler for daily data backups
  startBackupScheduler().catch(err => logBootstrapFailure('❌ Backup scheduler init failed', err));
  // Automatic PortOS self-update — OFF by default. When the user turns it on
  // (Update tab), it polls for a window in which the install is completely idle
  // and then runs the SAME update the matching button runs. Registering the
  // poll launches nothing by itself.
  startAutoUpdateScheduler(io).catch(err => logBootstrapFailure('❌ Auto-update scheduler init failed', err));
  // Opt-in unattended software maintenance (Settings → Software) — OFF by default
  // for master and every category toggle (ETHOS.md §4). Polls for idle windows and
  // dispatches through the same service actions a manual click uses; never makes
  // LLM calls and never restarts PortOS (`node`/`pm2`).
  startSoftwareAutoMaintenanceScheduler(io).catch(err => logBootstrapFailure('❌ Software auto-maintenance scheduler init failed', err));
  // Initialize Privacy Center opt-out recheck scheduler — OFF by default; only
  // re-runs the broker scan + opt-out pass when the user opts in via
  // Settings → Privacy (sanctioned scheduled-automation exception) (#2145).
  startPrivacyRecheckScheduler({ catchUpMissedSlot: true }).catch(err => logBootstrapFailure('❌ Privacy recheck scheduler init failed', err));
  // Maintenance runs (app Quality tab, Quality audit batch): arms a listener and
  // a slow sweep; dispatches only for a run the user started or scheduled.
  startMaintenanceRunScheduler();
  // GitHub inbox Resolve with agent (#13191): marks a thread done when the
  // agent run the operator started on it succeeds. Starts no agent itself.
  startNotificationResolveListener();
  // Film and Music Video Request review: settles a review run whose agent finished
  // or failed without reporting. Starts no agent itself.
  startProjectReviewListener().catch(err => logBootstrapFailure('❌ Director review listener init failed', err));
  startReferenceWatchCompletionListener();
  // Initialize Series Autopilot scheduler — OFF by default; registers a cron per
  // series only when the user configured + enabled one via Settings → Series
  // Autopilot. Each scheduled run still passes through the cos autonomy gate +
  // daily budget (sanctioned scheduled-automation exception) (#2174).
  startSeriesAutopilotScheduler().catch(err => logBootstrapFailure('❌ Series Autopilot scheduler init failed', err));
  // Autonomous Creation Engine (#2657) — arm a cron per enabled Creative
  // Commission. Boot only ARMS timers; nothing fires until a cadence elapses, and
  // each fire gates on creative autonomy `execute` + the daily cos budget (so an
  // `off`/`dry-run` install generates nothing). Sanctioned scheduled-automation.
  // The backfill is pure data movement (no LLM), idempotent, best-effort. The
  // scripts/migrations runner executes before the DB pool is up, so the data move
  // lives here (see the migration 194 registration stub); the table itself is
  // created by ensureSchema. Backfill-before-arm ordering lives in
  // bootstrapSequence.js.
  armCommissionScheduler({
    backfillCommissionFeedback: backfillAllCommissionFeedback,
    backfillProjectCommissionIds,
    startCommissionScheduler
  });
  onMediaRating(takeMediaRating);
  failInterruptedSketches().catch(err => logBootstrapFailure('❌ Interrupted sketches could not be settled', err));
  // A database write only: an interrupted research run is never started again.
  settleInterruptedResearch().catch(err => logBootstrapFailure('❌ Interrupted research could not be settled', err));
  // Arms a timer for each refresh schedule the user set, and none while web research is off.
  syncResearchSchedules().catch(err => logBootstrapFailure('❌ Research refresh scheduler failed', err));
  // Executable Eidoverse world controllers (#7456) — arm the supervisor only
  // when this install has at least one ARMED controller, so a world nobody has
  // built in registers nothing and logs nothing. Boot arms a timer and nothing
  // else: a controller step is synchronous by construction, so the tick path
  // cannot reach an AI provider at all, and no install steps until its own
  // cadence elapses.
  startEidoverseControllerSupervisor().catch(err => logBootstrapFailure('❌ Eidoverse controller supervisor arming failed', err));
  // OpenWorld's historical snapshot scheduler is retired with its UI. The
  // legacy read/capture routes remain available for old clients, but Eidoverse
  // is now the only automatic world projection path.
  // Initialize iMessage sync scheduler — OFF by default; only polls chat.db when
  // the user opts in from the iMessage Settings drawer on Comms → Messages → iMessage
  // (needs macOS Full Disk Access) (#2151).
  startImessageScheduler().catch(err => logBootstrapFailure('❌ iMessage sync scheduler init failed', err));
  // Initialize Signal sync scheduler — OFF by default; only reads the SQLCipher
  // chat DB (via the keychain-wrapped key) when the user opts in via
  // Settings → Signal (#2154).
  startSignalScheduler().catch(err => logBootstrapFailure('❌ Signal sync scheduler init failed', err));
  // Reconnect paired chat bridge accounts (#22244). Network logins only; no account means no work.
  import('../messageBridges/bridgeManager.js')
    .then(({ startMessageBridges }) => startMessageBridges(io))
    .catch(err => logBootstrapFailure('❌ Message bridges init failed', err));
  // Initialize Spotify sync scheduler — OFF by default; only polls the
  // recently-played API when the user connects Spotify + opts in via
  // Settings → Spotify (#2152).
  startSpotifyScheduler().catch(err => logBootstrapFailure('❌ Spotify sync scheduler init failed', err));
  // Initialize YouTube watch-history sync scheduler — OFF by default; only scrapes
  // the signed-in history page in the managed browser when the user opts in via
  // Settings → YouTube (#2153).
  startYoutubeScheduler().catch(err => logBootstrapFailure('❌ YouTube sync scheduler init failed', err));
  startYoutubeCommentWatcher().catch(err => logBootstrapFailure('❌ YouTube comment watcher init failed', err));
  // Comms → X → Likes & bookmarks: off per account until the owner enables it.
  startXSavedWatchScheduler();
  // Periodically GC orphan zero-issue/zero-canon importer shells left by an
  // abandoned analyze (issue #727).
  startOrphanShellGc();
  // Periodically GC orphan staged init/reference upload images that pile up in
  // data/image-refs on every i2i/edit render and are never cleaned up (issue #1214).
  startImageRefsGc();
  // Periodically GC the Image Cleaner's GPU-clean temp working files (init/render/
  // mask/original) that land in data/image-clean-tmp and are never long-lived
  // (issue #2264). Age-gate only — nothing here is referenced after the fetch.
  startImageCleanTmpGc();
  // Copies made without a location for an upload or a share.
  startSharedCopyGc();
  // Periodically GC leftover `${dest}.partial` files from resumable weight
  // downloads (issue #5855). Age-gated (7 days) so an overnight pause-and-resume
  // is not punished; in-flight spec-decode dests are also pinned. Fire-and-forget
  // like the other GCs — not part of the awaited warmStores pruneLegacyFiles
  // chain, so a large sweep cannot stall listen().
  startOrphanedPartialGc();
  // Erase Tribe people deleted more than 30 days ago — with their touchpoints,
  // identities, memory links and audit snapshots — and expire older tribe audit
  // snapshots (#8459). Deleting a contact must eventually erase a third party's data.
  startTribePurge();
  // Periodically expire images handed to agents via data/screenshots: shell
  // image drops after 7 days, other screenshots after 30 unless a live CoS task
  // still references them (issue #8461). Fails closed on an unreadable task store.
  startScreenshotsGc();
  startContinuityReportFrameGc();
}
