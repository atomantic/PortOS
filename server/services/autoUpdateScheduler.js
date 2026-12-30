/**
 * Unattended PortOS self-update, gated on actual running work.
 *
 * The contract, in order — every gate must pass on the SAME tick:
 *
 *   1. The feature is on (`settings.autoUpdate.enabled`).
 *   2. At least `minIntervalHours` have passed since the last update landed.
 *      During cooldown, main may only reconcile a checkout already advanced
 *      on disk. That repair never pulls new commits.
 *   3. There is actually something to update to — a newer release tag on the
 *      `release` channel, or on the `main` channel a commit that CI passed and
 *      this checkout lacks. Nothing to do is a no-op, not a restart.
 *   4. The checkout is on the default branch and clean, or is one mechanical
 *      repair away (`updateRepoReadiness.js`). What no script may safely fix
 *      queues a CoS agent, once it has stopped changing, and waits.
 *   5. The upgrade is not breaking: no major-version step and no incoming
 *      commit marked `!`/`BREAKING CHANGE:`. Those can retire a feature and
 *      delete its data, so a human accepts them after reading the notes.
 *   6. No work is running. Durable queued jobs/messages remain queued across
 *      restart; the Live activity snapshot supplies the running blockers.
 *
 * Nothing on disk is WRITTEN until every one of those has passed: the checkout
 * repairs run after the idle gate, never before it.
 *
 * Then it performs EXACTLY the action the matching button performs, through the
 * same service the button reaches. This is not a second update implementation:
 * `release` calls `startPortosSelfUpdate` (what `POST /api/update/execute`
 * calls) and `main` calls `runAppUpdate` (what the `app:update` socket handler
 * calls). Every preflight refusal, lock, and launch rule therefore applies
 * unchanged, including the ones that exist because this process does not
 * survive the script it launches.
 *
 * This is a user-configured scheduled automation — the sanctioned exception in
 * the AI Provider Usage Policy — and it makes no provider call of its own. The
 * one that can occur is the repair agent in step 4, which is itself switchable.
 */

import { emitToOperatorsOn } from './socketIo.js';
import { onSystemActivity, SYSTEM_ACTIVITY_COALESCE_MS } from './systemActivityNotify.js';
import { join, resolve } from 'node:path';
import { PATHS } from '../lib/fileUtils.js';
import { execGit } from '../lib/execGit.js';
import { createSettingsGatedScheduler } from './createSettingsGatedScheduler.js';
import { getSettings } from './settings.js';
import { getSystemActivity } from './activeProcessing.js';
import { startPortosSelfUpdate } from './portosSelfUpdate.js';
import { runAppUpdate } from './appUpdateRunner.js';
import { checkUpdateRepoReadiness, prepareUpdateRepo, queueRepoRepairTask, readRepoRepairFingerprint } from './updateRepoReadiness.js';
import * as updateChecker from './updateChecker.js';
import { describeActivityBlockers, updateHoldingActivity } from '../lib/systemIdle.js';
import { resolveAutoUpdateConfig } from '../lib/sharedSchemas.js';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { crossesMajorVersion } from '../lib/versionUtils.js';

/** How often the scheduler looks for an idle window once it is armed. */
const AUTO_UPDATE_POLL_INTERVAL_MS = 5 * 60 * 1000;
const RECONCILE_RETRY_MS = 30 * 60 * 1000;
const ACTIVITY_RECHECK_MIN_INTERVAL_MS = 1000;
// How long a blocked checkout must hold one state before a repair is queued. A
// person or interactive session editing it is invisible to the agent registry,
// and a contract that captures a draft they then drop can never be satisfied.
const REPAIR_SETTLE_MS = 30 * 60 * 1000;

// The Socket.IO server, captured at boot so the scheduler's run emits the same
// `portos:update:*` / `app:update:*` frames a click would — a user watching the
// Update page sees the automatic run stream like any other.
let ioRef = null;

// Payload-free invalidations: never broadcast configuration, repo paths or
// activity records. A short fixed window bounds bursts without starving reads.
let statusTimer = null;
let configSignature = null;
let repoWatcher = null;
let watcherStart = null;

