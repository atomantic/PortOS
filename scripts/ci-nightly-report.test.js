/**
 * The nightly report names the merges since the last green run on main. These
 * tests pin the three outcomes a reader must never confuse: a real range, an
 * empty range, and a range that could not be read.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { FLAKY_STEP, JOB_WORKSPACES, workspaceForJob } from './lib/flakyTestRecorder.js';
import { buildMainRedIssueBody, buildNightlyReport, mainHealthRecoveryLine, mergedPullRequests, reportMainHealth } from './ci-nightly-report.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const ENV = {
  CI_RUN_ID: '500',
  CI_RUN_ATTEMPT: '1',
  CI_RUN_SHA: HEAD,
  CI_RUN_BRANCH: 'main',
  CI_RUN_EVENT: 'push',
  CI_RUN_CONCLUSION: 'failure',
  GITHUB_REPOSITORY: 'example/repo',
  GITHUB_TOKEN: 'synthetic-token',
};

const commit = (sha, message) => ({ sha, commit: { message } });
const mergeCommit = (sha, number, title) => commit(sha, `Merge pull request #${number} from example/branch-${number}\n\n${title}`);

/**
 * A fetch stub that answers GETs by URL fragment and records every request,
 * writes included. A `null` route is a failing endpoint.
 */
function stubFetch(routes, { writeStatus = 201, rerunStatus = writeStatus } = {}) {
  const calls = [];
  const fetchImpl = vi.fn(async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    if (init.method && init.method !== 'GET') {
      const status = url.endsWith('/rerun-failed-jobs') ? rerunStatus : writeStatus;
      return { ok: status < 300, status, json: async () => ({}) };
    }
    const hit = Object.entries(routes).find(([fragment]) => url.includes(fragment)) ?? (url.includes('/jobs?') && ['/jobs?', { jobs: [] }]);
    if (!hit || hit[1] === null) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => hit[1], text: async () => (typeof hit[1] === 'string' ? hit[1] : '') };
  });
  const writes = () => calls.filter((call) => call.method !== 'GET');
  return { fetchImpl, calls, writes };
}

const RUN_JOBS = { jobs: [
  { name: 'Windows server unit tests (1/3)', conclusion: 'failure', steps: [{ name: 'Run server tests on Windows', conclusion: 'failure' }] },
  { name: 'CI Gate', conclusion: 'failure', steps: [{ name: 'Require every selected job to pass', conclusion: 'failure' }] },
  { name: 'Server tests (1/2)', conclusion: 'success', steps: [] },
] };

describe('mergedPullRequests', () => {
  it('reads merge-commit and squash-merge subjects, ignores ordinary commits', () => {
    const pulls = mergedPullRequests([
      mergeCommit('1111111111', 12, 'Fix the thing'),
      commit('2222222222', 'wip: not a merge'),
      commit('3333333333', 'Add widget (#13)\n\nbody'),
    ]);
    expect(pulls).toEqual([
      { number: 12, title: 'Fix the thing', sha: '111111111' },
      { number: 13, title: 'Add widget', sha: '333333333' },
    ]);
  });

  it('strips workflow-command syntax from a contributor-controlled title', () => {
    const [pull] = mergedPullRequests([mergeCommit('4444444444', 7, '::error::forged\nsecond line')]);
    expect(pull.title).not.toMatch(/\n/);
    expect(pull.title.startsWith('::')).toBe(false);
  });

  it('tolerates a missing commit list', () => {
    expect(mergedPullRequests(undefined)).toEqual([]);
  });
});

describe('buildNightlyReport', () => {
  const base = { sha: BASE, runId: 490 };

  it('lists the range newest-first with the failing step', () => {
    const report = buildNightlyReport({
      failedJobs: [{ name: 'Server tests (1/2)', steps: ['Run server tests'] }],
      base,
      head: HEAD,
      pulls: [{ number: 1, title: 'Old', sha: 'aaaaaaaaa' }, { number: 2, title: 'New', sha: 'bbbbbbbbb' }],
    });
    expect(report).toContain('Server tests (1/2) — failed step: Run server tests');
    expect(report.indexOf('#2 New')).toBeLessThan(report.indexOf('#1 Old'));
    expect(report).toContain('2 pull request(s) merged since');
  });

  it('says an empty range is a flake/environment suspect, not "no suspects"', () => {
    const report = buildNightlyReport({ failedJobs: [], base, head: HEAD, pulls: [] });
    expect(report).toContain('No pull request merged in that range');
  });

  it('keeps an unreadable range distinct from an empty one', () => {
    const report = buildNightlyReport({ failedJobs: null, base, head: HEAD, pulls: null });
    expect(report).toContain('could not be read');
    expect(report).not.toContain('No pull request merged');
  });

  it('reports an unknown range when no earlier green run exists', () => {
    expect(buildNightlyReport({ failedJobs: [], base: null, head: HEAD, pulls: null }))
      .toContain('suspect range is unknown');
  });

  it('flags a cut-off compare listing as missing the newest merges', () => {
    const report = buildNightlyReport({
      failedJobs: [], base, head: HEAD, truncated: true, pulls: [{ number: 1, title: 'A', sha: 'ccccccccc' }],
    });
    expect(report).toContain('the newest merges are not shown');
  });

  it('lists unacquired runner cancellations separately from failing jobs', () => {
    const report = buildNightlyReport({
      failedJobs: [{ name: 'Server tests (1/2)', steps: ['Run server tests'] }],
      neverStarted: ['macOS native release-agent supervision'],
      base,
      head: HEAD,
      pulls: [],
    });
    expect(report).toContain('Failing jobs:\n- Server tests (1/2) — failed step: Run server tests');
    expect(report).toContain('Unacquired runner cancellations (no runner assigned):\n- macOS native release-agent supervision');
    expect(report.indexOf('Failing jobs:')).toBeLessThan(report.indexOf('Unacquired runner cancellations (no runner assigned):'));
  });
});

describe('buildMainRedIssueBody', () => {
  it('carries only job names, the commit range and the run URL', () => {
    const body = buildMainRedIssueBody({
      failedJobs: [{ name: 'Server tests (1/2)', steps: ['Run server tests'] }],
      base: { sha: BASE, runId: 490 },
      head: HEAD,
      runUrl: 'https://github.com/example/repo/actions/runs/500',
      compareBase: 'https://github.com/example/repo/compare',
    });
    expect(body).toContain('Server tests (1/2) — failed step: Run server tests');
    expect(body).toContain(`compare/${BASE}...${HEAD}`);
    expect(body).toContain('https://github.com/example/repo/actions/runs/500');
  });

  it('lists unacquired runner cancellations separately from failed jobs', () => {
    const body = buildMainRedIssueBody({
      failedJobs: [{ name: 'Server tests (1/2)', steps: ['Run server tests'] }],
      neverStarted: ['macOS native release-agent supervision'],
      base: { sha: BASE, runId: 490 },
      head: HEAD,
      runUrl: 'https://github.com/example/repo/actions/runs/500',
      compareBase: 'https://github.com/example/repo/compare',
    });
    expect(body).toContain('Failed jobs:\n- Server tests (1/2) — failed step: Run server tests');
    expect(body).toContain('Unacquired runner cancellations (no runner assigned):\n- macOS native release-agent supervision');
    expect(body.indexOf('Failed jobs:')).toBeLessThan(body.indexOf('Unacquired runner cancellations (no runner assigned):'));
  });

  it('says so when no range is known', () => {
    expect(buildMainRedIssueBody({ failedJobs: null, base: null, head: HEAD, runUrl: 'u', compareBase: 'c' }))
      .toContain('Commit range: unknown');
  });
});

