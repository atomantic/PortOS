/**
 * Scheduled Series Autopilot (#2174)
 *
 * Registers a cron job per user-configured series so a series can progress
 * unattended (autonovel-style overnight runs). This is the AI Provider Usage
 * Policy's sanctioned "scheduled automations" exception — the user explicitly
 * configured each schedule via Settings, naming the provider/model and enabling
 * it (OFF by default), so it may call an AI provider on its own cadence.
 *
 * Design decisions:
 * - **Machine-local, not federated.** Schedules live in `settings.seriesAutopilot`
 *   (settings.json is per-machine and does NOT sync between peers). A schedule on
 *   the federated *series record* would double-run the same series across two sync
 *   peers; storing it in settings keeps execution to the machine that configured it.
 * - **Re-read settings every invocation** (backupScheduler.js pattern): the handler
 *   re-reads `settings.seriesAutopilot`, so `enabled`, provider/model, and the run
 *   options all take effect on the next scheduled run without a restart. The cron
 *   expression itself is captured at registration — so an edited cron needs a
 *   re-sync, which `syncSeriesAutopilotSchedules()` performs (wired into the
 *   settings event bus) so even a cron change applies without a restart.
 * - **Every autonomy gate still applies.** The handler delegates to
 *   `startSeriesAutopilot`, which rejects when the cos domain is `off`, runs
 *   under the cos daily action budget, and (when `notifyOnPause`) notifies rather
 *   than retrying forever on a convergence pause — the scheduler adds no new
 *   autonomy surface, it only *triggers* the existing one on a timer.
 */

import { isValidCron } from './eventScheduler.js';
import { createSettingsGatedScheduler } from './createSettingsGatedScheduler.js';
import { getSettings } from './settings.js';
import { getSeries } from './pipeline/series.js';
import { getUserTimezone } from './userTimezone.js';

/**
 * Pure extractor: the enabled, cron-valid schedules from a settings snapshot.
 * A schedule needs `enabled === true`, a non-empty `seriesId`, and a cron
 * expression the eventScheduler accepts — anything else is skipped (a disabled
 * or malformed entry simply doesn't register). Deduplicates by seriesId,
 * last-wins, so a hand-edited settings.json with two entries for one series
 * can't register two competing crons.
 * @param {object} settings - a full settings object
 * @returns {Array<object>} the runnable schedule entries
 */
export function activeSchedules(settings) {
  const raw = settings?.seriesAutopilot?.schedules;
  if (!Array.isArray(raw)) return [];
  const byId = new Map();
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue;
    if (s.enabled !== true) continue;
    if (typeof s.seriesId !== 'string' || !s.seriesId) continue;
    if (typeof s.cron !== 'string' || !isValidCron(s.cron)) continue;
    byId.set(s.seriesId, s);
  }
  return [...byId.values()];
}

/**
 * Map a schedule entry to the options object passed to startSeriesAutopilot.
 * Only forwards the honored subset, dropping absent fields so the autopilot's
 * own per-run → persisted → default resolution still applies to everything the
 * schedule doesn't pin. The schedule stores user-facing `provider`/`model`; the
 * autopilot LLM calls read `providerOverride`/`modelOverride`/`effortOverride`
 * (the pipeline's provider-override convention), so map them here.
 */
export function runOptionsFor(entry) {
  const opts = {};
  if (entry.provider) opts.providerOverride = entry.provider;
  if (entry.model) opts.modelOverride = entry.model;
  if (entry.effort) opts.effortOverride = entry.effort;
  // Only forwarded when the schedule explicitly ticked it — an absent flag must
  // stay absent so the autopilot's persisted-setting fallback still applies
  // (forwarding `false` would pin it off for every scheduled run).
  if (entry.overrideStagePins === true) opts.overrideStagePins = true;
  return opts;
}

/**
 * The cron handler for one series. Re-reads settings so a toggle/edit since
 * registration takes effect, re-checks the series still exists, then delegates
 * to startSeriesAutopilot — which owns the autonomy gate (it returns
 * `{ rejected: true }` when the cos domain is `off`), the cos daily action
 * budget, and the notify-on-pause behavior. The scheduler adds no new autonomy
 * surface, so it delegates rather than re-deriving the cos mode (which lives in
 * the cos state, not settings). Runs outside the Express request lifecycle, so
 * it must never throw — a throw here would crash the process (no `next(err)` to
 * bubble to).
 */
async function runScheduledAutopilot(seriesId) {
  try {
    const settings = await getSettings().catch(() => null);
    const entry = activeSchedules(settings).find((s) => s.seriesId === seriesId);
    if (!entry) {
      console.log(`🎬 Series Autopilot scheduler: #${seriesId} disabled/removed since registration — skipping run`);
      return;
    }
    const series = await getSeries(seriesId).catch(() => null);
    if (!series) {
      console.log(`🎬 Series Autopilot scheduler: series ${seriesId} not found — skipping run`);
      return;
    }
    console.log(`🎬 Series Autopilot scheduler: starting scheduled run for ${seriesId}`);
    const { startSeriesAutopilot } = await import('./pipeline/seriesAutopilot.js');
    const result = await startSeriesAutopilot(seriesId, runOptionsFor(entry));
    if (result?.rejected) {
      // cos autonomy is off — the sanctioned gate refused the run. Expected, not an error.
      console.log(`🎬 Series Autopilot scheduler: run for ${seriesId} rejected (cos autonomy ${result.mode})`);
    } else if (result?.alreadyRunning) {
      console.log(`🎬 Series Autopilot scheduler: ${seriesId} already running — scheduled tick is a no-op`);
    }
  } catch (err) {
    console.error(`❌ Series Autopilot scheduler: run for ${seriesId} failed: ${err.message}`);
  }
}

const scheduler = createSettingsGatedScheduler({
  label: 'Series Autopilot scheduler',
  resyncLabel: 'Series Autopilot schedule',
  source: 'seriesAutopilotScheduler',
  toRegistration: async (settings) => {
    const active = activeSchedules(settings);
    const timezone = await getUserTimezone().catch(() => 'UTC');
    return active.map(entry => ({
      id: `series-autopilot-${entry.seriesId}`,
      key: entry.seriesId,
      cron: entry.cron,
      timezone: entry.timezone || timezone,
      metadata: { seriesId: entry.seriesId },
    }));
  },
  run: runScheduledAutopilot,
  onChange: (count) => console.log(`🎬 Series Autopilot scheduler: ${count} schedule(s) active`),
});

export const syncSeriesAutopilotSchedules = scheduler.reconcile;
export const startSeriesAutopilotScheduler = () => scheduler.reconcile();
export const stopSeriesAutopilotScheduler = scheduler.stop;