// Activity-driven recheck state: only armed when a tick stood down solely
// because work was running. Coalesces bursts and checks at most once per
// second, verifying idle before running a full tick (so busy bursts never
// trigger git fetch or GitHub calls).
let activeTick = null;
let unsubscribeActivity = null;
let activityTimer = null;
let activityCheckInFlight = false;
let activityRecheckPending = false;
let lastActivityCheckAt = 0;
let watchGeneration = 0;

function invalidateStatus() {
  if (!ioRef || statusTimer) return;
  statusTimer = setTimeout(() => {
    statusTimer = null;
    try {
      emitToOperatorsOn(ioRef, 'portos:auto-update:changed', {});
    } catch (err) {
      console.error(`❌ Auto-update status notify failed: ${err.message}`);
    }
  }, 100);
  statusTimer.unref?.();
}

// Git operations performed outside PortOS have no service event. Watch only
// committed ref metadata, including worktree/common-dir layouts. Exclude index:
// git status itself can refresh it, which would make a read/notify feedback loop.
// Working-tree-only edits reconcile on activity, scheduler ticks and tab show.
//
// watchPaths always listens for errors on its native handles: on Windows,
// deleting a watched ref directory (git prunes `refs/heads/<prefix>/` once a
// worktree branch is deleted) emits EPERM, which would otherwise be an uncaught
// exception that exits the server.
async function watchRepoChanges() {
  const [{ stdout: gitDir }, { stdout: commonDir }] = await Promise.all([
    execGit(['rev-parse', '--absolute-git-dir'], PATHS.root),
    execGit(['rev-parse', '--git-common-dir'], PATHS.root),
  ]);
  const roots = [...new Set([gitDir.trim(), resolve(PATHS.root, commonDir.trim())])];
  // Deferred: the boot import closure is capped (lib/importScoping.test.js).
  const { watchPaths } = await import('../lib/fsWatcher.js');
  repoWatcher = watchPaths(roots.flatMap(root => [
    join(root, 'HEAD'), join(root, 'refs'), join(root, 'packed-refs'),
  ]), { ignoreInitial: true, persistent: true, ignored: /\.lock$/ });
  repoWatcher.on('all', invalidateStatus);
  repoWatcher.on('error', err => console.error(`❌ Auto-update repo watcher failed: ${err.message}`));
}

/**
 * When the clock for the minimum interval starts.
 *
 * `lastRunAt` first (this scheduler's own last launch), then the last recorded
 * update result — which covers an update the USER ran, so a manual update also
 * resets the interval rather than leaving an automatic one queued behind it.
 * `armedAt` is the fallback for an install that has never updated: without it
 * the interval would be measured from the epoch and the first tick after
 * enabling would fire immediately.
 *
 * Deliberately does NOT fold in a repair-agent dispatch (`repairQueuedAt`,
 * see `repairDispatchDue` below): this baseline gates the WHOLE tick,
 * including the update itself, before the checkout is even read. Blending
 * the two would mean a checkout the repair agent fixed in five minutes still
 * could not update for the rest of the interval — breaking the documented
 * promise that PortOS resumes automatically once the checkout is clean.
 */
export function updateBaselineAt(runtime, lastUpdateResult, now = Date.now()) {
  const candidates = [runtime?.lastRunAt, lastUpdateResult?.completedAt, runtime?.armedAt]
    .map((value) => (typeof value === 'string' ? Date.parse(value) : NaN))
    .filter((value) => Number.isFinite(value));
  return candidates.length ? Math.max(...candidates) : now;
}

/**
 * Whether enough time has passed since the last repair-agent DISPATCH to
 * queue another one. A separate gate from `updateBaselineAt` on purpose
 * (#7468): this one only throttles re-queueing a repair agent for a checkout
 * it could not fix, so it must never hold back the update tick itself once
 * the checkout is actually clean. Reuses the same `minIntervalMs` the update
 * cooldown uses — there is no separate configured interval for this, and
 * reusing it keeps "one dispatch per cooldown window" in one place.
 */
export function repairDispatchDue(runtime, minIntervalMs, now = Date.now()) {
  const queuedAt = typeof runtime?.repairQueuedAt === 'string' ? Date.parse(runtime.repairQueuedAt) : NaN;
  if (!Number.isFinite(queuedAt)) return true;
  return now - queuedAt >= minIntervalMs;
}

