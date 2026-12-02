/**
 * Twin Enrichment Scheduler (Human Activity Tracking Phase 7, #2156).
 *
 * Backstop daily rollup for the observed taste + chronotype evidence. The
 * evidence is normally kept fresh incrementally by each media sync (Spotify /
 * YouTube call `refreshTwinEvidenceAfterSync()` after recording events), but a
 * machine whose media sources are idle can still accumulate message/calendar
 * activity that shifts the chronotype histogram — so we recompute once per local
 * day regardless.
 *
 * ZERO provider calls — aggregation is deterministic and LLM-free, so this runs
 * unattended with no user consent (the AI-provider policy only gates the
 * explicit "interpret" button, which lives on the Digital Twin UI). The issue's
 * design explicitly sanctions running the rollup with no consent "since no
 * provider calls," so an initial recompute at boot is fine; thereafter it
 * recomputes once per local calendar day.
 */

import { schedule } from './eventScheduler.js';
import { todayInTimezone } from '../lib/timezone.js';
import { getUserTimezone } from './userTimezone.js';
import { aggregateTwinEvidence } from './twinEnrichment.js';

let running = false;
// Local calendar day (YYYY-MM-DD) we last recomputed for. Module-level: a
// restart re-runs at most once (cheap, idempotent) — not worth a state file.
let lastRunDate = null;
const CHECK_INTERVAL_MS = 60 * 60 * 1000; // hourly — a daily rollup needs no finer cadence

async function checkSchedule() {
  if (running) return;
  const timezone = await getUserTimezone();
  const today = todayInTimezone(timezone);
  if (today === lastRunDate) return; // already rolled up for this local day

  running = true;
  try {
    await aggregateTwinEvidence();
    lastRunDate = today;
  } finally {
    running = false;
  }
}

export function startTwinEnrichmentScheduler() {
  console.log('🧭 Twin enrichment scheduler: starting');
  checkSchedule().catch(err => console.error(`🧭 Twin enrichment initial rollup failed: ${err.message}`));
  // Keep the check cadence independent of the duration of a run.
  schedule({
    id: 'twin-enrichment-check',
    type: 'interval',
    intervalMs: CHECK_INTERVAL_MS,
    metadata: { source: 'twinEnrichmentScheduler' },
    handler: () => checkSchedule().catch(err => console.error(`🧭 Twin enrichment rollup check failed: ${err.message}`)),
  });
}
