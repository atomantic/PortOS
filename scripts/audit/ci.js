#!/usr/bin/env node
/**
 * Audit recent GitHub Actions CI runs: wall time by event, job-seconds share by
 * job family, queue wait, per-shard server test step times and max/min ratio,
 * what cancelled runs cost, and, per workspace, shard balance and the slowest
 * ten test files from the timing artifacts of recent green `main` runs
 * (independent of `--runs` and `--since`).
 *
 * Exits 0 on report; exits 1 on invalid flags; exits 2 when `gh` is unavailable
 * or unauthenticated.
 */

import { mapWithConcurrency } from '../../server/lib/mapWithConcurrency.js';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { loadHeavyShardOwners } from '../lib/testMemoSharding.js';
import {
  DEFAULT_WINDOW, downloadRunTimings, findGreenMainRunsWithArtifacts, readShardInventory, runGh,
} from '../rebalance-server-shards.js';
import {
  buildCiAuditReport, CI_AUDIT_USAGE, GH_UNAVAILABLE_NEXT_STEP,
  limitRunsSince, parseCiAuditArgs, renderCiAuditMarkdown,
} from './ciCore.js';

const JOB_FETCH_CONCURRENCY = 6;

async function checkGhAuth(gh) {
  try {
    await gh(['auth', 'status']);
    return { ok: true };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, unverified: 'gh-unavailable', nextStep: GH_UNAVAILABLE_NEXT_STEP };
    }
    return { ok: false, unverified: 'gh-unauthenticated', nextStep: GH_UNAVAILABLE_NEXT_STEP };
  }
}

async function fetchCompletedRuns(gh, count) {
  const runs = [];
  let page = 1;
  while (runs.length < count) {
    const perPage = Math.min(100, count - runs.length);
    const payload = JSON.parse(await gh([
      'api', `repos/{owner}/{repo}/actions/workflows/ci.yml/runs?status=completed&per_page=${perPage}&page=${page}`,
    ]));
    const batch = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
    if (batch.length === 0) break;
    runs.push(...batch);
    if (batch.length < perPage) break;
    page++;
  }
  return runs.slice(0, count);
}

async function fetchJobsForRuns(gh, runs) {
  const jobsByRunId = new Map();
  const queue = [...runs];
  let cursor = 0;
  async function worker() {
    while (cursor < queue.length) {
      const run = queue[cursor++];
      try {
        const payload = JSON.parse(await gh([
          'api', `repos/{owner}/{repo}/actions/runs/${run.id}/jobs?per_page=100`,
        ]));
        jobsByRunId.set(run.id, Array.isArray(payload?.jobs) ? payload.jobs : []);
      } catch {
        // null is "could not fetch", which must not read as a run with no jobs.
        jobsByRunId.set(run.id, null);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(JOB_FETCH_CONCURRENCY, queue.length) }, () => worker()));
  return jobsByRunId;
}

/**
 * The same timing sample the rebalancer generates from: recent green `main`
 * runs, whatever the audited `--runs` window holds. `unavailable` (could not be
 * fetched) stays distinct from `none` (no artifacts).
 */
async function fetchWorkspaceTimings(gh, scope) {
  let found;
  try {
    found = await findGreenMainRunsWithArtifacts(scope, DEFAULT_WINDOW, { gh });
  } catch {
    return { status: 'unavailable' };
  }
  const downloads = await mapWithConcurrency(found, JOB_FETCH_CONCURRENCY,
    ({ runId }) => downloadRunTimings(scope, runId, { gh }).catch(() => null));
  const failedRuns = downloads.filter((timings) => timings === null).length;
  const timingRuns = downloads.filter((timings) => timings?.length > 0);
  if (timingRuns.length === 0) return { status: failedRuns > 0 ? 'unavailable' : 'none' };
  return {
    status: 'ok',
    timingRuns,
    failedRuns,
    inventory: readShardInventory(scope),
    committedOwners: loadHeavyShardOwners({ scope, log: () => {} }),
  };
}

/** Run the CI audit; returns `{ unverified, nextStep }` when `gh` is unusable. */
export async function runCiAudit({ runs: runLimit, since = null, gh = runGh }) {
  const auth = await checkGhAuth(gh);
  if (!auth.ok) return { unverified: auth.unverified, nextStep: auth.nextStep };
  const { runs, matched: sinceMatched } = limitRunsSince(await fetchCompletedRuns(gh, runLimit), since);
  const jobsByRunId = await fetchJobsForRuns(gh, runs);
  const timings = {
    server: await fetchWorkspaceTimings(gh, 'server'),
    client: await fetchWorkspaceTimings(gh, 'client'),
  };
  return buildCiAuditReport({ runs, jobsByRunId, timings, sinceMatched });
}

if (isDirectlyInvoked(import.meta.url)) {
  let options;
  try {
    options = parseCiAuditArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`❌ audit ci: ${error.message}\n${CI_AUDIT_USAGE}`);
    process.exitCode = 1;
  }
  if (options) {
    if (options.help) {
      console.log(CI_AUDIT_USAGE);
    } else {
      const report = await runCiAudit({ runs: options.runs, since: options.since });
      if (report.unverified) {
        console.error(`❌ CI audit not run (${report.unverified}). ${report.nextStep}`);
        process.exitCode = 2;
      } else {
        console.log(options.json ? JSON.stringify(report, null, 2) : renderCiAuditMarkdown(report));
      }
    }
  }
}