/**
 * Is the only thing standing between this checkout and readiness something
 * `prepareUpdateRepo` can mechanically fix? Those are not worth waking an agent
 * for, and they are not a reason to stand down — they are handled after the
 * idle gate.
 */
const isRepairableOnly = (verdict) => verdict.reasons.length === 0 && verdict.repairable.length > 0;

/**
 * Runtime-write failure tracking (bounded, transition-based).
 *
 * `recordAutoUpdateRuntime` persists to the same `update.json` every write
 * below lands in, so it fails for reasons that have nothing to do with what
 * the update pipeline is waiting on (a full disk, a permissions change under
 * `data/`, a corrupted state file). Every call site here used to discard that
 * rejection with `.catch(() => undefined)`, which made a real persistence
 * outage indistinguishable from "nothing to report" — the defect this module
 * exists to close. Tracked per OPERATION so one stuck write doesn't drown a
 * healthy one, and logged only on the transition into/out of failure so a
 * broken disk doesn't flood the log every five-minute tick.
 */
const failingRuntimeWrites = new Set();

/**
 * Write a patch to the auto-update runtime record. Never throws — logs (once
 * per operation, not per tick) on failure and on recovery.
 *
 * @returns {Promise<boolean>} whether the write landed.
 */
async function writeRuntime(patch, operation) {
  return updateChecker.recordAutoUpdateRuntime(patch).then(
    () => {
      invalidateStatus();
      if (failingRuntimeWrites.delete(operation)) {
        console.log(`✅ Auto-update runtime write recovered (${operation})`);
      }
      return true;
    },
    (err) => {
      if (!failingRuntimeWrites.has(operation)) {
        failingRuntimeWrites.add(operation);
        // `err.code` (ENOSPC, EACCES, …) over `err.message`, which for an fs
        // error embeds the full local path. Guard against a non-Error reject.
        console.error(`❌ Auto-update runtime write failed (${operation}): ${err?.code || err?.message || String(err)}`);
      }
      return false;
    },
  );
}

/** Record every skip, but log only when the reason changes. */
let lastLoggedSkip = null;
async function standDown(reason, detail) {
  const line = detail ? `${reason}: ${detail}` : reason;
  if (reason !== lastLoggedSkip) {
    console.log(`🕒 Auto-update standing by — ${line}`);
    lastLoggedSkip = reason;
  }
  await writeRuntime({
    lastSkip: { reason, detail: detail || null, at: new Date().toISOString() },
  }, 'skip');
  return { ran: false, reason, detail: detail || null };
}

const shortSha = (sha) => sha.slice(0, 10);

/**
 * Is there anything to update TO on this channel?
 *
 * @returns {Promise<{available: boolean, detail: string, reason?: string, commit?: string|null}>}
 *   `commit` pins a `main` update; without one it follows origin's default branch.
 */