describe('reportMainHealth', () => {
  const logger = { log() {}, error() {} };
  const run = (overrides = {}) => ({
    id: 500, run_number: 10, run_attempt: 1, head_sha: HEAD, head_branch: 'main',
    event: 'push', status: 'completed', conclusion: 'failure', ...overrides,
  });
  const EARLIER_GREEN = run({ id: 490, run_number: 9, head_sha: BASE, event: 'schedule', conclusion: 'success' });
  const RETRY = { ...ENV, CI_RUN_ATTEMPT: '2' };
  const GREEN_RETRY = { ...RETRY, CI_RUN_CONCLUSION: 'success' };
  const runsRoute = (runs) => ({ '/actions/workflows/ci.yml/runs': { workflow_runs: runs } });
  const redRoutes = (issues, current = run(), otherRuns = [EARLIER_GREEN]) => ({
    [`/actions/runs/500/attempts/${current.run_attempt}/jobs`]: RUN_JOBS,
    '/actions/runs/490/attempts/1/jobs': FULL_GREEN_JOBS,
    ...runsRoute([current, ...otherRuns]),
    [`/compare/${BASE}...${HEAD}`]: {
      total_commits: 2,
      commits: [mergeCommit('5555555555', 21, 'Break Windows'), commit('6666666666', 'inner commit')],
    },
    '/issues?': issues,
  });
  const OPEN_ISSUE = { number: 77, title: 'main is red' };
  const PUSH_TIER_BODY = 'Required recovery tier: push';
  const FULL_TIER_BODY = 'Required recovery tier: full';
  const PUSH_GREEN_JOBS = { jobs: [
    { name: 'Server tests (1/4)', conclusion: 'success', steps: [] },
    { name: 'CI Gate', conclusion: 'success', steps: [] },
  ] };
  const FULL_GREEN_JOBS = { jobs: [
    { name: 'Server tests (1/4)', conclusion: 'success', steps: [] },
    { name: 'CI Gate', conclusion: 'success', steps: [] },
    { name: 'Full CI Gate', conclusion: 'success', steps: [] },
  ] };
  const SCOPED_GREEN_JOBS = { jobs: [
    { name: 'Impact', conclusion: 'success', steps: [] },
    { name: 'Server tests (1/4)', conclusion: 'skipped', steps: [] },
    { name: 'CI Gate', conclusion: 'success', steps: [] },
  ] };
  const greenRoutes = (issues, jobs = PUSH_GREEN_JOBS, firstJobs = RUN_JOBS, currentRun = run({ run_attempt: 2, conclusion: 'success' })) => ({
    ...runsRoute([currentRun]),
    [`/actions/runs/500/attempts/${currentRun.run_attempt}/jobs`]: jobs,
    '/actions/runs/500/attempts/1/jobs': firstJobs,
    '/issues?': issues,
  });

  it('does not close the alert on a scoped green run that skipped the server suite (#18457)', async () => {
    const { fetchImpl, writes } = stubFetch(greenRoutes([{ ...OPEN_ISSUE, body: `red\n${PUSH_TIER_BODY}` }], SCOPED_GREEN_JOBS, SCOPED_GREEN_JOBS));
    const result = await reportMainHealth({
      env: GREEN_RETRY, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'none', syncFailed: false });
    expect(writes()).toEqual([]);
  });

  it('keeps the alert open and fails the sync when the green run jobs are unreadable', async () => {
    const { fetchImpl, writes } = stubFetch({
      ...runsRoute([run({ run_attempt: 2, conclusion: 'success' })]), '/issues?': [OPEN_ISSUE], '/jobs?': null,
    });
    const result = await reportMainHealth({
      env: GREEN_RETRY, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'none', syncFailed: true });
    expect(writes()).toEqual([]);
  });

  it('leaves the newer red alert open after an older green rerun', async () => {
    const newerRed = run({ id: 501, run_number: 11, head_sha: BASE });
    const { fetchImpl, writes } = stubFetch({
      ...runsRoute([run({ run_attempt: 2, conclusion: 'success' }), newerRed]),
      '/actions/runs/501/attempts/1/jobs': RUN_JOBS,
      '/issues?': [{ ...OPEN_ISSUE, body: 'Run: https://github.com/example/repo/actions/runs/501' }],
    });
    const result = await reportMainHealth({
      env: GREEN_RETRY, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'none', syncFailed: false });
    expect(writes()).toEqual([]);
  });

  it('ignores a delayed red event after a newer run goes green', async () => {
    const newerGreen = run({ id: 501, run_number: 11, head_sha: BASE, conclusion: 'success' });
    const { fetchImpl, calls, writes } = stubFetch({
      ...redRoutes([], run(), [EARLIER_GREEN, newerGreen]),
      '/actions/runs/501/attempts/1/jobs': PUSH_GREEN_JOBS,
    });
    const result = await reportMainHealth({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'none', syncFailed: false });
    expect(result.report).toContain('Last green run: #490');
    expect(calls.filter(({ url }) => url.includes('/actions/workflows/ci.yml/runs'))).toHaveLength(1);
    expect(writes()).toEqual([]);
  });

  it.each([
    [{ CI_RUN_CONCLUSION: 'cancelled' }],
    [{ CI_RUN_EVENT: 'pull_request' }],
    [{ CI_RUN_BRANCH: 'feature' }],
  ])('ignores a run that says nothing about main (%o)', async (override) => {
    const { fetchImpl } = stubFetch({});
    const result = await reportMainHealth({ env: { ...ENV, ...override }, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toEqual({ ran: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  // Run 43934445327: the macOS runner was never acquired, GitHub cancelled the
  // job with no steps, and the gates failed because a selected job was not green.
  const GATES = [
    { name: 'CI Gate', conclusion: 'failure', steps: [{ name: 'Require every selected job to pass', conclusion: 'failure' }] },
    { name: 'Full CI Gate', conclusion: 'failure', steps: [{ name: 'Require the aggregate gate to have passed', conclusion: 'failure' }] },
  ];
  const NEVER_ACQUIRED = { name: 'macOS native release-agent supervision', conclusion: 'cancelled', steps: [] };

  it.each([[1, 'push'], [2, 'schedule']])('dispatches a delayed capacity retry on attempt %i (%s)', async (attempt, event) => {
    const { fetchImpl, writes, calls } = stubFetch({ ...runsRoute([run({ run_attempt: attempt, event })]),
      [`/actions/runs/500/attempts/${attempt}/jobs`]: { jobs: [NEVER_ACQUIRED, ...GATES] },
      '/issues?': [OPEN_ISSUE] });
    const result = await reportMainHealth({ env: { ...ENV, CI_RUN_ATTEMPT: String(attempt), CI_RUN_EVENT: event },
      logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toEqual({ ran: false, inconclusive: true });
    expect(writes().map(({ method, url, body }) => [method, new URL(url).pathname, body])).toEqual([[
      'POST',
      '/repos/example/repo/actions/workflows/ci-capacity-retry.yml/dispatches',
      { ref: 'main', inputs: { run_id: '500', run_attempt: String(attempt), run_event: event } },
    ]]);
    expect(calls.some(({ url }) => url.includes('/issues?'))).toBe(false);
  });

  it('reports syncFailed when dispatching the delayed capacity retry fails', async () => {
    const { fetchImpl, writes } = stubFetch({
      ...runsRoute([run({ run_attempt: 1, event: 'schedule' })]),
      '/actions/runs/500/attempts/1/jobs': { jobs: [NEVER_ACQUIRED, ...GATES] },
    }, { writeStatus: 500 });
    const result = await reportMainHealth({
      env: { ...ENV, CI_RUN_ATTEMPT: '1', CI_RUN_EVENT: 'schedule' },
      logger,
      writeSummary: vi.fn(),
      fetchImpl,
    });
    expect(result).toEqual({ ran: false, inconclusive: true, syncFailed: true });
    expect(writes().map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
      ['POST', '/repos/example/repo/actions/workflows/ci-capacity-retry.yml/dispatches'],
    ]);
  });

  describe('delayed capacity retry failure reporting', () => {
    const RETRY_ENV = {
      ...ENV,
      CI_WORKFLOW_NAME: 'Delayed CI capacity retry',
      CI_WORKFLOW_TITLE: 'Delayed capacity retry for CI run 500 (attempt 1)',
      CI_RUN_ID: '900',
      CI_RUN_ATTEMPT: '1',
      CI_RUN_EVENT: 'workflow_dispatch',
      CI_RUN_CONCLUSION: 'failure',
    };
    const retryRun = (overrides = {}) => ({
      id: 900,
      run_number: 42,
      run_attempt: 1,
      head_sha: HEAD,
      head_branch: 'main',
      event: 'workflow_dispatch',
      path: '.github/workflows/ci-capacity-retry.yml@refs/heads/main',
      display_title: 'Delayed capacity retry for CI run 500 (attempt 1)',
      status: 'completed',
      conclusion: 'failure',
      ...overrides,
    });

    it.each([
      ['failure', 'schedule', [], 'created', 'full'],
      ['timed_out', 'push', [], 'created', 'push'],
      ['cancelled', 'schedule', [OPEN_ISSUE], 'updated', 'full'],
    ])('alerts via main-health when delayed retry ends in %s (%s, %s)', async (conclusion, event, issues, action, expectedTier) => {
      const writeSummary = vi.fn();
      const { fetchImpl, writes } = stubFetch({
        '/actions/runs/900': retryRun({ conclusion }),
        ...runsRoute([run({ run_attempt: 1, event })]),
        '/actions/runs/500/attempts/1/jobs': { jobs: [NEVER_ACQUIRED, ...GATES] },
        '/issues?': issues,
      });

      const result = await reportMainHealth({
        env: { ...RETRY_ENV, CI_RUN_CONCLUSION: conclusion },
        logger,
        writeSummary,
        fetchImpl,
      });

      expect(result).toMatchObject({ ran: true, action, syncFailed: false });
      expect(writes()[0].body.body).toContain(`ended with \`${conclusion}\``);
      expect(writes()[0].body.body).toContain('/actions/runs/500');
      expect(writes()[0].body.body).toContain('/actions/runs/900');
      expect(writes()[0].body.body).toContain('No runner was acquired for: macOS native release-agent supervision.');
      expect(writes()[0].body.body).toContain(`Required recovery tier: ${expectedTier}`);
      expect(writeSummary).toHaveBeenCalledWith(expect.stringContaining(`ended with \`${conclusion}\``));
    });

    it('preserves sticky full recovery tier when a push delayed retry fails while a full-tier issue is open', async () => {
      const fullIssue = { number: 77, title: 'main is red', body: 'Full CI failed\n\nRequired recovery tier: full' };
      const { fetchImpl, writes } = stubFetch({
        '/actions/runs/900': retryRun({ conclusion: 'cancelled' }),
        ...runsRoute([run({ run_attempt: 1, event: 'push' })]),
        '/actions/runs/500/attempts/1/jobs': { jobs: [NEVER_ACQUIRED, ...GATES] },
        '/issues?': [fullIssue],
      });

      const result = await reportMainHealth({
        env: { ...RETRY_ENV, CI_RUN_CONCLUSION: 'cancelled' },
        logger,
        writeSummary: vi.fn(),
        fetchImpl,
      });

      expect(result).toMatchObject({ ran: true, action: 'updated', syncFailed: false });
      expect(writes()[0].body.body).toContain('Required recovery tier: full');
      expect(writes()[0].body.body).toContain('### Latest push CI failure');
      expect(writes()[0].body.body).toContain('/actions/runs/900');
    });

    it('skips cleanly when the original CI run already advanced or was superseded by a newer covering run', async () => {
      const advanced = stubFetch({
        '/actions/runs/900': retryRun({ conclusion: 'cancelled' }),
        ...runsRoute([run({ run_attempt: 2, status: 'in_progress', conclusion: null })]),
      });
      expect(await reportMainHealth({
        env: { ...RETRY_ENV, CI_RUN_CONCLUSION: 'cancelled' },
        logger,
        writeSummary: vi.fn(),
        fetchImpl: advanced.fetchImpl,
      })).toEqual({ ran: true, action: 'none', syncFailed: false });
      expect(advanced.writes()).toEqual([]);

      const newerSchedule = run({ id: 501, run_number: 11, head_sha: BASE, event: 'schedule', conclusion: 'success' });
      const superseded = stubFetch({
        '/actions/runs/900': retryRun({ conclusion: 'failure' }),
        ...runsRoute([newerSchedule, run({ run_attempt: 1, event: 'schedule' })]),
        '/actions/runs/501/attempts/1/jobs': { jobs: [{ name: 'Full CI Gate', conclusion: 'success', steps: [] }] },
      });
      expect(await reportMainHealth({
        env: RETRY_ENV,
        logger,
        writeSummary: vi.fn(),
        fetchImpl: superseded.fetchImpl,
      })).toEqual({ ran: true, action: 'none', syncFailed: false });
      expect(superseded.writes()).toEqual([]);
    });

    it('ignores successful or non-main delayed retry completions', async () => {
      const { fetchImpl } = stubFetch({});
      expect(await reportMainHealth({
        env: { ...RETRY_ENV, CI_RUN_CONCLUSION: 'success' },
        logger,
        writeSummary: vi.fn(),
        fetchImpl,
      })).toEqual({ ran: false });
      expect(await reportMainHealth({
        env: { ...RETRY_ENV, CI_RUN_BRANCH: 'feature/test' },
        logger,
        writeSummary: vi.fn(),
        fetchImpl,
      })).toEqual({ ran: false });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('reports syncFailed when retry metadata is unreadable, title is unparseable, or issue write fails', async () => {
      const unreadableRetry = stubFetch({ '/actions/runs/900': null });
      expect(await reportMainHealth({
        env: RETRY_ENV,
        logger,
        writeSummary: vi.fn(),
        fetchImpl: unreadableRetry.fetchImpl,
      })).toMatchObject({ ran: true, action: 'none', syncFailed: true });

      const unparseableTitle = stubFetch({
        '/actions/runs/900': retryRun({ display_title: 'Delayed CI capacity retry', conclusion: 'startup_failure' }),
      });
      expect(await reportMainHealth({
        env: { ...RETRY_ENV, CI_RUN_CONCLUSION: 'startup_failure' },
        logger,
        writeSummary: vi.fn(),
        fetchImpl: unparseableTitle.fetchImpl,
      })).toMatchObject({ ran: true, action: 'none', syncFailed: true });

      const writeFailed = stubFetch({
        '/actions/runs/900': retryRun({ conclusion: 'failure' }),
        ...runsRoute([run({ run_attempt: 1, event: 'schedule' })]),
        '/actions/runs/500/attempts/1/jobs': { jobs: [NEVER_ACQUIRED, ...GATES] },
        '/issues?': [],
      }, { writeStatus: 500 });
      expect(await reportMainHealth({
        env: RETRY_ENV,
        logger,
        writeSummary: vi.fn(),
        fetchImpl: writeFailed.fetchImpl,
      })).toMatchObject({ ran: true, action: 'created', syncFailed: true });
    });
  });

  it.each([[[], 'created'], [[OPEN_ISSUE], 'updated']])('alerts on exhausted capacity with the runner name: %s', async (issues, action) => {
    const { fetchImpl, writes } = stubFetch({ ...runsRoute([run({ run_attempt: 3 })]),
      '/actions/runs/500/attempts/3/jobs': { jobs: [NEVER_ACQUIRED, ...GATES] }, '/issues?': issues });
    const result = await reportMainHealth({ env: { ...ENV, CI_RUN_ATTEMPT: '3' }, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action, syncFailed: false });
    expect(writes()[0].body.body).toContain('No runner was acquired for: macOS native release-agent supervision.');
    expect(writes().some(({ url }) => url.endsWith('/rerun-failed-jobs'))).toBe(false);
  });

  it.each([
    [1, 'schedule', [], 'created', [['POST', '/repos/example/repo/issues'], ['POST', '/repos/example/repo/actions/runs/500/rerun-failed-jobs']]],
    [2, 'push', [], 'created', [['POST', '/repos/example/repo/issues'], ['POST', '/repos/example/repo/actions/runs/500/rerun-failed-jobs']]],
    [2, 'schedule', [OPEN_ISSUE], 'updated', [
      ['PATCH', '/repos/example/repo/issues/77'],
      ['POST', '/repos/example/repo/issues/77/comments'],
      ['POST', '/repos/example/repo/actions/runs/500/rerun-failed-jobs'],
    ]],
  ])('alerts immediately and requests a bounded rerun on mixed failure + unacquired runner (attempt %i, %s, %s)', async (attempt, event, issues, action, expectedWrites) => {
    const current = run({ run_attempt: attempt, event });
    const { fetchImpl, writes } = stubFetch({
      ...redRoutes(issues, current),
      [`/actions/runs/500/attempts/${attempt}/jobs`]: { jobs: [...RUN_JOBS.jobs, NEVER_ACQUIRED] },
    });
    const writeSummary = vi.fn();
    const result = await reportMainHealth({
      env: { ...ENV, CI_RUN_ATTEMPT: String(attempt), CI_RUN_EVENT: event },
      logger,
      writeSummary,
      fetchImpl,
    });
    expect(result).toMatchObject({ ran: true, action, syncFailed: false });
    expect(writes().map(({ method, url }) => [method, new URL(url).pathname])).toEqual(expectedWrites);
    const issueText = writes()[0].body.body;
    expect(issueText).toContain('Windows server unit tests (1/3) — failed step: Run server tests on Windows');
    expect(issueText).toContain('Unacquired runner cancellations (no runner assigned):\n- macOS native release-agent supervision');
    expect(writeSummary).toHaveBeenCalledWith(expect.stringContaining('Unacquired runner cancellations (no runner assigned):\n- macOS native release-agent supervision'));
  });

  it('stops requesting mixed-failure reruns at the capacity attempt limit while still alerting', async () => {
    const current = run({ run_attempt: 3, event: 'schedule' });
    const { fetchImpl, writes } = stubFetch({
      ...redRoutes([], current),
      '/actions/runs/500/attempts/3/jobs': { jobs: [...RUN_JOBS.jobs, NEVER_ACQUIRED] },
    });
    const result = await reportMainHealth({
      env: { ...ENV, CI_RUN_ATTEMPT: '3', CI_RUN_EVENT: 'schedule' },
      logger,
      writeSummary: vi.fn(),
      fetchImpl,
    });
    expect(result).toMatchObject({ ran: true, action: 'created', syncFailed: false });
    expect(writes().map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
      ['POST', '/repos/example/repo/issues'],
    ]);
    expect(writes()[0].body.body).toContain('Windows server unit tests (1/3) — failed step: Run server tests on Windows');
    expect(writes()[0].body.body).toContain('Unacquired runner cancellations (no runner assigned):\n- macOS native release-agent supervision');
  });

  it('does not rerun or alert for a superseded mixed-failure run', async () => {
    const newerGreen = run({ id: 501, run_number: 11, head_sha: BASE, event: 'schedule', conclusion: 'success' });
    const current = run({ run_attempt: 1, event: 'schedule' });
    const { fetchImpl, writes } = stubFetch({
      ...redRoutes([], current, [EARLIER_GREEN, newerGreen]),
      '/actions/runs/500/attempts/1/jobs': { jobs: [...RUN_JOBS.jobs, NEVER_ACQUIRED] },
      '/actions/runs/501/attempts/1/jobs': FULL_GREEN_JOBS,
    });
    const result = await reportMainHealth({
      env: { ...ENV, CI_RUN_ATTEMPT: '1', CI_RUN_EVENT: 'schedule' },
      logger,
      writeSummary: vi.fn(),
      fetchImpl,
    });
    expect(result).toMatchObject({ action: 'none', syncFailed: false });
    expect(writes()).toEqual([]);
  });

  it('records unacquired runners in the push section of a sticky full-tier issue and still requests a rerun', async () => {
    const originalFullBody = buildMainRedIssueBody({
      failedJobs: [{ name: 'Browser suites (1/2)', steps: ['Run browser suites'] }],
      base: { sha: 'd'.repeat(40), runId: 480 },
      head: 'c'.repeat(40),
      runUrl: 'https://github.com/example/repo/actions/runs/499',
      compareBase: 'https://github.com/example/repo/compare',
      requiredTier: 'full',
    });
    const current = run({ run_attempt: 1, event: 'push' });
    const { fetchImpl, writes } = stubFetch({
      ...redRoutes([{ ...OPEN_ISSUE, body: originalFullBody }], current),
      '/actions/runs/500/attempts/1/jobs': { jobs: [...RUN_JOBS.jobs, NEVER_ACQUIRED] },
    });
    const result = await reportMainHealth({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'updated', syncFailed: false });
    expect(writes().map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
      ['PATCH', '/repos/example/repo/issues/77'],
      ['POST', '/repos/example/repo/issues/77/comments'],
      ['POST', '/repos/example/repo/actions/runs/500/rerun-failed-jobs'],
    ]);
    const updatedBody = writes()[0].body.body;
    expect(updatedBody).toContain('### Latest push CI failure');
    expect(updatedBody).toContain('Unacquired runner cancellations (no runner assigned):\n- macOS native release-agent supervision');
  });

  it('keeps syncFailed false when a mixed-failure alert succeeds but GitHub rejects the rerun', async () => {
    const current = run({ run_attempt: 1, event: 'schedule' });
    const { fetchImpl, writes } = stubFetch({
      ...redRoutes([], current),
      '/actions/runs/500/attempts/1/jobs': { jobs: [...RUN_JOBS.jobs, NEVER_ACQUIRED] },
    }, { rerunStatus: 403 });
    const result = await reportMainHealth({
      env: { ...ENV, CI_RUN_ATTEMPT: '1', CI_RUN_EVENT: 'schedule' },
      logger,
      writeSummary: vi.fn(),
      fetchImpl,
    });
    expect(result).toMatchObject({ action: 'created', syncFailed: false });
    expect(writes().map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
      ['POST', '/repos/example/repo/issues'],
      ['POST', '/repos/example/repo/actions/runs/500/rerun-failed-jobs'],
    ]);
  });

  it('ignores newer cancellations, unrelated runs and a runner-capacity-only attempt', async () => {
    const capacity = run({ id: 501, run_number: 11, run_attempt: 2 });
    const cancelled = run({ id: 502, run_number: 12, conclusion: 'cancelled' });
    const pr = run({ id: 503, run_number: 13, event: 'pull_request', conclusion: 'success' });
    const otherBranch = run({ id: 504, run_number: 14, head_branch: 'feature', conclusion: 'success' });
    const { fetchImpl, calls, writes } = stubFetch({
      ...redRoutes([], run({ run_attempt: 2 }), [EARLIER_GREEN, pr, cancelled, otherBranch, capacity]),
      '/actions/runs/501/attempts/2/jobs': { jobs: [NEVER_ACQUIRED, ...GATES] },
      '/actions/runs/501/attempts/1': run({ id: 501, run_number: 11, conclusion: 'cancelled' }),
    });
    const result = await reportMainHealth({ env: RETRY, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'created', syncFailed: false });
    expect(calls.filter(({ url }) => url.includes('/actions/runs/501/') && url.includes('/jobs')).map(({ url }) => new URL(url).pathname))
      .toEqual(['/repos/example/repo/actions/runs/501/attempts/2/jobs']);
    expect(writes()).toHaveLength(1);
  });

  it('preserves a newer red verdict when a retry of it is cancelled', async () => {
    const newerRed = run({ id: 501, run_number: 11, head_sha: BASE });
    const { fetchImpl, writes } = stubFetch({
      ...runsRoute([run({ conclusion: 'success' }), { ...newerRed, run_attempt: 2, conclusion: 'cancelled' }]),
      '/actions/runs/501/attempts/1/jobs': RUN_JOBS,
      '/actions/runs/501/attempts/1': newerRed,
      '/issues?': [{ ...OPEN_ISSUE, body: 'Run: https://github.com/example/repo/actions/runs/501' }],
    });
    const result = await reportMainHealth({
      env: { ...ENV, CI_RUN_CONCLUSION: 'success' }, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'none', syncFailed: false });
    expect(writes()).toEqual([]);
  });

  it('does not close the alert when the newer red result cannot be classified', async () => {
    const { fetchImpl, writes } = stubFetch({
      ...runsRoute([run({ conclusion: 'success' }), run({ id: 501, run_number: 11 })]),
      '/actions/runs/501/attempts/1/jobs': null,
      '/issues?': [OPEN_ISSUE],
    });
    const result = await reportMainHealth({
      env: { ...ENV, CI_RUN_CONCLUSION: 'success' }, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'none', syncFailed: true });
    expect(writes()).toEqual([]);
  });

  it('ignores a red replay when the same run’s current attempt is green', async () => {
    const { fetchImpl, writes } = stubFetch(redRoutes([OPEN_ISSUE], run({ run_attempt: 2, conclusion: 'success' })));
    const result = await reportMainHealth({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'none', syncFailed: false });
    expect(writes()).toEqual([]);
  });

  it('lets a newer green push close a push-tier alert from an older red run', async () => {
    const olderRed = run({ id: 499, run_number: 9, head_sha: BASE });
    const { fetchImpl, writes } = stubFetch({
      ...runsRoute([olderRed, run({ conclusion: 'success' })]),
      '/actions/runs/500/attempts/1/jobs': PUSH_GREEN_JOBS,
      '/issues?': [{ ...OPEN_ISSUE, body: `Run: https://github.com/example/repo/actions/runs/499\n${PUSH_TIER_BODY}` }],
    });
    const result = await reportMainHealth({
      env: { ...ENV, CI_RUN_CONCLUSION: 'success' }, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'closed', syncFailed: false });
    expect(writes()).toHaveLength(1);
  });

  it('does not let a green push run with Server tests close an open full-tier or unmarked alert', async () => {
    for (const body of [`Run: https://github.com/example/repo/actions/runs/499\n${FULL_TIER_BODY}`, 'Run: https://github.com/example/repo/actions/runs/499']) {
      const { fetchImpl, writes } = stubFetch({
        ...runsRoute([run({ conclusion: 'success' })]),
        '/actions/runs/500/attempts/1/jobs': PUSH_GREEN_JOBS,
        '/issues?': [{ ...OPEN_ISSUE, body }],
      });
      const result = await reportMainHealth({
        env: { ...ENV, CI_RUN_CONCLUSION: 'success' }, logger, writeSummary: vi.fn(), fetchImpl,
      });
      expect(result).toMatchObject({ action: 'none', syncFailed: false });
      expect(writes()).toEqual([]);
    }
  });

  it('does not let a newer green push run supersede a red schedule run', async () => {
    const newerGreenPush = run({ id: 501, run_number: 11, head_sha: BASE, event: 'push', conclusion: 'success' });
    const scheduleRed = run({ run_attempt: 2, event: 'schedule' });
    const { fetchImpl, writes } = stubFetch({
      ...redRoutes([], scheduleRed, [EARLIER_GREEN, newerGreenPush]),
      '/actions/runs/490/attempts/1/jobs': FULL_GREEN_JOBS,
    });
    const result = await reportMainHealth({
      env: { ...RETRY, CI_RUN_EVENT: 'schedule' }, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'created', syncFailed: false });
    expect(writes()).toHaveLength(1);
    expect(writes()[0].body.body).toContain(FULL_TIER_BODY);
  });

  it('chooses the last green schedule run with Full CI Gate as bisect base for a red schedule run, skipping intervening green push runs', async () => {
    const interveningPush = run({ id: 495, run_number: 9, head_sha: 'c'.repeat(40), event: 'push', conclusion: 'success' });
    const scheduleWithoutFullGate = run({ id: 492, run_number: 8, head_sha: 'd'.repeat(40), event: 'schedule', conclusion: 'success' });
    const lastFullGreen = run({ id: 490, run_number: 7, head_sha: BASE, event: 'schedule', conclusion: 'success' });
    const scheduleRed = run({ run_attempt: 2, event: 'schedule' });
    const { fetchImpl, writes } = stubFetch({
      ...redRoutes([], scheduleRed, [interveningPush, scheduleWithoutFullGate, lastFullGreen]),
      '/actions/runs/492/attempts/1/jobs': PUSH_GREEN_JOBS,
      '/actions/runs/490/attempts/1/jobs': FULL_GREEN_JOBS,
    });
    const result = await reportMainHealth({
      env: { ...RETRY, CI_RUN_EVENT: 'schedule' }, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'created', syncFailed: false });
    expect(result.report).toContain('Last green run: #490');
    expect(writes()[0].body.body).toContain(`${BASE}...${HEAD}`);
    expect(writes()[0].body.body).toContain(FULL_TIER_BODY);
  });

  it('queries event=schedule runs when page 1 holds only push runs and the failed schedule run, deduplicating already-checked schedule runs', async () => {
    const pushRun = run({ id: 499, run_number: 99, head_sha: 'c'.repeat(40), event: 'push', conclusion: 'success' });
    const olderFullGreen = run({ id: 420, run_number: 20, head_sha: BASE, event: 'schedule', conclusion: 'success' });
    const scheduleRed = run({ run_number: 100, run_attempt: 2, event: 'schedule' });
    const { fetchImpl, calls, writes } = stubFetch({
      '/actions/workflows/ci.yml/runs?branch=main&per_page=100&event=schedule': { workflow_runs: [scheduleRed, olderFullGreen] },
      ...redRoutes([], scheduleRed, [pushRun]),
      '/actions/runs/420/attempts/1/jobs': FULL_GREEN_JOBS,
    });
    const result = await reportMainHealth({
      env: { ...RETRY, CI_RUN_EVENT: 'schedule' }, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'created', syncFailed: false });
    expect(result.report).toContain('Last green run: #420');
    expect(result.report).toContain('#21 Break Windows');
    expect(writes()[0].body.body).toContain(`${BASE}...${HEAD}`);
    expect(writes()[0].body.body).toContain(FULL_TIER_BODY);
    expect(calls.filter(({ url }) => url.includes('event=schedule'))).toHaveLength(1);

    // A non-full schedule run already checked on page 1 must not have its jobs re-fetched during the fallback pass.
    const scheduleWithoutFullGate = run({ id: 498, run_number: 98, head_sha: 'd'.repeat(40), event: 'schedule', conclusion: 'success' });
    const { fetchImpl: dedupFetch, calls: dedupCalls, writes: dedupWrites } = stubFetch({
      '/actions/workflows/ci.yml/runs?branch=main&per_page=100&event=schedule': { workflow_runs: [scheduleRed, scheduleWithoutFullGate, olderFullGreen] },
      ...redRoutes([], scheduleRed, [pushRun, scheduleWithoutFullGate]),
      '/actions/runs/498/attempts/1/jobs': PUSH_GREEN_JOBS,
      '/actions/runs/420/attempts/1/jobs': FULL_GREEN_JOBS,
    });
    const dedupResult = await reportMainHealth({
      env: { ...RETRY, CI_RUN_EVENT: 'schedule' }, logger, writeSummary: vi.fn(), fetchImpl: dedupFetch,
    });
    expect(dedupResult).toMatchObject({ action: 'created', syncFailed: false });
    expect(dedupResult.report).toContain('Last green run: #420');
    expect(dedupWrites()[0].body.body).toContain(`${BASE}...${HEAD}`);
    expect(dedupCalls.filter(({ url }) => url.includes('/actions/runs/498/attempts/1/jobs'))).toHaveLength(1);
  });

  it('fails closed to an unknown range when the fallback event=schedule query fails or has unreadable jobs', async () => {
    const pushRun = run({ id: 499, run_number: 99, head_sha: 'c'.repeat(40), event: 'push', conclusion: 'success' });
    const scheduleRed = run({ run_number: 100, run_attempt: 2, event: 'schedule' });
    const { fetchImpl: queryFailFetch, writes: queryFailWrites } = stubFetch({
      '/actions/workflows/ci.yml/runs?branch=main&per_page=100&event=schedule': null,
      ...redRoutes([], scheduleRed, [pushRun]),
    });
    const queryFailResult = await reportMainHealth({
      env: { ...RETRY, CI_RUN_EVENT: 'schedule' }, logger, writeSummary: vi.fn(), fetchImpl: queryFailFetch,
    });
    expect(queryFailResult).toMatchObject({ action: 'created', syncFailed: false });
    expect(queryFailResult.report).toContain('suspect range is unknown');
    expect(queryFailWrites()[0].body.body).toContain('Commit range: unknown');

    const unreadableScheduleGreen = run({ id: 450, run_number: 50, head_sha: 'd'.repeat(40), event: 'schedule', conclusion: 'success' });
    const olderFullGreen = run({ id: 420, run_number: 20, head_sha: BASE, event: 'schedule', conclusion: 'success' });
    const { fetchImpl: unreadableJobsFetch, calls: unreadableCalls, writes: unreadableWrites } = stubFetch({
      '/actions/workflows/ci.yml/runs?branch=main&per_page=100&event=schedule': { workflow_runs: [scheduleRed, unreadableScheduleGreen, olderFullGreen] },
      ...redRoutes([], scheduleRed, [pushRun]),
      '/actions/runs/450/attempts/1/jobs': null,
      '/actions/runs/420/attempts/1/jobs': FULL_GREEN_JOBS,
    });
    const unreadableResult = await reportMainHealth({
      env: { ...RETRY, CI_RUN_EVENT: 'schedule' }, logger, writeSummary: vi.fn(), fetchImpl: unreadableJobsFetch,
    });
    expect(unreadableResult).toMatchObject({ action: 'created', syncFailed: false });
    expect(unreadableResult.report).toContain('suspect range is unknown');
    expect(unreadableWrites()[0].body.body).toContain('Commit range: unknown');
    expect(unreadableCalls.some(({ url }) => url.includes('/actions/runs/420/'))).toBe(false);
  });

  it('skips an earlier green scoped push when finding the bisect base for a red push, and fails closed if unreadable', async () => {
    const scopedGreenPush = run({ id: 495, run_number: 9, head_sha: 'c'.repeat(40), event: 'push', conclusion: 'success' });
    const earlierPushGreen = run({ id: 490, run_number: 8, head_sha: BASE, event: 'push', conclusion: 'success' });
    const redPush = run({ run_attempt: 2, event: 'push' });
    const { fetchImpl, writes } = stubFetch({
      ...redRoutes([], redPush, [scopedGreenPush, earlierPushGreen]),
      '/actions/runs/495/attempts/1/jobs': SCOPED_GREEN_JOBS,
      '/actions/runs/490/attempts/1/jobs': PUSH_GREEN_JOBS,
    });
    const result = await reportMainHealth({ env: RETRY, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'created', syncFailed: false });
    expect(result.report).toContain('Last green run: #490');
    expect(writes()[0].body.body).toContain(`${BASE}...${HEAD}`);
    expect(writes()[0].body.body).not.toContain('c'.repeat(40));

    // Unreadable jobs on the intervening green push must fail closed (unknown range), not skip past it.
    const { fetchImpl: unreadableFetch, writes: unreadableWrites } = stubFetch({
      ...redRoutes([], redPush, [scopedGreenPush, earlierPushGreen]),
      '/actions/runs/495/attempts/1/jobs': null,
      '/actions/runs/490/attempts/1/jobs': PUSH_GREEN_JOBS,
    });
    const unreadableResult = await reportMainHealth({ env: RETRY, logger, writeSummary: vi.fn(), fetchImpl: unreadableFetch });
    expect(unreadableResult).toMatchObject({ action: 'created', syncFailed: false });
    expect(unreadableResult.report).toContain('suspect range is unknown');
    expect(unreadableWrites()[0].body.body).toContain('Commit range: unknown');
  });

  it('does not let a newer green scoped push suppress a red push, and fails closed if its jobs are unreadable', async () => {
    const newerScopedPush = run({ id: 501, run_number: 11, head_sha: 'c'.repeat(40), event: 'push', conclusion: 'success' });
    const redPush = run({ run_attempt: 2, event: 'push' });
    const { fetchImpl, writes } = stubFetch({
      ...redRoutes([], redPush, [EARLIER_GREEN, newerScopedPush]),
      '/actions/runs/501/attempts/1/jobs': SCOPED_GREEN_JOBS,
    });
    const result = await reportMainHealth({ env: RETRY, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'created', syncFailed: false });
    expect(writes()).toHaveLength(1);
    expect(writes()[0].body.body).toContain(PUSH_TIER_BODY);

    // Unreadable jobs on the newer green push must fail closed rather than suppressing or proceeding blindly.
    const { fetchImpl: unreadableFetch, writes: unreadableWrites } = stubFetch({
      ...redRoutes([], redPush, [EARLIER_GREEN, newerScopedPush]),
      '/actions/runs/501/attempts/1/jobs': null,
    });
    const unreadableResult = await reportMainHealth({ env: RETRY, logger, writeSummary: vi.fn(), fetchImpl: unreadableFetch });
    expect(unreadableResult).toMatchObject({ action: 'none', syncFailed: true });
    expect(unreadableWrites()).toEqual([]);
  });

  it('preserves sticky full recovery tier and original full-tier evidence when red pushes update a full-tier issue, and closes on green schedule with Full CI Gate', async () => {
    const fullBase = 'd'.repeat(40);
    const fullHead = 'c'.repeat(40);
    const originalFullBody = buildMainRedIssueBody({
      failedJobs: [{ name: 'macOS native release-agent supervision', steps: ['Run macOS tests'] }],
      base: { sha: fullBase, runId: 480 },
      head: fullHead,
      runUrl: 'https://github.com/example/repo/actions/runs/499',
      compareBase: 'https://github.com/example/repo/compare',
      requiredTier: 'full',
    });
    const openFull = { ...OPEN_ISSUE, body: originalFullBody };
    const { fetchImpl: redFetch, writes: redWrites } = stubFetch(redRoutes([openFull], run(), [EARLIER_GREEN]));
    const redResult = await reportMainHealth({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl: redFetch });
    expect(redResult).toMatchObject({ action: 'updated', syncFailed: false });
    const updatedBody = redWrites()[0].body.body;
    expect(updatedBody.match(/^Required recovery tier: full$/gm)).toHaveLength(1);
    // Original full-tier failure and bisect range remain intact.
    expect(updatedBody).toContain('https://github.com/example/repo/actions/runs/499');
    expect(updatedBody).toContain('macOS native release-agent supervision — failed step: Run macOS tests');
    expect(updatedBody).toContain(`${fullBase}...${fullHead}`);
    // Latest push failure is recorded separately underneath.
    expect(updatedBody).toContain('### Latest push CI failure');
    expect(updatedBody).toContain('https://github.com/example/repo/actions/runs/500');
    expect(updatedBody).toContain(`${BASE}...${HEAD}`);

    // A second red push replaces only the latest push section, still preserving the original full-tier evidence.
    const secondHead = 'e'.repeat(40);
    const secondPush = run({ id: 501, run_number: 11, head_sha: secondHead });
    const { fetchImpl: redFetch2, writes: redWrites2 } = stubFetch({
      ...redRoutes([{ ...OPEN_ISSUE, body: updatedBody }], secondPush, [EARLIER_GREEN]),
      '/actions/runs/501/attempts/1/jobs': RUN_JOBS,
      [`/compare/${BASE}...${secondHead}`]: { total_commits: 1, commits: [] },
    });
    const redResult2 = await reportMainHealth({
      env: { ...ENV, CI_RUN_ID: '501', CI_RUN_SHA: secondHead }, logger, writeSummary: vi.fn(), fetchImpl: redFetch2,
    });
    expect(redResult2).toMatchObject({ action: 'updated', syncFailed: false });
    const updatedBody2 = redWrites2()[0].body.body;
    expect(updatedBody2.match(/^Required recovery tier: full$/gm)).toHaveLength(1);
    expect(updatedBody2.match(/^### Latest push CI failure$/gm)).toHaveLength(1);
    expect(updatedBody2).toContain(`${fullBase}...${fullHead}`);
    expect(updatedBody2).toContain('https://github.com/example/repo/actions/runs/501');
    expect(updatedBody2).not.toContain('https://github.com/example/repo/actions/runs/500');

    const { fetchImpl: greenFetch, writes: greenWrites } = stubFetch({
      ...runsRoute([run({ id: 502, run_number: 12, event: 'schedule', conclusion: 'success' })]),
      '/actions/runs/502/attempts/1/jobs': FULL_GREEN_JOBS,
      '/issues?': [{ ...OPEN_ISSUE, body: updatedBody2 }],
    });
    const greenResult = await reportMainHealth({
      env: { ...ENV, CI_RUN_ID: '502', CI_RUN_EVENT: 'schedule', CI_RUN_CONCLUSION: 'success' },
      logger, writeSummary: vi.fn(), fetchImpl: greenFetch,
    });
    expect(greenResult).toMatchObject({ action: 'closed', syncFailed: false });
    expect(greenWrites()).toHaveLength(1);
    expect(greenWrites()[0].body.body).toContain(mainHealthRecoveryLine(HEAD, 'https://github.com/example/repo/actions/runs/502'));
  });

  it('ignores an old rerun outside the recent run list when there is a newer verdict', async () => {
    const { fetchImpl, writes } = stubFetch({
      ...runsRoute([run({ id: 501, run_number: 11, conclusion: 'success' })]),
      '/actions/runs/501/attempts/1/jobs': PUSH_GREEN_JOBS,
      '/jobs?': { jobs: [] },
      '/actions/runs/500': run({ path: '.github/workflows/ci.yml' }),
    });
    const result = await reportMainHealth({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'none', syncFailed: false });
    expect(writes()).toEqual([]);
  });

  it('still reports red when a real failure sits beside a never-started job', async () => {
    const stub = stubFetch({ ...redRoutes([], run({ run_attempt: 2 })), '/actions/runs/500/attempts/2/jobs': { jobs: [...RUN_JOBS.jobs, NEVER_ACQUIRED] } });
    const result = await reportMainHealth({ env: RETRY, logger, writeSummary: vi.fn(), fetchImpl: stub.fetchImpl });
    expect(result.action).toBe('created');
    expect(stub.writes()[0].body.body).toContain('Windows server unit tests (1/3) — failed step');
  });

  it('names a job cancelled after it started as a timeout suspect and stays red', async () => {
    const stub = stubFetch({ ...redRoutes([], run({ run_attempt: 2 })), '/actions/runs/500/attempts/2/jobs': { jobs: [
      { name: 'Browser suites (1/2)', conclusion: 'cancelled', steps: [{ name: 'Run browser suites', conclusion: 'cancelled' }] },
      ...GATES,
    ] } });
    const result = await reportMainHealth({ env: RETRY, logger, writeSummary: vi.fn(), fetchImpl: stub.fetchImpl });
    expect(result.action).toBe('created');
    expect(stub.writes()[0].body.body).toContain('Browser suites (1/2) — cancelled after it started (a job timeout or a lost runner)');
  });

  it('names a timed_out job without a failed step', async () => {
    const stub = stubFetch({ ...redRoutes([], run({ run_attempt: 2, conclusion: 'timed_out' })), '/actions/runs/500/attempts/2/jobs': { jobs: [
      { name: 'DB tests', conclusion: 'timed_out', steps: [] }, ...GATES,
    ] } });
    await reportMainHealth({ env: { ...RETRY, CI_RUN_CONCLUSION: 'timed_out' }, logger, writeSummary: vi.fn(), fetchImpl: stub.fetchImpl });
    expect(stub.writes()[0].body.body).toContain('DB tests — timed out');
  });

  it('opens the issue on the first red attempt when a job names its failed tests', async () => {
    const { fetchImpl, writes } = stubFetch({
      ...redRoutes([]),
      '/actions/runs/500/attempts/1/jobs': { jobs: [
        { id: 9001, name: 'Client tests (1/2)', conclusion: 'failure', steps: [{ name: 'Run client tests', conclusion: 'failure' }] },
      ] },
      '/actions/jobs/9001/logs': '2026-12-12T10:00:00.1234567Z  FAIL  src/a.test.jsx > page > shows @someone\nError: boom',
    });
    const writeSummary = vi.fn();
    const result = await reportMainHealth({ env: ENV, logger, writeSummary, fetchImpl });
    expect(result).toMatchObject({ action: 'created', syncFailed: false });
    expect(writes().map(({ url }) => new URL(url).pathname)).toEqual(['/repos/example/repo/issues']);
    for (const text of [writes()[0].body.body, writeSummary.mock.calls[0][0]]) {
      expect(text).toContain('`client/src/a.test.jsx`\n- `page > shows @someone`: `Error: boom`');
    }
  });

  it('reruns failed jobs once when a run fails outside the tests, and writes the failure summary', async () => {
    const { fetchImpl, writes } = stubFetch(redRoutes([]));
    const writeSummary = vi.fn();
    const result = await reportMainHealth({ env: ENV, logger, writeSummary, fetchImpl });
    expect(result).toMatchObject({ action: 'none', syncFailed: false });
    expect(writes()).toEqual([{
      method: 'POST',
      url: 'https://api.github.com/repos/example/repo/actions/runs/500/rerun-failed-jobs',
      body: undefined,
    }]);
    expect(writeSummary).toHaveBeenCalledWith(expect.stringContaining('Windows server unit tests (1/3)'));
  });

  it('opens the issue when the run before was red and a newer push cancelled its rerun', async () => {
    const neverRan = run({ id: 497, run_number: 9, conclusion: 'cancelled' });
    const redBefore = run({ id: 495, run_number: 8, run_attempt: 2, conclusion: 'cancelled' });
    const { fetchImpl, writes } = stubFetch(redRoutes([], run(), [neverRan, redBefore, { ...EARLIER_GREEN, run_number: 7 }]));
    const result = await reportMainHealth({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'created', syncFailed: false });
    expect(writes()).toHaveLength(1);
  });

  it('files nothing for a run that started before the fix merged', async () => {
    const queued = run({ id: 501, run_number: 11, status: 'queued', conclusion: null });
    const current = run({ run_attempt: 2, created_at: '2026-12-12T10:00:00Z' });
    const closed = { ...OPEN_ISSUE, state: 'closed', closed_at: '2026-12-12T10:05:00Z', body: 'Failed jobs: x' };
    const judge = async (issue, runs = [queued, EARLIER_GREEN]) => {
      const { fetchImpl, writes } = stubFetch({ '/issues?state=closed': [issue], ...redRoutes([], current, runs) });
      await reportMainHealth({ env: RETRY, logger, writeSummary: vi.fn(), fetchImpl });
      return writes().length;
    };
    expect(await judge(closed)).toBe(0);
    // Nothing newer will run, the last alert ended before this run, or a green run ended it: this failure is news.
    expect(await judge(closed, [EARLIER_GREEN])).toBe(1);
    expect(await judge({ ...closed, closed_at: '2026-12-12T09:55:00Z' })).toBe(1);
    expect(await judge({ ...closed, body: `Failed jobs: x\n\n${mainHealthRecoveryLine(BASE, 'https://example.com')}` })).toBe(1);
  });

  it('opens the issue if GitHub rejects the rerun', async () => {
    const { fetchImpl, writes } = stubFetch(redRoutes([]), { rerunStatus: 403 });
    const result = await reportMainHealth({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'created', syncFailed: false });
    expect(writes().map(({ url }) => new URL(url).pathname)).toEqual([
      '/repos/example/repo/actions/runs/500/rerun-failed-jobs', '/repos/example/repo/issues',
    ]);
  });

  it('does not act on a first-attempt red replay when the second attempt is also red', async () => {
    const { fetchImpl, writes } = stubFetch(redRoutes([], run({ run_attempt: 2 })));
    const result = await reportMainHealth({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'none', syncFailed: false });
    expect(writes()).toEqual([]);
  });

  it('creates one labelled issue for the second red attempt and writes the suspect summary', async () => {
    const { fetchImpl, writes } = stubFetch(redRoutes([], run({ run_attempt: 2 })));
    const writeSummary = vi.fn();
    const result = await reportMainHealth({ env: RETRY, logger, writeSummary, fetchImpl });
    expect(result).toMatchObject({ ran: true, action: 'created', syncFailed: false });
    expect(writes()).toHaveLength(1);
    const [create] = writes();
    expect(create).toMatchObject({ method: 'POST', body: { title: 'main is red', labels: ['bug', 'area:ci', 'model:medium', 'effort:medium'] } });
    expect(create.url).toMatch(/\/repos\/example\/repo\/issues$/);
    expect(create.body.body).toContain('Windows server unit tests (1/3) — failed step: Run server tests on Windows');
    expect(create.body.body).not.toContain('Require every selected job to pass');
    expect(create.body.body).toContain(`${BASE}...${HEAD}`);
    expect(writeSummary).toHaveBeenCalledWith(expect.stringContaining('#21 Break Windows'));
  });

  it('updates the existing issue when the first attempt of a newer run fails', async () => {
    const previousRed = run({ id: 499, run_number: 9, run_attempt: 2, head_sha: BASE });
    const { fetchImpl, writes } = stubFetch(redRoutes(
      [{ ...OPEN_ISSUE, body: 'Run: https://github.com/example/repo/actions/runs/499' }],
      run(),
      [previousRed],
    ));
    const result = await reportMainHealth({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'updated', syncFailed: false });
    expect(writes().map(({ method, url }) => `${method} ${url.split('/repos/example/repo')[1]}`))
      .toEqual(['PATCH /issues/77', 'POST /issues/77/comments']);
    expect(writes()[1].body.body).toContain(`Still red at \`${HEAD.slice(0, 9)}\``);
  });

  it('ignores a pull request that happens to carry the title', async () => {
    const { fetchImpl, writes } = stubFetch(redRoutes([{ ...OPEN_ISSUE, pull_request: {} }], run({ run_attempt: 2 })));
    const result = await reportMainHealth({ env: RETRY, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result.action).toBe('created');
    expect(writes()[0].method).toBe('POST');
  });

  it('closes the same run’s red alert after its retry goes green and records the recovery', async () => {
    const redBody = `Failed jobs: Windows server unit tests\n${PUSH_TIER_BODY}\n\nCommit range: unknown`;
    const { fetchImpl, writes } = stubFetch(greenRoutes([{ ...OPEN_ISSUE, body: redBody }], { jobs: [
      { name: 'Windows server unit tests (1/3)', conclusion: 'success', steps: [] },
    ] }));
    const result = await reportMainHealth({
      env: GREEN_RETRY, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'closed', syncFailed: false });
    expect(writes()).toEqual([{
      method: 'PATCH',
      url: 'https://api.github.com/repos/example/repo/issues/77',
      body: {
        state: 'closed',
        state_reason: 'completed',
        body: `${redBody}\n\nGreen again at \`${HEAD.slice(0, 9)}\`: https://github.com/example/repo/actions/runs/500`,
      },
    }]);
  });

  it('reports a sync failure when the green close update fails', async () => {
    const scheduleRun = run({ run_attempt: 2, event: 'schedule', conclusion: 'success' });
    const { fetchImpl, writes } = stubFetch(greenRoutes([{ ...OPEN_ISSUE, body: null }], FULL_GREEN_JOBS, RUN_JOBS, scheduleRun), { writeStatus: 503 });
    const result = await reportMainHealth({
      env: { ...GREEN_RETRY, CI_RUN_EVENT: 'schedule' }, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'closed', syncFailed: true });
    expect(writes().map(({ method }) => method)).toEqual(['PATCH']);
    expect(writes()[0].body.body).toBe(`Green again at \`${HEAD.slice(0, 9)}\`: https://github.com/example/repo/actions/runs/500`);
  });

  it('summarizes first-attempt failures when a rerun goes green without an open issue', async () => {
    const { fetchImpl, writes } = stubFetch(greenRoutes([]));
    const writeSummary = vi.fn();
    const result = await reportMainHealth({ env: GREEN_RETRY, logger, writeSummary, fetchImpl });
    const summary = 'Green on attempt 2. First-attempt failed jobs: Windows server unit tests (1/3).';
    expect(result).toMatchObject({ action: 'none', report: summary, syncFailed: false });
    expect(writeSummary.mock.calls).toEqual([[summary]]);
    expect(writes()).toEqual([]);
  });

  it('does nothing on a green run when no issue is open', async () => {
    const { fetchImpl, calls, writes } = stubFetch({ '/issues?': [], '/attempts/1/jobs': FULL_GREEN_JOBS });
    const result = await reportMainHealth({
      env: { ...ENV, CI_RUN_CONCLUSION: 'success' }, logger, writeSummary: vi.fn(), fetchImpl,
    });
    expect(result).toMatchObject({ action: 'none', syncFailed: false });
    expect(writes()).toEqual([]);
    expect(calls.map(({ url }) => new URL(url).pathname)).toEqual(['/repos/example/repo/actions/runs/500/attempts/1/jobs', '/repos/example/repo/issues']);
  });

  it('fails loudly rather than opening a duplicate when the issue listing is unreadable', async () => {
    const { fetchImpl, writes } = stubFetch(redRoutes(null));
    const result = await reportMainHealth({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result.syncFailed).toBe(true);
    expect(writes()).toEqual([]);
  });

  it('leaves the issue untouched when the authoritative run listing fails', async () => {
    const { fetchImpl, writes } = stubFetch({ '/actions/workflows/ci.yml/runs': null, '/issues?': [OPEN_ISSUE] });
    const log = { log: vi.fn(), error: vi.fn() };
    for (const CI_RUN_CONCLUSION of ['success', 'failure']) {
      const result = await reportMainHealth({
        env: { ...ENV, CI_RUN_CONCLUSION }, logger: log, writeSummary: vi.fn(), fetchImpl,
      });
      expect(result).toMatchObject({ action: 'none', syncFailed: true });
    }
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('recent main CI runs could not be read'));
    expect(writes()).toEqual([]);
  });

  it('leaves the issue untouched when the current red jobs cannot be classified', async () => {
    const { fetchImpl, writes } = stubFetch({ ...redRoutes([]), '/actions/runs/500/attempts/1/jobs': null });
    const result = await reportMainHealth({ env: ENV, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'none', syncFailed: true });
    expect(result.report).toContain('Failing jobs: **could not be read**');
    expect(writes()).toEqual([]);
  });

  it('keeps an unreadable compare distinct while filing the current red alert', async () => {
    const { fetchImpl, writes } = stubFetch({ ...redRoutes([], run({ run_attempt: 2 })), [`/compare/${BASE}...${HEAD}`]: null });
    const result = await reportMainHealth({ env: RETRY, logger, writeSummary: vi.fn(), fetchImpl });
    expect(result).toMatchObject({ action: 'created', syncFailed: false });
    expect(result.report).toContain('The commit range could not be read');
    expect(writes()[0].body.body).toContain(`${BASE}...${HEAD}`);
  });

  describe('flaky test recording (#23029)', () => {
    const RUN_URL = 'https://github.com/example/repo/actions/runs/500';
    const flakyJob = (id, name) => ({
      id, name, conclusion: 'success', steps: [{ name: 'Run server tests', conclusion: 'success' }, { name: FLAKY_STEP, conclusion: 'success' }],
    });
    const stamp = '2026-12-12T10:00:00.1234567Z ';
    const logOf = (...lines) => lines.map((line) => `${stamp}${line}`).join('\n');
    const flakyRoutes = ({ jobs, logs, issues = [], extra = {} }) => ({
      '/actions/runs/500/attempts/1/jobs': { jobs },
      '/issues?': issues,
      ...Object.fromEntries(Object.entries(logs).map(([id, text]) => [`/actions/jobs/${id}/logs`, text])),
      ...extra,
    });
    const record = (routes) => {
      const stub = stubFetch(routes);
      const summaries = [];
      return reportMainHealth({ env: { ...ENV, CI_RUN_CONCLUSION: 'success' }, logger, writeSummary: (text) => summaries.push(text), fetchImpl: stub.fetchImpl })
        .then((result) => ({ result, summaries, ...stub }));
    };
    const twoFileLog = logOf(
      ' FAIL  lib/alpha.test.js > alpha suite > does a thing',
      'AssertionError: expected 1 to be 2',
      '   at /home/runner/work/repo/repo/server/lib/alpha.test.js:10:5',
      ' FAIL  lib/beta.test.js > beta suite > other thing',
      'Error: timed out after 5000ms',
    );

    it('files one issue per failing test file with the dispatch labels', async () => {
      const { result, writes } = await record(flakyRoutes({
        jobs: [flakyJob(9001, 'Server tests (1/2)')], logs: { 9001: twoFileLog },
      }));
      expect(result).toMatchObject({ action: 'none', syncFailed: false });
      expect(writes().map(({ method, url, body }) => [method, url.split('/repos/example/repo')[1], body.title]))
        .toEqual([
          ['POST', '/issues', 'Flaky on main: server/lib/alpha.test.js'],
          ['POST', '/issues', 'Flaky on main: server/lib/beta.test.js'],
        ]);
      const [first] = writes();
      expect(first.body.labels).toEqual(['tests', 'area:testing', 'model:medium', 'effort:low']);
      expect(first.body.body).toContain(RUN_URL);
      expect(first.body.body).toContain('`alpha suite > does a thing`');
      expect(first.body.body).toContain('`AssertionError: expected 1 to be 2`');
      expect(first.body.body).toContain('idle host');
    });

    it('comments on an open issue instead of filing a duplicate, once per run', async () => {
      const open = { number: 91, title: 'Flaky on main: server/lib/beta.test.js', body: 'older' };
      const routes = flakyRoutes({
        jobs: [flakyJob(9001, 'Server tests (1/2)')], logs: { 9001: twoFileLog }, issues: [open],
        extra: { '/issues/91/comments': [] },
      });
      const { writes } = await record(routes);
      expect(writes().map(({ method, url }) => `${method} ${url.split('/repos/example/repo')[1]}`))
        .toEqual(['POST /issues', 'POST /issues/91/comments']);
      expect(writes()[1].body.body).toContain(RUN_URL);

      const again = await record({ ...routes, '/issues/91/comments': [{ body: `Flaked again\n\nRun: ${RUN_URL}` }] });
      expect(again.writes().map(({ url }) => url.split('/repos/example/repo')[1])).toEqual(['/issues']);
    });

    it('files nothing for an already-recorded run, even when the issue body names it', async () => {
      const open = [
        { number: 90, title: 'Flaky on main: server/lib/alpha.test.js', body: `Run: ${RUN_URL}` },
        { number: 91, title: 'Flaky on main: server/lib/beta.test.js', body: `Run: ${RUN_URL}` },
      ];
      const { writes } = await record(flakyRoutes({
        jobs: [flakyJob(9001, 'Server tests (1/2)')], logs: { 9001: twoFileLog }, issues: open,
      }));
      expect(writes()).toEqual([]);
    });

    it('reads no log of a job whose tests all passed at once', async () => {
      const skipped = { ...flakyJob(9002, 'Server tests (1/2)'), steps: [{ name: FLAKY_STEP, conclusion: 'skipped' }] };
      const { writes, calls } = await record(flakyRoutes({ jobs: [skipped, ...FULL_GREEN_JOBS.jobs], logs: { 9002: twoFileLog } }));
      expect(writes()).toEqual([]);
      expect(calls.some(({ url }) => url.includes('/logs'))).toBe(false);
    });

    it('files at most five issues and lists the rest in the summary', async () => {
      const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
      const log = logOf(...names.flatMap((name) => [` FAIL  lib/${name}.test.js > suite > t`, 'Error: boom']));
      const { result, writes, summaries } = await record(flakyRoutes({
        jobs: [flakyJob(9001, 'Server tests (1/2)')], logs: { 9001: log },
      }));
      expect(result.syncFailed).toBe(false);
      expect(writes().filter(({ url }) => url.endsWith('/issues'))).toHaveLength(5);
      const summary = summaries.at(-1);
      expect(summary).toContain('server/lib/f.test.js');
      expect(summary).toContain('server/lib/g.test.js');
      expect(summary).not.toContain('server/lib/a.test.js');
    });

    it('keeps untrusted log text inert and bounded', async () => {
      const hostile = 'x'.repeat(500);
      const log = logOf(
        ' FAIL  lib/alpha.test.js > s > `evil` @someone fixes #1 [x](https://example.com)',
        `Error: Closes #5 ${hostile}`,
        'second line must not appear',
        ' FAIL  ../../etc/passwd.test.js > s > t',
        'Error: path escape',
        ' FAIL  lib/bad;rm -rf.test.js > s > t',
      );
      const { writes } = await record(flakyRoutes({ jobs: [flakyJob(9001, 'Server tests (1/2)')], logs: { 9001: log } }));
      expect(writes()).toHaveLength(1);
      const { body } = writes()[0];
      expect(body.title).toBe('Flaky on main: server/lib/alpha.test.js');
      expect(body.body).toContain("`s > 'evil' @someone fixes #1 [x](https://example.com)`");
      expect(body.body).not.toContain('second line');
      expect(body.body).not.toContain('x'.repeat(301));
      expect(body.body).not.toContain('/home/runner');
      expect(body.body).not.toMatch(/passwd/);
    });

    it('reads the shapes hosted CI prints: coloured project word, file-level line, structured twin', async () => {
      const log = logOf(
        ' FAIL   parallel  services/gamma.test.js > gamma suite > does a thing',
        'AssertionError: expected 1 to be 2',
        ' FAIL   parallel  ../scripts/delta.test.js [ ../scripts/delta.test.js ]',
        'Error: failed to load',
        'FAIL /home/runner/work/repo/repo/server/services/gamma.test.js > gamma suite does a thing',
        'AssertionError: expected 1 to be 2',
        'FAIL /home/runner/work/repo/repo/scripts/delta.test.js',
      );
      const { writes } = await record(flakyRoutes({ jobs: [flakyJob(9001, 'DB tests')], logs: { 9001: log } }));
      expect(writes().map(({ body }) => body.title)).toEqual([
        'Flaky on main: scripts/delta.test.js',
        'Flaky on main: server/services/gamma.test.js',
      ]);
      const gamma = writes()[1].body.body;
      expect(gamma.match(/does a thing/g)).toHaveLength(1);
      expect(gamma).toContain('`gamma suite > does a thing`');
    });

    it('files a failed setup hook once when the structured block prints it relative to the repository', async () => {
      const log = logOf(
        ' FAIL   parallel  ../scripts/epsilon.test.js > epsilon setup',
        'Error: hook timed out',
        'FAIL scripts/epsilon.test.js > epsilon setup',
        'Error: hook timed out',
      );
      const { writes } = await record(flakyRoutes({ jobs: [flakyJob(9001, 'Server tests (3/4)')], logs: { 9001: log } }));
      expect(writes().map(({ body }) => body.title)).toEqual(['Flaky on main: scripts/epsilon.test.js']);
      expect(writes()[0].body.body.match(/epsilon setup/g)).toHaveLength(1);
    });

    it('tells a workspace folder from a root folder of the same name by the printed form', async () => {
      const log = logOf(
        ' FAIL   parallel  scripts/zeta.test.js > zeta suite > t',
        'Error: boom',
        'FAIL lib/eta.test.js > eta suite',
        'Error: boom',
      );
      const { writes } = await record(flakyRoutes({ jobs: [flakyJob(9001, 'Server tests (1/2)')], logs: { 9001: log } }));
      expect(writes().map(({ body }) => body.title)).toEqual([
        'Flaky on main: lib/eta.test.js',
        'Flaky on main: server/scripts/zeta.test.js',
      ]);
    });

    it('never files a workspace-relative path from a job with an unknown workspace', async () => {
      const log = logOf(' FAIL   parallel  services/gamma.test.js > s > t', 'Error: boom');
      const { writes, summaries, result } = await record(flakyRoutes({ jobs: [flakyJob(9001, 'Mystery job')], logs: { 9001: log } }));
      expect(writes()).toEqual([]);
      expect(result.syncFailed).toBe(false);
      expect(summaries.join('\n')).toContain('`Mystery job`');
      expect(summaries.join('\n')).toContain('workspace is unknown');
    });

    it('maps every CI job name in ci.yml to a workspace row, so a renamed or new job fails here', () => {
      const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
      const names = [...workflow.matchAll(/^ {4}name: (.+)$/gm)].map(([, name]) => name.replace(/\$\{\{[^}]*\}\}/g, '1').trim());
      expect(names.length).toBeGreaterThan(10);
      for (const name of names) expect(JOB_WORKSPACES.some(([pattern]) => pattern.test(name)), name).toBe(true);
      expect(workspaceForJob('DB tests')).toBe('server');
      expect(workspaceForJob('Client tests (1/2)')).toBe('client');
      expect(workspaceForJob('Windows native contracts')).toBeNull();
    });

    it('marks every test job in ci.yml whose tests passed only in the second run', () => {
      const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
      const jobs = [...workflow.matchAll(/^ {8}id: ([\w-]+)\n(?:(?! {6}- ).*\n)*? {8}run: node scripts\/(?:run|watch)-ci-tests\.js \w+\n/gm)].map(([, id]) => id);
      expect(jobs.length).toBeGreaterThan(3);
      const marks = [...workflow.matchAll(/^ {6}- name: (.+)\n {8}if: steps\.([\w-]+)\.outputs\.flaky == 'true'$/gm)];
      expect(marks.map(([, name, id]) => [name, id])).toEqual(jobs.map((id) => [FLAKY_STEP, id]));
    });

    it('reports a sync failure when the job log cannot be read', async () => {
      const { result, writes } = await record(flakyRoutes({
        jobs: [flakyJob(9001, 'Server tests (1/2)')], logs: {}, extra: { '/actions/jobs/9001/logs': null },
      }));
      expect(result.syncFailed).toBe(true);
      expect(writes()).toEqual([]);
    });
  });
});
