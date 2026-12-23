#!/usr/bin/env node
/**
 * Audit recent GitHub Actions CI runs: wall time by event, job-seconds share by
 * job family, queue wait, per-shard server test step times and max/min ratio,
 * what cancelled runs cost, and the slowest ten server test files from timing
 * artifacts.
 *
 * Exits 0 on report; exits 1 on invalid flags; exits 2 when `gh` is unavailable
 * or unauthenticated.
 */

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { readTimingFilesFromDir } from '../lib/serverShardRebalance.js';
import {
  buildCiAuditReport, CI_AUDIT_USAGE, GH_UNAVAILABLE_NEXT_STEP,
  limitRunsSince, parseCiAuditArgs, renderCiAuditMarkdown,
} from './ciCore.js';

const execFileAsync = promisify(execFile);
const TIMING_ARTIFACT_PREFIX = 'server-test-timings-';
const JOB_FETCH_CONCURRENCY = 6;

async function runGh(args, { maxBuffer = 32 * 1024 * 1024 } = {}) {
  const { stdout } = await execFileAsync('gh', args, { encoding: 'utf8', maxBuffer });
  return stdout;
}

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

async function fetchLatestTimingArtifacts(gh, runs) {
  const candidates = runs.filter((run) => run?.head_branch === 'main'
    && run?.conclusion === 'success'
    && ['push', 'schedule', 'workflow_dispatch'].includes(run?.event));
  for (const run of candidates) {
    let artifacts = [];
    try {
      const payload = JSON.parse(await gh([
        'api', `repos/{owner}/{repo}/actions/runs/${run.id}/artifacts?per_page=100`,
      ]));
      artifacts = Array.isArray(payload?.artifacts) ? payload.artifacts : [];
    } catch {
      continue;
    }
    const matched = artifacts.filter((artifact) => !artifact.expired && artifact.name.startsWith(TIMING_ARTIFACT_PREFIX));
    if (matched.length === 0) continue;
    const scratch = mkdtempSync(join(tmpdir(), 'portos-audit-ci-timings-'));
    try {
      await gh(['run', 'download', String(run.id), '--pattern', `${TIMING_ARTIFACT_PREFIX}*`, '--dir', scratch]);
      const timingFiles = readTimingFilesFromDir(scratch);
      if (timingFiles.length > 0) return { timingSourceRunId: run.id, timingFiles };
    } catch {
      continue;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  return { timingSourceRunId: null, timingFiles: [] };
}

/** Run the CI audit; returns `{ unverified, nextStep }` when `gh` is unusable. */
export async function runCiAudit({ runs: runLimit, since = null, gh = runGh }) {
  const auth = await checkGhAuth(gh);
  if (!auth.ok) return { unverified: auth.unverified, nextStep: auth.nextStep };
  const { runs, matched: sinceMatched } = limitRunsSince(await fetchCompletedRuns(gh, runLimit), since);
  const jobsByRunId = await fetchJobsForRuns(gh, runs);
  const { timingSourceRunId, timingFiles } = await fetchLatestTimingArtifacts(gh, runs);
  return buildCiAuditReport({ runs, jobsByRunId, timingFiles, timingSourceRunId, sinceMatched });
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