async function updateAvailableFor(channel, status, verdict) {
  if (channel === 'release') {
    if (status.updateAvailable) return { available: true, detail: `release v${status.latestRelease?.version}` };
    return { available: false, detail: 'no newer release' };
  }
  // `main`: `verdict.behind` is the count of commits this checkout is missing —
  // measured after a real fetch, so it cannot report a stale "up to date" and
  // skip a real update.
  let waiting = null;
  if (verdict.behind > 0) {
    const { ciPassedTarget, readCiFailedCommit } = await import('./ciPassedCommit.js'); // deferred: boot closure is capped
    const target = await ciPassedTarget(verdict.defaultBranch);
    if (target.unknown) return { available: false, reason: 'ci-check-unavailable', detail: target.unknown };
    if (!target.waiting) {
      const detail = target.commit
        ? `${shortSha(target.commit)}, the newest commit CI passed`
        : `${verdict.behind} commit(s) behind origin/${verdict.defaultBranch}`;
      return { available: true, detail, commit: target.commit };
    }
    const failed = await readCiFailedCommit(verdict.defaultBranch);
    waiting = verdict.behind === 1 ? '1 newer commit waits for CI' : `${verdict.behind} newer commits wait for CI`;
    if (failed) waiting += `. CI failed on ${shortSha(failed)}, so they wait until a newer commit passes`;
  }
  // An install whose code is ahead of what is RUNNING (a bare `git pull`) has
  // already been updated on disk; `installState.outOfSync` catches that. A
  // fast-forward under agent work (`ensureLatest`) can also leave new lockfiles
  // without a reinstall, which the update's install step reconciles (#17511).
  let repair = status.installState?.outOfSync ? 'install out of sync with the checked-out code' : null;
  if (!repair) {
    const { isDependencyReconcilePending } = await import('../../scripts/lib/dependencyReconcile.js'); // deferred: boot closure is capped
    if (isDependencyReconcilePending(PATHS.data)) repair = 'dependency reconcile pending after a lockfile change';
  }
  if (!repair) {
    return waiting
      ? { available: false, reason: 'waiting-for-ci', detail: waiting }
      : { available: false, detail: `up to date with origin/${verdict.defaultBranch || 'default'}` };
  }
  // A repair run must not pull anything: pin it to what is already checked out.
  const tip = await execGit(['rev-parse', `refs/heads/${verdict.defaultBranch}`], PATHS.root, { ignoreExitCode: true }).catch(() => null);
  const commit = tip?.exitCode === 0 ? tip.stdout.trim() : '';
  if (!/^[0-9a-f]{40}$/.test(commit)) return { available: false, reason: 'ci-check-unavailable', detail: 'could not read the checked-out revision' };
  return { available: true, detail: repair, commit };
}

const MANUAL_UPDATE_HINT = 'read the release notes and update manually from the Update tab';

/**
 * Is the pending upgrade one a human must accept? A major release, or incoming
 * commits that mark a breaking change, can retire a feature and delete its data,
 * and the release notes on the Update tab are where that is announced. An
 * unreadable version or commit range refuses too: "could not tell" is not "safe".
 * On `main` only the commits up to the chosen one count.
 *
 * @returns {Promise<{reason: string, detail: string}|null>}
 */
async function breakingUpgradeFor(channel, status, verdict, commit) {
  if (channel === 'release') {
    const target = status.latestRelease?.version;
    const crosses = crossesMajorVersion(status.currentVersion, target);
    if (crosses === null) return { reason: 'version-unknown', detail: `cannot compare v${status.currentVersion} with v${target}` };
    return crosses ? { reason: 'major-release', detail: `v${target} is a major release; ${MANUAL_UPDATE_HINT}` } : null;
  }
  const { breakingChangeUpTo } = await import('./ciPassedCommit.js'); // deferred: boot closure is capped
  const breaking = await breakingChangeUpTo(commit || `origin/${verdict.defaultBranch}`, status.currentVersion);
  if (!breaking || !['major-release', 'breaking-change'].includes(breaking.reason)) return breaking;
  return { ...breaking, detail: `${breaking.detail}; ${MANUAL_UPDATE_HINT}` };
}

/** A failed checkout read is a refusal, never a ready checkout. */
const readRepo = (fetch) => checkUpdateRepoReadiness({ fetch })
  .catch((err) => ({ ready: false, needsAgent: false, reasons: ['git-unreadable'], summary: err.message, repairable: [] }));

/** Restart the settle clock on `fingerprint`; a null one stops it. */
async function setRepairSettle(runtime, fingerprint) {
  if (!fingerprint && !runtime.repairSettle) return;
  const repairSettle = fingerprint ? { fingerprint, since: new Date().toISOString() } : null;
  await writeRuntime({ repairSettle }, 'repair-settle');
}

/**
 * Queue the repair agent for a checkout no script may fix, once it has held one
 * state for `REPAIR_SETTLE_MS` and at most once per cooldown window.
 */
