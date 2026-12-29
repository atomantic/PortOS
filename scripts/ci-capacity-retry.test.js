import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { backoffMinutesForAttempt, runDelayedCapacityRetry } from './ci-capacity-retry.js';

const REPO_ROOT = join(import.meta.dirname, '..');

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

const ENV = {
  CI_RUN_ID: '500',
  CI_RUN_ATTEMPT: '1',
  CI_RUN_EVENT: 'schedule',
  GITHUB_REPOSITORY: 'example/repo',
  GITHUB_TOKEN: 'synthetic-token',
};

const GATES = [
  { name: 'CI Gate', conclusion: 'failure', steps: [{ name: 'Require every selected job to pass', conclusion: 'failure' }] },
  { name: 'Full CI Gate', conclusion: 'failure', steps: [{ name: 'Require the aggregate gate to have passed', conclusion: 'failure' }] },
];
const NEVER_ACQUIRED = { name: 'macOS native release-agent supervision', conclusion: 'cancelled', steps: [] };
const CAPACITY_JOBS = { jobs: [NEVER_ACQUIRED, ...GATES] };
const REAL_FAILURE_JOBS = {
  jobs: [
    { name: 'Server tests (1/2)', conclusion: 'failure', steps: [{ name: 'Run server tests', conclusion: 'failure' }] },
    ...GATES,
  ],
};
const PUSH_GREEN_JOBS = {
  jobs: [
    { name: 'Server tests (1/4)', conclusion: 'success', steps: [] },
    { name: 'CI Gate', conclusion: 'success', steps: [] },
  ],
};
const FULL_GREEN_JOBS = {
  jobs: [
    { name: 'Server tests (1/4)', conclusion: 'success', steps: [] },
    { name: 'CI Gate', conclusion: 'success', steps: [] },
    { name: 'Full CI Gate', conclusion: 'success', steps: [] },
  ],
};
const SCOPED_GREEN_JOBS = {
  jobs: [
    { name: 'Impact', conclusion: 'success', steps: [] },
    { name: 'Server tests (1/4)', conclusion: 'skipped', steps: [] },
    { name: 'CI Gate', conclusion: 'success', steps: [] },
  ],
};

const run = (overrides = {}) => ({
  id: 500,
  run_number: 10,
  run_attempt: 1,
  head_sha: HEAD,
  head_branch: 'main',
  event: 'schedule',
  status: 'completed',
  conclusion: 'failure',
  ...overrides,
});

function stubFetch(routes, { rerunStatus = 201 } = {}) {
  const calls = [];
  const fetchImpl = vi.fn(async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    if (init.method && init.method !== 'GET') {
      return { ok: rerunStatus < 300, status: rerunStatus, json: async () => ({}) };
    }
    const hit = Object.entries(routes).find(([fragment]) => url.includes(fragment));
    if (!hit || hit[1] === null) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => hit[1] };
  });
  const writes = () => calls.filter((call) => call.method !== 'GET');
  return { fetchImpl, calls, writes };
}

describe('backoffMinutesForAttempt', () => {
  it('returns deterministic backoff windows for attempts 1 and 2 and null outside bounds', () => {
    expect(backoffMinutesForAttempt(1)).toBe(10);
    expect(backoffMinutesForAttempt(2)).toBe(20);
    expect(backoffMinutesForAttempt(0)).toBeNull();
    expect(backoffMinutesForAttempt(3)).toBeNull();
    expect(backoffMinutesForAttempt(-1)).toBeNull();
    expect(backoffMinutesForAttempt(1.5)).toBeNull();
    expect(backoffMinutesForAttempt(Number.NaN)).toBeNull();
  });
});

