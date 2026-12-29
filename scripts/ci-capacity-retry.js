#!/usr/bin/env node

/**
 * Wait a bounded backoff window after a capacity-only CI failure on `main`,
 * confirm no newer run of covering tier supersedes the failed run, and then
 * request `POST /actions/runs/{id}/rerun-failed-jobs`.
 *
 * Run by `.github/workflows/ci-capacity-retry.yml` (dispatched from
 * `scripts/ci-nightly-report.js` so `main-health.yml` never sleeps inside its
 * single-writer concurrency group).
 *
 * Builtins only and nothing outside scripts/: the job checks out `scripts/`
 * alone and installs nothing (scripts/pre-install-entrypoints.test.js).
 */

import { setTimeout as delay } from 'node:timers/promises';

import {
  CAPACITY_ATTEMPT_LIMIT,
  findSupersedingRun,
  MAIN_EVENTS,
  RED_CONCLUSIONS,
  readMainRun,
  readMainRuns,
  readRedJobs,
  writeGithub,
} from './ci-nightly-report.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { currentRunTargetFromEnv, isCapacityOnly } from './lib/githubActionsApi.js';
import { writeStepSummary } from './lib/githubOutput.js';

/** Deterministic backoff windows in minutes: 10m after attempt 1, 20m after attempt 2. */
export const CAPACITY_RETRY_BACKOFF_MINUTES = Object.freeze([10, 20]);
const MS_PER_MINUTE = 60_000;

/**
 * Return the backoff duration in minutes for a capacity-only failed attempt
 * (`1` -> 10m, `2` -> 20m), or `null` when the attempt is out of bounds.
 */
export function backoffMinutesForAttempt(attempt) {
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt >= CAPACITY_ATTEMPT_LIMIT) return null;
  return CAPACITY_RETRY_BACKOFF_MINUTES[attempt - 1] ?? null;
}

/**
 * Sleep for the attempt's backoff window, verify the target run is still on
 * that failed capacity-only attempt and not superseded by a newer `main` run,
 * and then request `rerun-failed-jobs`.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {{log?: Function, error?: Function}} [options.logger]
 * @param {Function} [options.writeSummary]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {(ms: number) => Promise<void>} [options.sleepImpl]
 * @returns {Promise<{ran: boolean, action: 'retried'|'skipped'|'none', reason?: string, delayMs?: number, syncFailed: boolean}>}
 */
export async function runDelayedCapacityRetry({
  env = process.env,
  logger = console,
  writeSummary = writeStepSummary,
  fetchImpl = globalThis.fetch,
  sleepImpl = delay,
} = {}) {
  const githubRef = String(env.GITHUB_REF || '').trim();
  if (githubRef && githubRef !== 'refs/heads/main') {
    logger.log(`⏭️ Delayed capacity retry skipped: ref ${githubRef} is not refs/heads/main.`);
    return { ran: false, action: 'skipped', reason: 'non-main-ref', syncFailed: false };
  }

  const runId = String(env.CI_RUN_ID || '').trim();
  const runAttempt = Number(env.CI_RUN_ATTEMPT);
  const runEvent = String(env.CI_RUN_EVENT || '').trim();
  const target = currentRunTargetFromEnv({ ...env, GITHUB_RUN_ID: runId });
  const delayMinutes = backoffMinutesForAttempt(runAttempt);

  if (!target || delayMinutes === null || !MAIN_EVENTS.has(runEvent)) {
    logger.log('⏭️ Delayed capacity retry skipped: invalid run target, event, or attempt.');
    return { ran: false, action: 'skipped', reason: 'invalid-input', syncFailed: false };
  }

  const delayMs = delayMinutes * MS_PER_MINUTE;
  logger.log(`⏳ Waiting ${delayMinutes} minute(s) before retrying CI run #${runId} (attempt ${runAttempt}, ${runEvent}).`);
  await sleepImpl(delayMs);

  const fail = (message) => {
    logger.error?.(`⚠️ Delayed capacity retry failed for CI run #${runId}: ${message}`);
    return { ran: true, action: 'none', delayMs, syncFailed: true };
  };

  const runs = await readMainRuns(target, fetchImpl, logger);
  if (!runs) return fail('recent main CI runs could not be read.');

  const listedRun = runs.find((run) => String(run.id) === runId);
  const current = listedRun ?? await readMainRun(target, fetchImpl, logger);
  if (!current || String(current.id) !== runId || current.event !== runEvent) {
    return fail(`run #${runId} could not be verified against main CI.`);
  }

  if (current.run_attempt !== runAttempt || current.status !== 'completed' || !RED_CONCLUSIONS.has(current.conclusion)) {
    const message = `⏭️ Delayed capacity retry skipped: CI run #${runId} is no longer on failed attempt ${runAttempt}.`;
    logger.log(message);
    writeSummary(message);
    return { ran: true, action: 'skipped', reason: 'stale', delayMs, syncFailed: false };
  }

  const superseding = await findSupersedingRun({ runs, current, red: true, target, fetchImpl, logger });
  if (superseding.error) return fail(superseding.error);
  if (superseding.superseding) {
    const message = `⏭️ Delayed capacity retry skipped: newer CI run #${superseding.superseding.id} supersedes run #${runId}.`;
    logger.log(message);
    writeSummary(message);
    return { ran: true, action: 'skipped', reason: 'superseded', delayMs, syncFailed: false };
  }

  if (!listedRun) {
    return fail(`run #${runId} is outside the recent main CI run list, with no newer verdict found there.`);
  }

  const outcomes = await readRedJobs(current, target, fetchImpl);
  if (!outcomes) return fail(`jobs for CI run #${runId} attempt ${runAttempt} could not be read.`);
  if (!isCapacityOnly(outcomes)) {
    const message = `⏭️ Delayed capacity retry skipped: CI run #${runId} attempt ${runAttempt} is not a capacity-only failure.`;
    logger.log(message);
    writeSummary(message);
    return { ran: true, action: 'skipped', reason: 'not-capacity-only', delayMs, syncFailed: false };
  }

  const requested = await writeGithub(fetchImpl, target, logger, 'POST', `/actions/runs/${runId}/rerun-failed-jobs`);
  if (!requested) return fail('GitHub rejected rerun-failed-jobs.');

  const message = `🔁 Requested delayed failed-job rerun for CI run #${runId} (attempt ${runAttempt}) after ${delayMinutes}-minute backoff for ${outcomes.neverStarted.join(', ')}.`;
  logger.log(message);
  writeSummary(message);
  return { ran: true, action: 'retried', delayMs, syncFailed: false };
}

if (isDirectlyInvoked(import.meta.url)) {
  const { syncFailed } = await runDelayedCapacityRetry();
  if (syncFailed) process.exitCode = 1;
}