async function queueRepairIfDue(read, config, runtime, now) {
  // A live owner (or an unreadable owner registry) means the repair agent could
  // only stand down — the claim-ownership coordinator refuses it while another
  // agent holds the checkout. Dispatching anyway would burn the repair cooldown
  // on a run that cannot act; defer until the owners release the checkout.
  const ownerHoldsCheckout = read.reasons?.includes('agent-at-work') || read.reasons?.includes('agent-check-unreadable');
  if (!read.needsAgent || ownerHoldsCheckout || !config.resolveBlockersWithAgent) return setRepairSettle(runtime, null);

  const fingerprint = await readRepoRepairFingerprint(read);
  if (!fingerprint || fingerprint !== runtime.repairSettle?.fingerprint) return setRepairSettle(runtime, fingerprint);
  const since = Date.parse(runtime.repairSettle.since);
  if (!Number.isFinite(since)) return setRepairSettle(runtime, fingerprint);
  if (now - since < REPAIR_SETTLE_MS || !repairDispatchDue(runtime, config.minIntervalMs, now)) return;

  const task = await queueRepoRepairTask(read, { expectedFingerprint: fingerprint });
  if (task?.changedTo !== undefined) return setRepairSettle(runtime, task.changedTo);
  // Stamp only on a REAL dispatch. `addTask`'s dedup (cosTaskStore.js)
  // only collapses repeat ticks onto one task while that task stays open
  // — once the agent completes (fixed or not), the task flips to
  // `completed` and the very next tick would queue a fresh one with
  // nothing else to stop it. `repairDispatchDue` above makes a stand-down
  // cost one dispatch per cooldown window instead of one per 5-minute
  // tick; stamping unconditionally here (including on a failed enqueue,
  // where `task` is null) would lock out every retry for the same
  // window while nothing was actually queued.
  if (task?.id) {
    await writeRuntime({ repairQueuedAt: new Date().toISOString() }, 'repair-queued');
  }
}

function disarmIdleWatch() {
  watchGeneration += 1;
  unsubscribeActivity?.();
  unsubscribeActivity = null;
  if (activityTimer) {
    clearTimeout(activityTimer);
    activityTimer = null;
  }
  activityRecheckPending = false;
}

function scheduleActivityCheck() {
  if (!unsubscribeActivity || activityTimer) return;
  if (activityCheckInFlight || activeTick) {
    activityRecheckPending = true;
    return;
  }
  const sinceLast = Date.now() - lastActivityCheckAt;
  const delay = Math.max(SYSTEM_ACTIVITY_COALESCE_MS, ACTIVITY_RECHECK_MIN_INTERVAL_MS - sinceLast);
  activityTimer = setTimeout(() => {
    activityTimer = null;
    void runActivityCheck();
  }, delay);
  activityTimer.unref?.();
}

function armIdleWatch() {
  if (!unsubscribeActivity) {
    unsubscribeActivity = onSystemActivity(scheduleActivityCheck);
  }
  if (activityRecheckPending) {
    activityRecheckPending = false;
    scheduleActivityCheck();
  }
}

async function runActivityCheck() {
  if (!unsubscribeActivity || activityCheckInFlight) return;
  if (activeTick) {
    activityRecheckPending = true;
    return;
  }
  activityCheckInFlight = true;
  lastActivityCheckAt = Date.now();
  const gen = watchGeneration;
  try {
    const processing = await getSystemActivity().catch(() => null);
    if (!unsubscribeActivity || gen !== watchGeneration) return;
    const blockers = updateHoldingActivity(processing?.activity)?.blockers;
    if (!blockers || blockers.length) return;
    await runAutoUpdateTick();
  } catch (err) {
    console.error(`❌ Auto-update activity check failed: ${err.message}`);
  } finally {
    activityCheckInFlight = false;
    if (unsubscribeActivity && activityRecheckPending) {
      activityRecheckPending = false;
      scheduleActivityCheck();
    }
  }
}

/**
 * The tail both paths share: idle gate, checkout preparation, launch and record.
 *
 * @param {object} options
 * @param {object} options.config
 * @param {string} options.detail - what this run is updating to.
 * @param {() => Promise<{verdict: object, actions: string[]}>} options.prepare - runs only after the idle gate.
 * @param {() => Promise<{ok: boolean, message?: string}>} options.launch
 */