describe('runDelayedCapacityRetry', () => {
  const logger = { log: vi.fn(), error: vi.fn() };

  it.each([
    [1, 'push', 10 * 60_000],
    [2, 'schedule', 20 * 60_000],
  ])('waits %i-attempt backoff (%s) and requests rerun-failed-jobs when not superseded', async (attempt, event, expectedDelayMs) => {
    const sleepImpl = vi.fn(async () => {});
    const writeSummary = vi.fn();
    const { fetchImpl, writes } = stubFetch({
      '/actions/workflows/ci.yml/runs': { workflow_runs: [run({ run_attempt: attempt, event })] },
      [`/actions/runs/500/attempts/${attempt}/jobs`]: CAPACITY_JOBS,
    });

    const result = await runDelayedCapacityRetry({
      env: { ...ENV, CI_RUN_ATTEMPT: String(attempt), CI_RUN_EVENT: event },
      logger,
      writeSummary,
      fetchImpl,
      sleepImpl,
    });

    expect(sleepImpl).toHaveBeenCalledWith(expectedDelayMs);
    expect(result).toEqual({ ran: true, action: 'retried', delayMs: expectedDelayMs, syncFailed: false });
    expect(writes().map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
      ['POST', '/repos/example/repo/actions/runs/500/rerun-failed-jobs'],
    ]);
    expect(writeSummary).toHaveBeenCalledWith(expect.stringContaining('macOS native release-agent supervision'));
  });

  it('still retries a schedule run when only a newer green push run completed during backoff', async () => {
    const sleepImpl = vi.fn(async () => {});
    const newerPush = run({ id: 501, run_number: 11, head_sha: BASE, event: 'push', conclusion: 'success' });
    const { fetchImpl, writes } = stubFetch({
      '/actions/workflows/ci.yml/runs': { workflow_runs: [newerPush, run()] },
      '/actions/runs/500/attempts/1/jobs': CAPACITY_JOBS,
      '/actions/runs/501/attempts/1/jobs': PUSH_GREEN_JOBS,
    });

    const result = await runDelayedCapacityRetry({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl, sleepImpl });
    expect(result).toEqual({ ran: true, action: 'retried', delayMs: 600_000, syncFailed: false });
    expect(writes()).toHaveLength(1);
  });

  it('cancels the retry when a newer green schedule run with Full CI Gate supersedes it during backoff', async () => {
    const sleepImpl = vi.fn(async () => {});
    const newerSchedule = run({ id: 501, run_number: 11, head_sha: BASE, event: 'schedule', conclusion: 'success' });
    const { fetchImpl, writes } = stubFetch({
      '/actions/workflows/ci.yml/runs': { workflow_runs: [newerSchedule, run()] },
      '/actions/runs/501/attempts/1/jobs': FULL_GREEN_JOBS,
    });

    const result = await runDelayedCapacityRetry({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl, sleepImpl });
    expect(result).toEqual({ ran: true, action: 'skipped', reason: 'superseded', delayMs: 600_000, syncFailed: false });
    expect(writes()).toEqual([]);
  });

  it('cancels a push retry when a newer green push run with Server tests supersedes it, but not for a scoped push', async () => {
    const sleepImpl = vi.fn(async () => {});
    const pushEnv = { ...ENV, CI_RUN_EVENT: 'push' };
    const currentPush = run({ event: 'push' });
    const newerPush = run({ id: 501, run_number: 11, head_sha: BASE, event: 'push', conclusion: 'success' });

    const covering = stubFetch({
      '/actions/workflows/ci.yml/runs': { workflow_runs: [newerPush, currentPush] },
      '/actions/runs/501/attempts/1/jobs': PUSH_GREEN_JOBS,
    });
    const coveredResult = await runDelayedCapacityRetry({
      env: pushEnv, logger, writeSummary: vi.fn(), fetchImpl: covering.fetchImpl, sleepImpl,
    });
    expect(coveredResult).toMatchObject({ action: 'skipped', reason: 'superseded', syncFailed: false });
    expect(covering.writes()).toEqual([]);

    const scoped = stubFetch({
      '/actions/workflows/ci.yml/runs': { workflow_runs: [newerPush, currentPush] },
      '/actions/runs/501/attempts/1/jobs': SCOPED_GREEN_JOBS,
      '/actions/runs/500/attempts/1/jobs': CAPACITY_JOBS,
    });
    const scopedResult = await runDelayedCapacityRetry({
      env: pushEnv, logger, writeSummary: vi.fn(), fetchImpl: scoped.fetchImpl, sleepImpl,
    });
    expect(scopedResult).toMatchObject({ action: 'retried', syncFailed: false });
    expect(scoped.writes()).toHaveLength(1);
  });

  it('skips without retrying when the target run already advanced to a newer attempt or is no longer red', async () => {
    const sleepImpl = vi.fn(async () => {});
    const { fetchImpl, writes } = stubFetch({
      '/actions/workflows/ci.yml/runs': { workflow_runs: [run({ run_attempt: 2, status: 'in_progress', conclusion: null })] },
    });

    const result = await runDelayedCapacityRetry({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl, sleepImpl });
    expect(result).toEqual({ ran: true, action: 'skipped', reason: 'stale', delayMs: 600_000, syncFailed: false });
    expect(writes()).toEqual([]);
  });

  it('skips without retrying when the failed attempt is not capacity-only', async () => {
    const sleepImpl = vi.fn(async () => {});
    const { fetchImpl, writes } = stubFetch({
      '/actions/workflows/ci.yml/runs': { workflow_runs: [run()] },
      '/actions/runs/500/attempts/1/jobs': REAL_FAILURE_JOBS,
    });

    const result = await runDelayedCapacityRetry({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl, sleepImpl });
    expect(result).toEqual({ ran: true, action: 'skipped', reason: 'not-capacity-only', delayMs: 600_000, syncFailed: false });
    expect(writes()).toEqual([]);
  });

  it('fails closed when run listing, job outcomes, or rerun-failed-jobs fails', async () => {
    const sleepImpl = vi.fn(async () => {});

    const unreadableRuns = stubFetch({ '/actions/workflows/ci.yml/runs': null });
    expect(await runDelayedCapacityRetry({
      env: ENV, logger, writeSummary: vi.fn(), fetchImpl: unreadableRuns.fetchImpl, sleepImpl,
    })).toMatchObject({ action: 'none', syncFailed: true });

    const unreadableJobs = stubFetch({
      '/actions/workflows/ci.yml/runs': { workflow_runs: [run()] },
      '/actions/runs/500/attempts/1/jobs': null,
    });
    expect(await runDelayedCapacityRetry({
      env: ENV, logger, writeSummary: vi.fn(), fetchImpl: unreadableJobs.fetchImpl, sleepImpl,
    })).toMatchObject({ action: 'none', syncFailed: true });

    const rejectedRerun = stubFetch({
      '/actions/workflows/ci.yml/runs': { workflow_runs: [run()] },
      '/actions/runs/500/attempts/1/jobs': CAPACITY_JOBS,
    }, { rerunStatus: 403 });
    expect(await runDelayedCapacityRetry({
      env: ENV, logger, writeSummary: vi.fn(), fetchImpl: rejectedRerun.fetchImpl, sleepImpl,
    })).toMatchObject({ action: 'none', syncFailed: true });
  });

  it.each([
    [{ CI_RUN_ATTEMPT: '3' }],
    [{ CI_RUN_ATTEMPT: '0' }],
    [{ CI_RUN_EVENT: 'pull_request' }],
    [{ CI_RUN_ID: 'not-a-number' }],
    [{ GITHUB_TOKEN: '' }],
  ])('skips without sleeping on invalid input (%o)', async (override) => {
    const sleepImpl = vi.fn(async () => {});
    const { fetchImpl } = stubFetch({});
    const result = await runDelayedCapacityRetry({
      env: { ...ENV, ...override },
      logger,
      writeSummary: vi.fn(),
      fetchImpl,
      sleepImpl,
    });
    expect(result).toEqual({ ran: false, action: 'skipped', reason: 'invalid-input', syncFailed: false });
    expect(sleepImpl).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('skips without sleeping when GITHUB_REF is not refs/heads/main', async () => {
    const sleepImpl = vi.fn(async () => {});
    const { fetchImpl } = stubFetch({});
    const result = await runDelayedCapacityRetry({
      env: { ...ENV, GITHUB_REF: 'refs/heads/feature/manual-dispatch' },
      logger,
      writeSummary: vi.fn(),
      fetchImpl,
      sleepImpl,
    });
    expect(result).toEqual({ ran: false, action: 'skipped', reason: 'non-main-ref', syncFailed: false });
    expect(sleepImpl).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('delayed capacity retry workflow contracts', () => {
  it('restricts the write-token job in ci-capacity-retry.yml to refs/heads/main', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/ci-capacity-retry.yml'), 'utf8');
    expect(workflow).toContain("if: github.ref == 'refs/heads/main'");
  });

  it('wires non-success Delayed CI capacity retry completions back into main-health.yml', () => {
    const mainHealth = readFileSync(join(REPO_ROOT, '.github/workflows/main-health.yml'), 'utf8');
    expect(mainHealth).toContain('workflows: [CI, Delayed CI capacity retry]');
    expect(mainHealth).toContain("github.event.workflow_run.name == 'Delayed CI capacity retry'");
    expect(mainHealth).toContain("github.event.workflow_run.conclusion != 'success'");
    expect(mainHealth).toContain('CI_WORKFLOW_NAME: ${{ github.event.workflow_run.name }}');
    expect(mainHealth).toContain("format('Main health for CI run {0}', github.event.workflow_run.id)");
  });
});
