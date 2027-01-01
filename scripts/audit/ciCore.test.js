import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCiAudit } from './ci.js';
import {
  buildCiAuditReport, GH_UNAVAILABLE_NEXT_STEP, jobFamily, limitRunsSince,
  parseCiAuditArgs, percentile, renderCiAuditMarkdown,
} from './ciCore.js';

describe('audit:ci core', () => {
  it('parses CLI flags and rejects invalid --runs values', () => {
    expect(parseCiAuditArgs([])).toEqual({ runs: 30, since: null, json: false, help: false });
    expect(parseCiAuditArgs(['--runs', '50', '--json'])).toEqual({ runs: 50, since: null, json: true, help: false });
    expect(parseCiAuditArgs(['--help'])).toEqual({ runs: 30, since: null, json: false, help: true });
    expect(() => parseCiAuditArgs(['--runs', '0'])).toThrow();
    expect(() => parseCiAuditArgs(['--runs', '999'])).toThrow();
    expect(() => parseCiAuditArgs(['--runs', 'abc'])).toThrow();
  });

  it('parses --since as an ISO date or a SHA and rejects anything else', () => {
    expect(parseCiAuditArgs(['--since', '2026-12-20']).since).toEqual({ ms: Date.parse('2026-12-20') });
    expect(parseCiAuditArgs(['--since', 'ABCDEF1']).since).toEqual({ sha: 'abcdef1' });
    expect(() => parseCiAuditArgs(['--since', 'yesterday'])).toThrow('--since');
    expect(() => parseCiAuditArgs(['--since', 'abc12'])).toThrow('--since');
  });

  it('limits newest-first runs to a date or through a SHA and names the window in the report', () => {
    const runs = [
      { id: 3, head_sha: 'cccccccc1111', created_at: '2026-12-20T12:00:00Z', event: 'push', conclusion: 'success' },
      { id: 2, head_sha: 'bbbbbbbb2222', created_at: '2026-12-20T06:00:00Z', event: 'push', conclusion: 'success' },
      { id: 1, head_sha: 'aaaaaaaa3333', created_at: '2026-12-19T06:00:00Z', event: 'push', conclusion: 'success' },
    ];
    expect(limitRunsSince(runs, { ms: Date.parse('2026-12-20') }).runs.map((run) => run.id)).toEqual([3, 2]);
    expect(limitRunsSince(runs, { sha: 'bbbbbbb' })).toEqual({ runs: runs.slice(0, 2), matched: true });
    expect(limitRunsSince(runs, { sha: 'ddddddd' })).toEqual({ runs, matched: false });
    expect(limitRunsSince(runs, null).runs).toBe(runs);

    const report = buildCiAuditReport({ runs: runs.slice(0, 2) });
    expect(report.window).toEqual({
      oldest: { at: '2026-12-20T06:00:00.000Z', sha: 'bbbbbbb' },
      newest: { at: '2026-12-20T12:00:00.000Z', sha: 'ccccccc' },
      hours: 6,
      sinceMatched: true,
    });
    expect(renderCiAuditMarkdown(report)).toContain('Window: oldest 2026-12-20 06:00 UTC bbbbbbb, newest 2026-12-20 12:00 UTC ccccccc.');
    expect(renderCiAuditMarkdown(buildCiAuditReport({ runs, sinceMatched: false }))).toContain('raise --runs');
  });

  it('warns about a window under 24 hours only', () => {
    const at = (created_at) => ({ created_at, conclusion: 'success' });
    const md = (runs) => renderCiAuditMarkdown(buildCiAuditReport({ runs }));
    expect(md([at('2026-12-20T00:00:00Z'), at('2026-12-20T00:46:00Z')])).toContain('Length: 0.8 hours. Warning: under 24 hours');
    expect(md([at('2026-12-20T00:00:00Z'), at('2026-12-21T00:00:00Z')])).not.toContain('Warning:');
  });

  it('reports never-started and superseded cancelled runs apart, with the hold on the next branch run', async () => {
    const run = (id, minute, conclusion, head_branch = 'topic') => ({
      id, conclusion, head_branch, event: 'pull_request', created_at: `2026-12-20T00:${minute}:00Z`,
    });
    const runs = [
      // Finished before the next run on its branch existed, so it held nothing.
      run(7, '15', 'success', 'done'),
      run(6, '10', 'cancelled', 'done'),
      run(5, '30', 'cancelled'),
      // A re-run cancelled long after run 4: only its latest attempt can hold anything.
      { ...run(8, '02', 'cancelled'), run_attempt: 2, run_started_at: '2026-12-20T00:40:00Z' },
      run(4, '05', 'success'),
      run(3, '03', 'success', 'other'),
      // Re-run much later; its first attempt is still what run 1 held.
      { ...run(2, '01', 'cancelled'), run_attempt: 2, run_started_at: '2026-12-20T00:50:00Z' },
      run(1, '00', 'cancelled'),
    ];
    const job = (runner_id, start, end) => ({
      conclusion: 'cancelled', runner_id, started_at: `2026-12-20T00:${start}:00Z`, completed_at: `2026-12-20T00:${end}:00Z`,
    });
    const jobs = { 1: [job(7, '00', '09'), job(0, '00', '20')], 2: [job(0, '01', '02')], 6: [job(7, '10', '12')], 8: [job(7, '40', '41')] };
    const report = await runCiAudit({
      runs: 8,
      gh: async ([command, path]) => {
        if (command === 'auth') return '';
        if (path.includes('/workflows/')) return JSON.stringify({ workflow_runs: runs });
        const id = /runs\/(\d+)\/jobs/.exec(path)?.[1];
        if (id === '5') throw new Error('HTTP 500');
        return JSON.stringify({ jobs: jobs[id] ?? [] });
      },
    });
    // Run 1 is followed on its branch by run 2 (created 00:01) and ran until 00:09.
    expect(report.cancelled).toEqual({
      neverStarted: 1,
      startedThenSuperseded: 3,
      unknown: 1,
      jobSeconds: 720,
      hold: { runs: 1, totals: 480, p50s: 480, maxs: 480 },
    });
    expect(renderCiAuditMarkdown(report)).toContain('Never started: 1. Started then superseded: 3 (720 job-seconds). Jobs not fetched: 1.');
  });

  it('normalizes job families and computes linear-interpolated percentiles', () => {
    expect(jobFamily('Server tests (3/4)')).toBe('Server tests');
    expect(jobFamily('Client tests (6/6)')).toBe('Client tests');
    expect(jobFamily('CI Gate')).toBe('CI Gate');
    expect(percentile([], 50)).toBeNull();
    expect(percentile([10], 90)).toBe(10);
    expect(percentile([10, 20, 30, 40], 50)).toBe(25);
    expect(percentile([10, 20, 30, 40], 90)).toBe(37);
  });

  it('aggregates wall time, job-seconds share, queue wait, shard ratios, and slowest files', () => {
    const runs = [
      { id: 1, event: 'push', conclusion: 'success', run_started_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:05:00Z' },
      { id: 2, event: 'pull_request', conclusion: 'success', run_started_at: '2026-12-19T01:00:00Z', updated_at: '2026-12-19T01:03:00Z' },
      { id: 3, event: 'push', conclusion: 'cancelled', run_started_at: '2026-12-19T02:00:00Z', updated_at: '2026-12-19T02:00:10Z' },
    ];
    const mkShard = (index, stepSec) => ({
      name: `Server tests (${index}/4)`,
      conclusion: 'success',
      created_at: '2026-12-19T00:00:00Z',
      started_at: '2026-12-19T00:00:10Z',
      completed_at: new Date(Date.parse('2026-12-19T00:00:10Z') + (stepSec + 20) * 1000).toISOString(),
      steps: [{
        name: 'Run server tests',
        started_at: '2026-12-19T00:00:20Z',
        completed_at: new Date(Date.parse('2026-12-19T00:00:20Z') + stepSec * 1000).toISOString(),
      }],
    });
    const jobsByRunId = new Map([
      [1, [
        mkShard(1, 100),
        mkShard(2, 120),
        mkShard(3, 200),
        mkShard(4, 100),
        { name: 'Skipped job', conclusion: 'skipped', created_at: '2026-12-19T00:00:00Z', started_at: '2026-12-19T00:00:00Z', completed_at: '2026-12-19T00:00:00Z' },
      ]],
      [2, [
        { name: 'Client tests (1/1)', conclusion: 'success', created_at: '2026-12-19T01:00:00Z', started_at: '2026-12-19T01:00:30Z', completed_at: '2026-12-19T01:02:30Z', steps: [] },
      ]],
    ]);
    const report = buildCiAuditReport({ runs, jobsByRunId });
    expect(report.runsAnalyzed).toBe(2);
    expect(report.cancelledSkipped).toBe(1);
    expect(report.serverShards.fullRuns).toBe(1);
    expect(report.serverShards.ratioP50).toBe(2);
    expect(report.serverShards.medianRatio).toBe(2);
    expect(report.jobFamilyShare.map((f) => f.family)).toEqual(['Server tests', 'Client tests']);
    expect(report.queueWait.jobs).toBe(5);

    const md = renderCiAuditMarkdown(report);
    expect(md).toContain('## Wall time by event');
    expect(md).toContain('## Job-seconds share by job family');
    expect(md).toContain('## Queue wait');
    expect(md).toContain('## Server test shards ("Run server tests" step, 1 full runs)');
    expect(md).toContain('## Client test shards, pushes and pull requests ("Run client tests" step, 0 full runs)');
    expect(md).toContain('No full runs with 3 shards in this window.');
    expect(md).toContain('Max/min shard ratio: p50 2.00x, p90 2.00x, median-to-median 2.00x.');
  });

  it('prints the rebalance command for stale committed owners only', () => {
    const allFiles = Array.from({ length: 12 }, (_, i) => `client/src/heavy${i}.test.jsx`);
    const timingRuns = [allFiles.map((file) => ({ file, ms: 20000 }))];
    const inventory = { repoRoot: '/repo', allFiles, fileExists: (file) => allFiles.includes(file) };
    const render = (committedOwners) => renderCiAuditMarkdown(buildCiAuditReport({
      timings: { client: { status: 'ok', timingRuns, inventory, committedOwners }, server: { status: 'unavailable' } },
    }));
    const command = 'Run `node scripts/rebalance-server-shards.js --scope client`.';

    const stale = render(Object.fromEntries(allFiles.map((file, i) => [file, i < 7 ? 1 : (i % 5) + 2])));
    expect(stale).toContain(`client: committed owners 2.33x, 1.00x after regeneration. ${command}`);
    expect(stale).toContain('server: timing artifacts could not be fetched.');

    const balanced = render(Object.fromEntries(allFiles.map((file, i) => [file, (i % 6) + 1])));
    expect(balanced).toContain('client: committed owners 1.00x, 1.00x after regeneration.');
    expect(balanced).not.toContain(command);
  });

  it('fills both slowest tables from green main runs when the audited window holds only PR runs', async () => {
    const prRuns = Array.from({ length: 30 }, (_, i) => ({
      id: 1000 + i, event: 'pull_request', conclusion: 'success', head_branch: 'topic', created_at: '2026-12-19T00:00:00Z',
    }));
    const report = await runCiAudit({
      runs: 30,
      gh: async (args) => {
        const [command, path] = args;
        if (command === 'auth') return '';
        if (command === 'run') {
          // Real suites plus a deleted one, which the tables leave out.
          const file = args.includes('server-test-timings-*') ? 'scripts/audit/ciCore.test.js' : 'client/src/App.routes.test.jsx';
          writeFileSync(join(args[args.indexOf('--dir') + 1], 'timings.json'), JSON.stringify([
            { file, ms: 9000 }, { file: 'server/deleted.test.js', ms: 99000 },
          ]));
          return '';
        }
        if (path.includes('branch=main') && path.includes('event=schedule')) {
          return JSON.stringify({ workflow_runs: [{ id: 2, event: 'schedule', conclusion: 'success' }] });
        }
        if (path.includes('branch=main') && path.includes('event=workflow_dispatch')) {
          return JSON.stringify({ workflow_runs: [] });
        }
        if (path.includes('branch=main')) return JSON.stringify({ workflow_runs: [{ id: 1, event: 'push', conclusion: 'success' }] });
        if (path.includes('/workflows/')) return JSON.stringify({ workflow_runs: prRuns });
        if (path.includes('/runs/1/artifacts')) {
          return JSON.stringify({ artifacts: [{ name: 'server-test-timings-1of4' }] });
        }
        if (path.includes('/runs/2/artifacts')) {
          return JSON.stringify({ artifacts: [{ name: 'client-test-timings-1of6' }] });
        }
        return JSON.stringify({ jobs: [] });
      },
    });
    const md = renderCiAuditMarkdown(report);
    expect(md).toContain('## Slowest ten server test files (1 green main runs)');
    expect(md).toContain('| scripts/audit/ciCore.test.js | 9.00s |');
    expect(md).toContain('## Slowest ten client test files (1 green main runs)');
    expect(md).toContain('| client/src/App.routes.test.jsx | 9.00s |');
    expect(md).not.toContain('deleted.test.js');
  });

  it('reports client shard p50/p90/max and max/min ratio from the "Run client tests" step', () => {
    const mkShard = (index, stepSec) => ({
      name: `Client tests (${index}/6)`,
      conclusion: 'success',
      created_at: '2026-12-19T00:00:00Z',
      started_at: '2026-12-19T00:00:10Z',
      completed_at: '2026-12-19T00:03:00Z',
      steps: [{
        name: 'Run client tests',
        started_at: '2026-12-19T00:00:20Z',
        completed_at: new Date(Date.parse('2026-12-19T00:00:20Z') + stepSec * 1000).toISOString(),
      }],
    });
    const runs = [{ id: 1, event: 'push', conclusion: 'success', run_started_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:05:00Z' }];
    const steps = [40, 50, 60, 80, 100, 120];
    const full = new Map([[1, steps.map((sec, i) => mkShard(i + 1, sec))]]);
    const report = buildCiAuditReport({ runs, jobsByRunId: full });
    expect(report.clientShards.shardCount).toBe(6);
    expect(report.clientShards.fullRuns).toBe(1);
    expect(report.clientShards.ratioP50).toBe(3);
    expect(report.clientShards.shards[5]).toMatchObject({ shard: 6, runs: 1, p50s: 120, maxs: 120 });
    expect(report.serverShards.fullRuns).toBe(0);
    const md = renderCiAuditMarkdown(report);
    expect(md).toContain('## Client test shards, complete matrix ("Run client tests" step, 1 full runs)');
    expect(md).toContain('| 6/6 | 1 | 120.0s | 120.0s | 120.0s |');
    expect(md).toContain('## Client test shards, pushes and pull requests ("Run client tests" step, 0 full runs)');

    // A partial matrix (one shard missing its step) is not a full run and yields no ratio.
    const partial = new Map([[1, steps.slice(0, 5).map((sec, i) => mkShard(i + 1, sec))]]);
    expect(buildCiAuditReport({ runs, jobsByRunId: partial }).clientShards.fullRuns).toBe(0);
  });

  it('reports 3-shard and 6-shard client runs of one window in separate tables', () => {
    const mkClient = (width, index, stepSec) => ({
      name: `Client tests (${index}/${width})`,
      conclusion: 'success',
      created_at: '2026-12-19T00:00:00Z',
      started_at: '2026-12-19T00:00:10Z',
      completed_at: '2026-12-19T00:03:00Z',
      steps: [{
        name: 'Run client tests',
        started_at: '2026-12-19T00:00:20Z',
        completed_at: new Date(Date.parse('2026-12-19T00:00:20Z') + stepSec * 1000).toISOString(),
      }],
    });
    const run = (id) => ({ id, event: 'push', conclusion: 'success', run_started_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:05:00Z' });
    const runs = [run(1), run(2), run(3)];
    const jobsByRunId = new Map([
      [1, [40, 90, 60].map((sec, i) => mkClient(3, i + 1, sec))],
      [2, [40, 50, 60, 80, 100, 120].map((sec, i) => mkClient(6, i + 1, sec))],
      [3, [30, 60, 90].map((sec, i) => mkClient(3, i + 1, sec))],
    ]);
    const report = buildCiAuditReport({ runs, jobsByRunId });
    expect(report.clientPrShards).toMatchObject({ shardCount: 3, fullRuns: 2 });
    expect(report.clientPrShards.shards.map((entry) => entry.runs)).toEqual([2, 2, 2]);
    expect(report.clientShards).toMatchObject({ shardCount: 6, fullRuns: 1 });
    expect(report.clientShards.shards.map((entry) => entry.runs)).toEqual([1, 1, 1, 1, 1, 1]);
    // A run of only 3-shard jobs leaves the 6-shard table empty, and the reverse.
    const only3 = buildCiAuditReport({ runs: [run(1)], jobsByRunId: new Map([[1, jobsByRunId.get(1)]]) });
    expect(only3.clientShards.fullRuns).toBe(0);
    expect(only3.clientPrShards.fullRuns).toBe(1);
    const md = renderCiAuditMarkdown(report);
    const prTable = md.split('## Client test shards, pushes and pull requests ("Run client tests" step, 2 full runs)')[1].split('\n## ')[0];
    expect(prTable.match(/^\| \d\/\d .*/gm)).toEqual([
      '| 1/3 | 2 | 35.0s | 39.0s | 40.0s |',
      '| 2/3 | 2 | 75.0s | 87.0s | 90.0s |',
      '| 3/3 | 2 | 75.0s | 87.0s | 90.0s |',
    ]);
    expect(prTable).toContain('Max/min shard ratio: p50 2.63x');
    expect(md).toContain('## Client test shards, complete matrix ("Run client tests" step, 1 full runs)');
    expect(md).not.toContain('No full runs with 6 shards');
  });

  it('returns unverified with next-step guidance and exits 2 when gh is unavailable', async () => {
    const missing = await runCiAudit({
      runs: 5,
      gh: async () => {
        const err = new Error('spawn gh ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    });
    expect(missing).toEqual({ unverified: 'gh-unavailable', nextStep: GH_UNAVAILABLE_NEXT_STEP });

    const cli = spawnSync(process.execPath, [join(import.meta.dirname, 'ci.js'), '--runs', '5'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: '' },
    });
    expect(cli.status).toBe(2);
    expect(cli.stderr).toContain(GH_UNAVAILABLE_NEXT_STEP);
  });
});