async function runIdleGatedLaunch({ config, detail, prepare, launch }) {
  // Idle is checked immediately before anything is written, so the window it
  // reports is as close as this can get to the window the update runs in. The
  // update path's own preflight re-checks the agent and Persistent Mind halves
  // under the update lock — this gate is broader (renders, queued work), not a
  // replacement for it.
  // Subscribe before reading the activity snapshot so a completion announced
  // while the snapshot or stand-down write is still in flight is not missed.
  let sawActivity = false;
  let stoodDownBusy = false;
  const unsub = onSystemActivity(() => { sawActivity = true; });
  try {
    const processing = await getSystemActivity().catch(() => null);
    const blockers = updateHoldingActivity(processing?.activity)?.blockers;
    if (!blockers) return standDown('activity-unknown', 'could not read the activity snapshot');
    if (blockers.length) {
      stoodDownBusy = true;
      return await standDown('busy', describeActivityBlockers(blockers));
    }
  } finally {
    unsub();
    if (stoodDownBusy && sawActivity) activityRecheckPending = true;
  }

  const { verdict, actions } = await prepare();
  if (!verdict.ready) return standDown('repo-not-ready', verdict.summary);
  if (actions.length) console.log(`🧹 Auto-update prepared the checkout: ${actions.join(', ')}`);

  lastLoggedSkip = null;
  console.log(`⬆️ Auto-update starting (${config.channel} channel) — ${detail}`);
  await writeRuntime({
    lastAttemptAt: new Date().toISOString(),
    lastSkip: null,
  }, 'attempt');

  const outcome = await launch().catch((err) => ({ ok: false, message: err.message }));
  if (!outcome.ok) {
    console.error(`❌ Auto-update could not start: ${outcome.message}`);
    await writeRuntime({ lastOutcome: `failed: ${outcome.message}` }, 'outcome');
    return { ran: false, reason: 'launch-failed', detail: outcome.message, channel: config.channel };
  }

  // `lastRunAt` is stamped at the LAUNCH, not at a completion this process will
  // not live to see: update.sh pm2-deletes this server partway through. Without
  // it, a restart that lands before the update result is recorded would find
  // the interval already elapsed and immediately launch a second update.
  //
  // The launch has already happened by this point — the maintenance journal's
  // update reservation (taken inside `launch`, not here) is what actually
  // prevents a second dispatch, not this bookkeeping write. If IT fails, the
  // launch itself must not be undone or retried; the tick result just carries
  // a degradation flag so callers know the runtime record may be stale until a
  // later write succeeds.
  const recorded = await writeRuntime({
    lastRunAt: new Date().toISOString(),
    lastOutcome: `started (${config.channel})`,
  }, 'launch-record');
  return {
    ran: true,
    channel: config.channel,
    detail,
    ...(recorded ? {} : { persistenceWarning: 'launched, but could not record it — cooldown timing may be stale until the next successful write' }),
  };
}

/**
 * The only thing allowed during cooldown: on `main`, run code a bare `git pull`
 * already put on disk. It never fetches, changes branches, repairs the index,
 * dispatches an agent or declines an upgrade — the normal scheduled tick can
 * still do those later.
 */
async function tryCooldownLocalReconcile({ config, runtime, lastUpdateResult, now, cooldown, io }) {
  if (config.channel !== 'main') return cooldown();
  const attemptTimes = [runtime.lastAttemptAt, lastUpdateResult?.success === false ? lastUpdateResult.completedAt : null]
    .map(value => Date.parse(value)).filter(Number.isFinite);
  if (attemptTimes.some(at => now - at < RECONCILE_RETRY_MS)) return cooldown();
  // Only a changed local HEAD warrants the expensive install check during
  // cooldown. A branch switch or rollback will fail its ancestry check.
  const { getBootCommit } = await import('./installState.js');
  const boot = getBootCommit();
  if (!boot) return cooldown();
  const head = await execGit(['rev-parse', 'HEAD'], PATHS.root, { ignoreExitCode: true }).catch(() => null);
  if (head?.exitCode !== 0) return cooldown();
  const localHead = head.stdout.trim();
  if (boot === localHead || !/^[a-f0-9]{40}$/.test(localHead)) return cooldown();

  const status = await updateChecker.getUpdateStatus().catch(() => null);
  if (!status) return standDown('status-unavailable', 'could not read the update status');
  if (!status.installState?.runningStaleCode || status.installState.currentCommit !== localHead) return cooldown();

  const read = await readRepo(false);
  // Cooldown reads never observe a repair state, so any of them breaks the settle run.
  await setRepairSettle(runtime, null);
  if (!read.ready || read.branch !== 'main') return standDown('repo-not-ready', read.summary || 'local reconciliation requires a clean main checkout');

  return runIdleGatedLaunch({
    config,
    detail: 'reconciling code already checked out during the update cooldown',
    prepare: async () => ({ verdict: read, actions: [] }),
    launch: async () => {
      await startPortosSelfUpdate({ io, mode: 'reconcile', automatic: true, localHead });
      return { ok: true };
    },
  });
}

