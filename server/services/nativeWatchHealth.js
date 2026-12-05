/**
 * Cached host verdict: does this machine still deliver native file-change notifications?
 *
 * Readers (the health alert, agent prompts, blocked-task revival) get the last
 * verdict synchronously and trigger a background re-probe when it is stale, so no
 * request waits on the ~2 s probe. One silent probe can be bad luck, so the host
 * is reported unavailable only after consecutive silent probes; a single
 * delivered event clears it. Machine-local, never persisted or federated.
 */

import { NATIVE_FILE_NOTIFICATIONS, probeNativeFileNotifications, readFileEventDaemonUsage } from '../lib/nativeWatchProbe.js';

export { NATIVE_FILE_NOTIFICATIONS };
/** How often a task held for a lost host capability re-checks it. */
export const HOST_WAIT_RECHECK_MS = 15 * 60 * 1000;
const HEALTHY_RECHECK_MS = 10 * 60 * 1000;
const UNHEALTHY_RECHECK_MS = 2 * 60 * 1000;
const FAILURES_TO_REPORT = 2;

export function createNativeWatchHealth({
  probe = probeNativeFileNotifications, daemonUsage = readFileEventDaemonUsage, now = Date.now,
  log = console.log, warn = console.warn,
} = {}) {
  let state = { available: null, consecutiveFailures: 0, checkedAt: null, changedAt: null, daemon: null, error: null };
  let inflight = null;

  const stale = () => !state.checkedAt
    || now() - state.checkedAt >= (state.consecutiveFailures > 0 ? UNHEALTHY_RECHECK_MS : HEALTHY_RECHECK_MS);

  async function refresh() {
    if (inflight) return inflight;
    inflight = (async () => {
      const result = await probe().catch((err) => ({ available: false, error: err.message }));
      const failures = result.available ? 0 : state.consecutiveFailures + 1;
      const available = result.available ? true : (failures >= FAILURES_TO_REPORT ? false : state.available);
      const daemon = available === false ? await daemonUsage().catch(() => null) : null;
      if (available !== state.available && available !== null) {
        if (available) log('👀 Native file-change notifications are being delivered again');
        else warn(`🙈 Native file-change notifications stopped: ${failures} silent probes`);
      }
      state = {
        available, consecutiveFailures: failures, checkedAt: now(),
        changedAt: available !== state.available ? now() : state.changedAt,
        daemon, error: result.error || null,
      };
      return state;
    })().finally(() => { inflight = null; });
    return inflight;
  }

  /** Last verdict (`available: null` until known); re-probes in the background when stale. */
  function get() {
    if (stale()) refresh().catch(() => {});
    return state;
  }

  return { get, refresh };
}

// Under Vitest the shared instance never touches the filesystem: prompt and
// alert tests read it incidentally, and a real probe there would leave watchers
// and temp directories behind. Tests of this module build their own instance.
const shared = createNativeWatchHealth(process.env.NODE_ENV === 'test'
  ? { probe: async () => ({ available: true, writes: 0, events: 0 }) } : {});
export const getNativeWatchHealth = () => shared.get();
export const refreshNativeWatchHealth = () => shared.refresh();

/** True only for a confirmed outage; unknown counts as available so nothing blocks on a cold cache. */
export const nativeFileNotificationsUnavailable = (health = getNativeWatchHealth()) => health.available === false;

/** User-facing repair step for the current platform. */
export function nativeWatchRepairHint(platform = process.platform) {
  if (platform === 'darwin') return 'Restart the macOS file-event service with `sudo killall fseventsd` (launchd restarts it), or reboot.';
  if (platform === 'linux') return 'Check the inotify limits (`fs.inotify.max_user_watches`, `max_user_instances`) and processes holding many watches, then restart PortOS.';
  return 'Restart the machine\'s file-notification service or reboot.';
}

/**
 * Prompt section for agents while notifications are down: without it an agent
 * reads the resulting watcher-test failures as a regression or an unmet
 * prerequisite and blocks work that CI can still verify.
 */
export function buildHostEnvironmentSection(health = getNativeWatchHealth()) {
  if (!nativeFileNotificationsUnavailable(health)) return '';
  return [
    '## Host environment: file-change notifications unavailable',
    `This machine has stopped delivering native file-change notifications (checked ${new Date(health.checkedAt).toISOString()}). Local tests that wait for \`fs.watch\` events (file watchers, certificate reloads) fail here whatever the code does, including on the unchanged default branch.`,
    '- Do not treat those failures as a regression from your change or as a reason to stop. Run the rest of the suite locally and rely on CI for the watcher-dependent cases; say so in your report.',
    `- Only if the task cannot be finished without working local notifications (for example it must measure or debug a watcher on this machine), stop with taskOutcome status \`blocked\` and \`recovery: { "mode": "host", "capability": "${NATIVE_FILE_NOTIFICATIONS}" }\`. PortOS holds the task without spending its retry budget and resumes it once notifications return.`,
    '- Do not try to repair the host service yourself; PortOS has already alerted the user.',
  ].join('\n');
}
