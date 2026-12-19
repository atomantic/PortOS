import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCiAudit } from './ci.js';
import {
  buildCiAuditReport, GH_UNAVAILABLE_NEXT_STEP, jobFamily,
  parseCiAuditArgs, percentile, renderCiAuditMarkdown,
} from './ciCore.js';

describe('audit:ci core', () => {
  it('parses CLI flags and rejects invalid --runs values', () => {
    expect(parseCiAuditArgs([])).toEqual({ runs: 30, json: false, help: false });
    expect(parseCiAuditArgs(['--runs', '50', '--json'])).toEqual({ runs: 50, json: true, help: false });
    expect(parseCiAuditArgs(['--help'])).toEqual({ runs: 30, json: false, help: true });
    expect(() => parseCiAuditArgs(['--runs', '0'])).toThrow();
    expect(() => parseCiAuditArgs(['--runs', '999'])).toThrow();
    expect(() => parseCiAuditArgs(['--runs', 'abc'])).toThrow();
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
    const timingFiles = [
      { file: 'server/lib/slowest.test.js', ms: 32500 },
      { file: 'scripts/ci-test-plan.test.js', ms: 21000 },
    ];

    const report = buildCiAuditReport({ runs, jobsByRunId, timingFiles, timingSourceRunId: 1 });
    expect(report.runsAnalyzed).toBe(2);
    expect(report.cancelledSkipped).toBe(1);
    expect(report.serverShards.fullRuns).toBe(1);
    expect(report.serverShards.ratioP50).toBe(2);
    expect(report.serverShards.medianRatio).toBe(2);
    expect(report.jobFamilyShare.map((f) => f.family)).toEqual(['Server tests', 'Client tests']);
    expect(report.queueWait.jobs).toBe(5);
    expect(report.slowestFiles[0]).toEqual({ file: 'server/lib/slowest.test.js', ms: 32500 });

    const md = renderCiAuditMarkdown(report);
    expect(md).toContain('## Wall time by event');
    expect(md).toContain('## Job-seconds share by job family');
    expect(md).toContain('## Queue wait');
    expect(md).toContain('## Server test shards ("Run server tests" step, 1 full runs)');
    expect(md).toContain('Max/min shard ratio: p50 2.00x, p90 2.00x, median-to-median 2.00x.');
    expect(md).toContain('| server/lib/slowest.test.js | 32.50s |');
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