async function runAutoUpdateTickOnce({ io = ioRef } = {}) {
  const settings = await getSettings().catch(() => null);
  const config = resolveAutoUpdateConfig(settings?.autoUpdate);
  if (!config.enabled) return { ran: false, reason: 'disabled' };

  // ONE read of update.json serves the cooldown and the already-running check.
  // `getUpdateStatus()` is deliberately NOT called yet: its `getInstallState()`
  // walks every file under client/src, and the cooldown discards the answer on
  // 71 of every 72 ticks at the default interval.
  const { runtime, lastUpdateResult, updateInProgress } = await updateChecker.getAutoUpdateGateState();
  // Checked BEFORE the arming write below: an update already running is a
  // real, useful reason to stand down on its own, and it must not be masked
  // by a coincidental persistence failure on the very tick the feature was
  // enabled (an install has both flags open only in that one window).
  if (updateInProgress) return standDown('update-in-progress', 'an update is already running');

  // Stamp the arming point on the first tick after the feature goes on, so the
  // interval has something to measure from on an install that has never
  // updated. Written once — a re-stamp on every boot would move the deadline.
  if (!runtime.armedAt) {
    const armed = await writeRuntime({ armedAt: new Date().toISOString() }, 'arm');
    // Without a persisted arming point, `updateBaselineAt` falls back to `now`
    // on every tick (see its own doc comment) — a broken write here would
    // otherwise report the full configured cooldown, indistinguishable from a
    // freshly-armed install, on every tick forever. Stop outright instead.
    if (!armed) {
      return standDown('runtime-persistence-unavailable', 'could not persist the arming timestamp');
    }
  }

  const now = Date.now();
  const baselineAt = updateBaselineAt(runtime, lastUpdateResult, now);
  const elapsedMs = now - baselineAt;
  if (elapsedMs < config.minIntervalMs) {
    const cooldown = () => standDown('cooldown', `${Math.ceil((config.minIntervalMs - elapsedMs) / 60000)} minute(s) left of the ${config.minIntervalHours}h minimum interval`);
    return tryCooldownLocalReconcile({ config, runtime, lastUpdateResult, now, cooldown, io });
  }

  const status = await updateChecker.getUpdateStatus().catch(() => null);
  if (!status) return standDown('status-unavailable', 'could not read the update status');

  // READ the checkout — never write to it yet. The write half
  // (`prepareUpdateRepo`) is deliberately held until after the idle gate:
  // `git checkout main` in the primary checkout under a live
  // `useWorktree: false` CoS agent is a branch-jack, and the whole point of the
  // idle gate is to prove nothing is running before this process touches
  // anything. Reading early is still right, because the one remedy that takes
  // TIME is the repair agent — queued now, it is work the idle gate then waits
  // on, and the window after it finishes is the one that updates.
  const read = await readRepo(true);
  // An unreachable origin is an outage, not a checkout fault: no repair agent,
  // and no "up to date" claim from refs that were never refreshed.
  if (read.reasons?.includes('fetch-failed')) {
    await setRepairSettle(runtime, null);
    return standDown('fetch-failed', read.summary);
  }
  if (!read.ready && !isRepairableOnly(read)) {
    await queueRepairIfDue(read, config, runtime, now);
    return standDown('repo-not-ready', read.summary);
  }
  await setRepairSettle(runtime, null);

  const availability = await updateAvailableFor(config.channel, status, read);
  if (!availability.available) return standDown(availability.reason || 'up-to-date', availability.detail);

  const breaking = await breakingUpgradeFor(config.channel, status, read, availability.commit);
  if (breaking) return standDown(breaking.reason, breaking.detail);

  return runIdleGatedLaunch({
    config,
    detail: availability.detail,
    // `prepareUpdateRepo` re-reads before and after its remedies, so a checkout
    // that went dirty since the read above is refused rather than repaired blindly.
    prepare: () => prepareUpdateRepo().catch((err) => ({
      verdict: { ready: false, reasons: ['git-unreadable'], summary: err.message },
      actions: [],
    })),
    launch: () => launchUpdateFor(config.channel, io, availability.commit),
  });
}

