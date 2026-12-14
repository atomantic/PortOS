/**
 * Privacy broker opt-out recheck scheduler (issue #2145, epic #2138).
 *
 * Registers a cron that re-runs the exposure scan + opt-out pass + verification
 * over due broker cases. OFF by default — the user turns it on from the Privacy
 * UI (settings `privacy.recheck.enabled`). This is the SANCTIONED scheduled-
 * automation exception to the no-cold-bootstrap AI-provider policy: the user
 * explicitly configured it, so it may drive the engine (and any LLM inside it)
 * on its own schedule.
 *
 * The cron expression is locked in at registration; enabled/autonomy toggles are
 * re-read inside the handler so a Settings save takes effect on the next run
 * without a restart.
 */

import { parseCronToNextRun } from '../eventScheduler.js';
import { createSettingsGatedScheduler } from '../createSettingsGatedScheduler.js';
import { getSettings, updateSettingsWith } from '../settings.js';
import { getUserTimezone } from '../userTimezone.js';
import { runScanPass } from './privacyScan.js';
import { runOptOutPass } from './privacyOptOut.js';
import { listSubjects } from './privacySubjects.js';

const DEFAULT_CRON = '0 4 * * 0'; // weekly, Sun 4am

/** Settings-gated run shared by the cron handler and the missed-slot catch-up. */
async function runIfEnabled(logReason) {
  const current = await getSettings();
  if (current.privacy?.recheck?.enabled !== true) {
    console.log(`🛡️ Privacy recheck: disabled since registration — skipping ${logReason} run`);
    return;
  }
  await runScheduledRecheck();
}

const scheduler = createSettingsGatedScheduler({
  id: 'privacy-recheck',
  label: 'Privacy recheck scheduler',
  source: 'privacyRecheckScheduler',
  toRegistration: async (settings) => {
    const recheck = settings.privacy?.recheck;
    return recheck?.enabled === true ? {
      cron: recheck.cronExpression || DEFAULT_CRON,
      timezone: await getUserTimezone().catch(() => 'UTC'),
    } : null;
  },
  run: (_, reason) => runIfEnabled(reason),
  catchUp: {
    id: 'privacy-recheck-missed-slot-catchup',
    label: '🛡️ Privacy recheck scheduler',
    cancelOnChange: true,
    // On the first run, only a slot after enablement can have been missed.
    missed: (prevRun, settings) => {
      const { lastRunAt, enabledAt } = settings.privacy.recheck;
      const lastRun = Date.parse(lastRunAt);
      return Number.isFinite(lastRun) ? lastRun < prevRun.getTime() : Date.parse(enabledAt) < prevRun.getTime();
    },
  },
  onDisabled: () => console.log('🛡️ Privacy recheck scheduler: disabled in settings — skipping'),
  onRegistrationError: () => console.error('❌ Privacy recheck scheduler: could not register cron — recheck is unscheduled'),
  onRegistered: ({ cron }) => console.log(`🛡️ Privacy recheck scheduler: registered at cron "${cron}"`),
});

export async function startPrivacyRecheckScheduler(options) {
  await scheduler.reconcile(undefined, options);
}

// Each scheduled purpose, in run order: scan first (re-checks due cases + finds
// new exposure), then work the cases. Both passes are settings-driven and safe
// to re-run (idempotent).
const SCHEDULED_PURPOSES = [
  { scope: 'broker_scan', label: 'scan', run: runScanPass },
  { scope: 'broker_optout', label: 'opt-out', run: runOptOutPass },
];

/**
 * One scheduled recheck over every subject, not just `self` — a household
 * member gets the same upkeep (#3658). Subjects are selected PER PURPOSE from
 * their active grants (#8332): a `broker_scan`-only subject is scanned but
 * never submitted, a `pii_vault`-only (or fully revoked) subject gets neither.
 * The engines re-check the grant themselves, so a revocation racing this loop
 * is still refused. One subject's or purpose's failure must not abort the
 * others, and this runs OUTSIDE the request lifecycle, so the per-pass
 * try/catch is the sanctioned exception to the no-try/catch rule.
 * The cron handler calls it after the enabled check.
 */
async function runScheduledRecheck() {
  const subjects = await listSubjects();
  for (const { scope, label, run } of SCHEDULED_PURPOSES) {
    const granted = subjects.filter((s) => (s.activeScopes ?? []).includes(scope));
    console.log(`🛡️ Privacy recheck: ${label} pass for ${granted.length}/${subjects.length} subject(s) with active ${scope} consent`);
    for (const subject of granted) {
      try {
        await run({ subjectId: subject.id });
      } catch (err) {
        console.error(`❌ Privacy recheck ${label} failed for subject ${subject.id}: ${err.message}`);
      }
    }
  }
  // Stamped on completion, partial failures included (they are isolated above).
  await updateSettingsWith((current) => ({
    ...current,
    privacy: {
      ...(current.privacy || {}),
      recheck: { ...(current.privacy?.recheck || {}), lastRunAt: new Date().toISOString() },
    },
  }));
}

export function stopPrivacyRecheckScheduler() {
  scheduler.stop();
  console.log('🛡️ Privacy recheck scheduler: stopped');
}

/** Wait for the settings save to be reflected in the registered schedule. */
export const restartPrivacyRecheckScheduler = () => startPrivacyRecheckScheduler();

/**
 * Read-only schedule status for the Brokers-tab run controls: whether the cron
 * is enabled, its expression, the autonomy toggles, and the next fire time
 * (null when disabled or the cron can't be parsed). Never triggers work.
 */
export async function getPrivacyRecheckStatus() {
  const settings = await getSettings();
  const recheck = settings.privacy?.recheck || {};
  const enabled = recheck.enabled === true;
  const cronExpression = recheck.cronExpression || DEFAULT_CRON;
  let nextRun = null;
  if (enabled) {
    const timezone = await getUserTimezone().catch(() => 'UTC');
    try {
      nextRun = parseCronToNextRun(cronExpression, new Date(), timezone)?.toISOString() ?? null;
    } catch {
      // An unparseable stored cron has no next run.
    }
  }
  return {
    enabled,
    cronExpression,
    autoApproveOptOutEmails: recheck.autoApproveOptOutEmails === true,
    autoSubmitWebForms: recheck.autoSubmitWebForms === true,
    nextRun,
    lastRunAt: recheck.lastRunAt ?? null,
  };
}