/**
 * One scheduler tick. Exported for the suite and for a "run the check now"
 * caller; it performs at most one update and never throws.
 *
 * @param {object} [options]
 * @param {object} [options.io] - overrides the captured Socket.IO server.
 * @returns {Promise<{ran: boolean, reason?: string, detail?: string|null, channel?: string}>}
 */
export async function runAutoUpdateTick({ io = ioRef } = {}) {
  if (activeTick) return activeTick;
  const gen = watchGeneration;
  const run = runAutoUpdateTickOnce({ io })
    .then((result) => {
      if (activeTick === run) activeTick = null;
      if (result.reason === 'busy') {
        if (gen === watchGeneration) armIdleWatch();
      } else {
        disarmIdleWatch();
      }
      return result;
    }, (err) => {
      if (activeTick === run) activeTick = null;
      throw err;
    });
  activeTick = run;
  return run;
}

/**
 * Dispatch the channel's action — the SAME service call its button makes.
 * Nothing about the update lifecycle belongs here.
 */
async function launchUpdateFor(channel, io, commit) {
  if (channel === 'release') {
    await startPortosSelfUpdate({ io, mode: 'release', automatic: true });
    return { ok: true };
  }
  const result = await runAppUpdate({ io, appId: PORTOS_APP_ID, automatic: true, ...(commit ? { targetCommit: commit } : {}) });
  return result.ok ? { ok: true } : { ok: false, message: result.message };
}

const scheduler = createSettingsGatedScheduler({
  id: 'portos-auto-update',
  label: 'Automatic updates',
  resyncLabel: 'Auto-update schedule',
  source: 'autoUpdateScheduler',
  cancelOnInitialDisable: true,
  toRegistration: (settings) => {
    const config = resolveAutoUpdateConfig(settings?.autoUpdate);
    const nextConfigSignature = JSON.stringify(config);
    if (configSignature !== nextConfigSignature) {
      configSignature = nextConfigSignature;
      invalidateStatus();
    }
    if (!config.enabled) disarmIdleWatch();
    // The tick reads the channel and minimum interval live.
    return config.enabled ? { intervalMs: AUTO_UPDATE_POLL_INTERVAL_MS } : null;
  },
  run: () => runAutoUpdateTick().catch(err => {
    console.error(`❌ Auto-update tick failed: ${err.message}`);
  }),
  onDisabled: () => {
    disarmIdleWatch();
    console.log('🕒 Automatic updates: off');
  },
  onRegistered: (_, settings) => {
    const { channel, minIntervalHours } = resolveAutoUpdateConfig(settings?.autoUpdate);
    console.log(`🕒 Automatic updates: on (${channel} channel, ${minIntervalHours}h minimum interval)`);
  },
});

export async function syncAutoUpdateSchedule(settings) {
  return Boolean(await scheduler.reconcile(settings));
}

/**
 * Boot entry point — captures the Socket.IO server so an automatic run streams
 * its progress to whoever is watching, then registers the poll if the feature
 * is on. Later enable/disable edits are picked up by the subscription above.
 */
export async function startAutoUpdateScheduler(io) {
  ioRef = io || null;
  if (!watcherStart) {
    watcherStart = watchRepoChanges().catch(err => {
      watcherStart = null;
      console.error(`❌ Auto-update repo watcher unavailable: ${err.message}`);
    });
  }
  await watcherStart;
  return syncAutoUpdateSchedule();
}

/** Test-only teardown for the poll and repo watcher. */
export function __resetAutoUpdateSchedulerForTests() {
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = null;
  configSignature = null;
  repoWatcher?.close();
  repoWatcher = null;
  watcherStart = null;
  disarmIdleWatch();
  activeTick = null;
  activityCheckInFlight = false;
  lastActivityCheckAt = 0;
  scheduler.stop();
  lastLoggedSkip = null;
  ioRef = null;
  failingRuntimeWrites.clear();
}
