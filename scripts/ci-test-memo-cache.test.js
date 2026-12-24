// test-memo: git-fixture — Git only runs in this suite's temporary repository.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FULL_SUITE_SHARDS } from './lib/ciPlanOutput.js';
import { readCiJobs } from './lib/ciWorkflowJobs.js';
import { readMemoEntry, readMemoRecord, writeMemoEntry, writeMemoRecord } from './lib/testMemoStore.js';
import { mergeTestMemoDirs } from './merge-test-memo.js';

// The key lineage lives once, in the test-memo action; expanding it with each
// job's `suite`/`partition` inputs gives the keys that job actually uses.
const jobs = readCiJobs();
const step = (job, name) => job.split(`- name: ${name}\n`)[1].split('\n      - name:')[0];
const expand = (template, context) => template.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, key) => {
  if (!(key in context)) throw new Error(`Unknown cache input: ${key}`);
  return context[key];
});

const restoreKey = restore => restore.match(/^ +key: (.+)$/m)[1];
const restorePrefixes = restore => restore.match(/restore-keys: \|\n((?: +test-memo-[^\n]+\n?)+)/)[1]
  .trim().split('\n').map(line => line.trim());
const restoreFrom = (restore, available, context) => {
  const key = expand(restoreKey(restore), context);
  if (available.includes(key)) return key;
  return restorePrefixes(restore)
    .map(prefix => available.find(candidate => candidate.startsWith(expand(prefix, context))))
    .find(Boolean);
};
const memoPath = stepText => stepText.match(/^ +path: (.+)$/m)[1];
const mergedPrefixRaw = "${{ inputs.prefer-merged == 'true' && format('test-memo-{0}-{1}-{2}-merged-', runner.os, runner.arch, inputs.suite) || '' }}";

const initialRestore = (job, family, { preferMerged = false } = {}) => {
  const restore = step(job, 'Restore from the trusted memo cache');
  const rawMatch = restore.match(/restore-keys: \|\n +(\$\{\{ [^\n]+ \}\})\n/);
  expect(rawMatch, `${family} restore-keys should contain conditional merged prefix`).toBeTruthy();
  const replacement = preferMerged
    ? `test-memo-\${{ runner.os }}-\${{ runner.arch }}-${family}-merged-`
    : '';
  return restore.replace(rawMatch[1], replacement).replace(/\n +\n/g, '\n');
};
const ciYml = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const actionYml = readFileSync(new URL('../.github/actions/test-memo/action.yml', import.meta.url), 'utf8');

describe('trusted CI test-memo cache reuse', () => {
  it('keeps .github/actions/test-memo/action.yml collapsed to a single restore step with no shard cap', () => {
    expect(actionYml.match(/uses: actions\/cache\/restore@/g)).toHaveLength(1);
    expect(actionYml).toContain(mergedPrefixRaw);
    expect(actionYml).not.toContain('merge-shards');
    expect(actionYml).not.toContain('merge-partitions');
    expect(actionYml).not.toContain('partition-only');
    expect(actionYml).not.toContain('Park full-run shard');
    expect(actionYml.split('\n').length).toBeLessThanOrEqual(60);
  });

  // A scoped 1of1 job used to request a lineage no trusted full run ever saved.
  it.each([
    ['server', FULL_SUITE_SHARDS.server, 'Linux'],
    ['client', FULL_SUITE_SHARDS.client, 'Linux'],
    ['windows-server', 1, 'Windows'],
  ])('%s can restore a full-run shard without crossing runtime or job families', (jobId, count, os) => {
    const restore = initialRestore(jobs[jobId], jobId, { preferMerged: false });
    const save = step(jobs[jobId], 'Save the test memo');
    // The save reuses the restore's primary key rather than restating it.
    expect(save).toContain('key: ${{ steps.test-memo.outputs.key }}');
    expect(save).toContain('uses: ./.github/actions/save-test-memo');
    const key = restoreKey(restore);
    if (jobId === 'windows-server') expect(key).toContain('-windows-server-1of1-');
    const context = {
      'runner.os': os, 'runner.arch': 'X64', 'matrix.shard': 1,
      'strategy.job-total': 1, 'github.run_id': 123,
    };
    const seeded = Array.from({ length: count }, (_, index) => expand(key, {
      ...context, 'matrix.shard': index + 1, 'strategy.job-total': count,
    }));

    expect(restoreFrom(restore, seeded, context)).toBeTruthy();
    // Prefer the matching partition when one exists, even if another shard is newer.
    const exact = expand(key, context);
    expect(restoreFrom(restore, [...seeded, exact], context)).toBe(exact);
    expect(restoreFrom(restore, seeded, { ...context, 'runner.arch': 'ARM64' })).toBeUndefined();
    expect(restoreFrom(restore, seeded, { ...context, 'runner.os': 'OtherOS' })).toBeUndefined();
    const foreign = seeded.map(value => value.replace(`-${jobId}-`, '-other-job-'));
    expect(restoreFrom(restore, foreign, context)).toBeUndefined();
    const publish = step(jobs[jobId], 'Publish the memo cache');
    expect(publish).toContain("github.event_name != 'pull_request'");
    expect(publish).toContain('uses: actions/cache/save@');
    const stepId = jobId === 'windows-server' ? 'windows-tests' : `${jobId}-tests`;
    // Server and client keep the passed files of a red test step; the others save only after a green one.
    const afterRed = jobId === 'server' || jobId === 'client';
    expect(save).toContain(afterRed
      ? `if: \${{ !cancelled() && steps.${stepId}.outputs.memo-written == 'true' }}`
      : `steps.${stepId}.outcome == 'success' && steps.${stepId}.outputs.memo-written == 'true'`);
  });

  it.each([
    ['server', FULL_SUITE_SHARDS.server, "fromJSON(needs.impact.outputs.plan).server_mode != 'full'"],
    ['client', FULL_SUITE_SHARDS.client, "fromJSON(needs.impact.outputs.plan).client_mode != 'full'"],
    ['browser', FULL_SUITE_SHARDS.browser, "env.PORTOS_BROWSER_TEST_PROFILE == 'smoke'"],
  ])('restores %s in a single step, preferring the merged memo for scoped/smoke runs and own partition for full runs', (family, count, preferExpr) => {
    const rawJob = jobs[family];
    const invocation = step(rawJob, 'Restore the test memo');
    const save = step(rawJob, 'Save the test memo');
    expect(invocation).toContain(`suite: ${family}\n`);
    expect(invocation).toContain(`prefer-merged: \${{ ${preferExpr} }}\n`);
    expect(rawJob.match(/uses: actions\/cache\/restore@[^\n]+\n[^\n]*\n\s+path: \$\{\{ runner\.temp \}\}\/portos-test-memo/g)).toHaveLength(1);
    const expandedRestore = step(rawJob, 'Restore from the trusted memo cache');
    expect(expandedRestore).toContain(mergedPrefixRaw);

    const context = { 'runner.os': 'Linux', 'runner.arch': 'X64', 'github.run_id': 456 };
    const countKey = family === 'browser' ? 'needs.impact.outputs.browser_shard_count' : 'strategy.job-total';
    const scopedRestore = initialRestore(rawJob, family, { preferMerged: true });
    const fullRestore = initialRestore(rawJob, family, { preferMerged: false });
    expect(save).toContain('uses: ./.github/actions/save-test-memo');
    expect(memoPath(scopedRestore)).toBe(memoPath(step(rawJob, 'Publish the memo cache')));

    const mergedKey = `test-memo-Linux-X64-${family}-merged-123`;
    const shardKeys = Array.from({ length: count }, (_, index) => expand(restoreKey(fullRestore), {
      ...context, 'github.run_id': 123, 'matrix.shard': index + 1, [countKey]: count,
    }));
    const scopedContext = { ...context, 'matrix.shard': 1, [countKey]: 1 };
    const scopedPartitionKey = expand(restoreKey(scopedRestore), { ...scopedContext, 'github.run_id': 123 });

    // Scoped PR / browser smoke prefers the merged cache over any partition or shard.
    expect(restoreFrom(scopedRestore, [...shardKeys, scopedPartitionKey, mergedKey], scopedContext)).toBe(mergedKey);
    // Falls back to per-partition key when no merged cache exists yet, then any family shard.
    expect(restoreFrom(scopedRestore, [...shardKeys, scopedPartitionKey], scopedContext)).toBe(scopedPartitionKey);
    expect(restoreFrom(scopedRestore, shardKeys, scopedContext)).toBe(shardKeys[0]);
    // Never crosses OS, arch, or suite family.
    expect(restoreFrom(scopedRestore, [mergedKey], { ...scopedContext, 'runner.arch': 'ARM64' })).toBeUndefined();
    expect(restoreFrom(scopedRestore, [mergedKey], { ...scopedContext, 'runner.os': 'Windows' })).toBeUndefined();
    expect(restoreFrom(scopedRestore, [mergedKey.replace(`-${family}-`, '-other-')], scopedContext)).toBeUndefined();

    // Full-run shards prefer their own partition lineage so they do not bloat with sibling shards.
    for (const [index, shardKey] of shardKeys.entries()) {
      const fullContext = { ...context, 'matrix.shard': index + 1, [countKey]: count };
      expect(restoreFrom(fullRestore, [mergedKey, ...shardKeys], fullContext)).toBe(shardKey);
    }
  });

  it('publishes a single merged memo per sharded suite via independent per-suite jobs outside CI Gate', () => {
    expect(jobs['publish-merged-memo']).toBeUndefined();
    const coldDispatch = `github.event_name == 'workflow_dispatch' && contains(fromJSON('["cold-smoke","cold-full"]'), inputs.browser_timing)`;
    const defaultBranchGate = "github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
    const suiteJobs = [
      {
        id: 'publish-merged-memo-server',
        suite: 'server',
        shardsOutput: 'server_shards',
        ifExpr: `${defaultBranchGate} && needs.impact.result == 'success' && needs.server.result == 'success' && fromJSON(needs.impact.outputs.plan).server_mode == 'full'`,
      },
      {
        id: 'publish-merged-memo-client',
        suite: 'client',
        shardsOutput: 'client_shards',
        ifExpr: `${defaultBranchGate} && needs.impact.result == 'success' && needs.client.result == 'success' && fromJSON(needs.impact.outputs.plan).client_mode == 'full'`,
      },
      {
        id: 'publish-merged-memo-browser',
        suite: 'browser',
        // The full count, not the pruned `browser_shards`: pruned shards still own memo lineages.
        shardsOutput: 'browser_shard_count',
        shardsInput: 'shard-count',
        ifExpr: `${defaultBranchGate} && needs.impact.result == 'success' && needs.browser.result == 'success' && fromJSON(needs.impact.outputs.plan).native && !(${coldDispatch})`,
      },
    ];

    // Outside CI Gate and Full CI Gate so merging never adds latency to merges.
    expect(jobs.gate).not.toContain('publish-merged-memo');
    expect(jobs['full-gate']).not.toContain('publish-merged-memo');

    const maxShards = Math.max(...Object.values(FULL_SUITE_SHARDS));
    for (const { id, suite, shardsOutput, shardsInput = 'shards', ifExpr } of suiteJobs) {
      const job = jobs[id];
      expect(job, `${id} should exist in ci.yml`).toBeTruthy();
      expect(job).toContain(`needs: [impact, ${suite}]\n`);
      expect(job).toContain(`if: ${ifExpr}\n`);
      expect(job).not.toContain('always()');
      expect(job).toContain('sparse-checkout: |\n            scripts\n            .github/actions/publish-merged-memo\n            .github/actions/restore-memo-shard\n            .github/actions/save-test-memo');

      const invoke = step(job, 'Publish merged test memo');
      expect(invoke).toContain('uses: ./.github/actions/publish-merged-memo');
      expect(invoke).toContain(`suite: ${suite}\n`);
      expect(invoke).toContain(`${shardsInput}: \${{ needs.impact.outputs.${shardsOutput} }}`);

      // Every shard up to max(FULL_SUITE_SHARDS) has a restore+park slot using the exact shard key lineage.
      const save = step(job, 'Save merged test memo');
      const publish = step(job, 'Publish the memo cache');
      for (let shard = 1; shard <= maxShards; shard += 1) {
        const restore = step(job, `Restore shard ${shard}/\${{ steps.suite.outputs.count }}`);
        expect(restore).toContain('uses: actions/cache/restore@');
        expect(memoPath(restore)).toBe(memoPath(publish));
        expect(restoreKey(restore)).toBe(`test-memo-\${{ runner.os }}-\${{ runner.arch }}-${suite}-${shard}of\${{ steps.suite.outputs.count }}-\${{ github.run_id }}`);
        expect(restorePrefixes(restore)).toEqual([
          `test-memo-\${{ runner.os }}-\${{ runner.arch }}-${suite}-${shard}of\${{ steps.suite.outputs.count }}-`,
        ]);
        const park = step(job, `Park shard ${shard}`);
        expect(park).toContain(`SHARD: ${shard}`);
        expect(park).toContain('portos-test-memo-shards/$SHARD');
      }

      const merge = step(job, 'Merge and prune shard memos');
      expect(merge).toContain('node scripts/merge-test-memo.js --prune "$RUNNER_TEMP/portos-test-memo" "$RUNNER_TEMP"/portos-test-memo-shards/*');
      expect(save).toContain("if: steps.suite.outputs.eligible == 'true' && fromJSON(steps.merge.outputs.sources || '0') > 0");
      expect(save).toContain(`key: test-memo-\${{ runner.os }}-\${{ runner.arch }}-${suite}-merged-\${{ github.run_id }}`);
      expect(save).toContain('uses: ./.github/actions/save-test-memo');
      expect(memoPath(publish)).toBe('${{ runner.temp }}/portos-test-memo');
    }

    // server and client memo publishers never wait on browser.
    for (const id of ['publish-merged-memo-server', 'publish-merged-memo-client']) {
      expect(jobs[id].match(/^ {4}needs: (.+)$/m)?.[1]).not.toContain('browser');
    }
  });

  it('publishes a merged memo only for a suite that ran whole on the default branch, and none for the browser on a cold dispatch', () => {
    const evalJobIf = (jobId, ctx) => {
      const expr = jobs[jobId].match(/^ {4}if: (.+)$/m)?.[1];
      expect(expr, `${jobId} should declare a job-level if`).toBeTruthy();
      const fromJSON = (s) => JSON.parse(s);
      const contains = (haystack, needle) => haystack.includes(needle);
      const format = (template, ...args) => template.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));
      const github = {
        ref: 'refs/heads/main',
        event: { repository: { default_branch: 'main' } },
        ...ctx.github,
      };
      return Boolean(new Function('github', 'needs', 'inputs', 'fromJSON', 'contains', 'format', `return (${expr});`)(
        github, ctx.needs, ctx.inputs ?? {}, fromJSON, contains, format,
      ));
    };
    const makeNeeds = (plan, results) => ({
      impact: { result: 'success', outputs: { plan: JSON.stringify(plan) } },
      server: { result: results.server ?? 'success' },
      client: { result: results.client ?? 'success' },
      browser: { result: results.browser ?? 'success' },
    });

    const publishJobs = ['publish-merged-memo-server', 'publish-merged-memo-client', 'publish-merged-memo-browser'];
    const fullPlan = { native: true, server_mode: 'full', client_mode: 'full' };
    const pushPlan = { ...fullPlan, native: false };
    const snapshotPlan = { native: false, server_mode: 'skip', client_mode: 'skip' };

    // .quality.json snapshot push to main allocates 0 publish-merged-memo-* runners.
    const snapshotCtx = {
      github: { event_name: 'push' },
      needs: makeNeeds(snapshotPlan, { server: 'skipped', client: 'skipped', browser: 'skipped' }),
    };
    expect(publishJobs.filter((id) => evalJobIf(id, snapshotCtx))).toEqual([]);

    // A push runs no browser job, so only the two unit suites have shards to merge. The schedule runs all three.
    const pushCtx = { github: { event_name: 'push' }, needs: makeNeeds(pushPlan, { browser: 'skipped' }) };
    expect(publishJobs.filter((id) => evalJobIf(id, pushCtx))).toEqual(['publish-merged-memo-server', 'publish-merged-memo-client']);
    const scheduleCtx = { github: { event_name: 'schedule' }, needs: makeNeeds(fullPlan, {}) };
    expect(publishJobs.filter((id) => evalJobIf(id, scheduleCtx))).toEqual(publishJobs);

    // Pull requests never publish merged memos.
    const prCtx = { github: { event_name: 'pull_request' }, needs: makeNeeds(fullPlan, {}) };
    expect(publishJobs.filter((id) => evalJobIf(id, prCtx))).toEqual([]);

    // cold-smoke and cold-full dispatches skip publish-merged-memo-browser without blocking server/client.
    for (const timing of ['cold-smoke', 'cold-full']) {
      const coldCtx = {
        github: { event_name: 'workflow_dispatch' },
        inputs: { browser_timing: timing },
        needs: makeNeeds(fullPlan, {}),
      };
      expect(publishJobs.filter((id) => evalJobIf(id, coldCtx))).toEqual([
        'publish-merged-memo-server',
        'publish-merged-memo-client',
      ]);
    }

    // Ordinary manual dispatches on the default branch still publish all three.
    const ordinaryCtx = {
      github: { event_name: 'workflow_dispatch' },
      inputs: { browser_timing: 'ordinary' },
      needs: makeNeeds(fullPlan, {}),
    };
    expect(publishJobs.filter((id) => evalJobIf(id, ordinaryCtx))).toEqual(publishJobs);

    // Feature-branch dispatches skip all three merged-memo publishers.
    const featureDispatchCtx = {
      github: { event_name: 'workflow_dispatch', ref: 'refs/heads/feature-branch' },
      inputs: { browser_timing: 'ordinary' },
      needs: makeNeeds(fullPlan, {}),
    };
    expect(publishJobs.filter((id) => evalJobIf(id, featureDispatchCtx))).toEqual([]);
  });

  it('prunes shard memos against HEAD from a sparse checkout', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-merge-memo-'));
    try {
      const repoRoot = join(fixture, 'repo');
      mkdirSync(join(repoRoot, 'server'), { recursive: true });
      mkdirSync(join(repoRoot, 'scripts'));
      writeFileSync(join(repoRoot, 'server', 'kept.test.js'), '// live test\n');
      writeFileSync(join(repoRoot, 'server', 'deleted.test.js'), '// old test\n');
      writeFileSync(join(repoRoot, 'scripts', 'fixture.js'), '// keep this directory\n');
      const git = (...args) => execFileSync('git', [
        '-c', 'user.name=Example', '-c', 'user.email=ci@example.com', '-c', 'commit.gpgsign=false',
        '-c', 'core.hooksPath=disabled-hooks', ...args,
      ], { cwd: repoRoot });
      git('init', '--quiet');
      git('add', '.');
      git('commit', '--quiet', '-m', 'Add test files');
      git('rm', '--quiet', 'server/deleted.test.js');
      git('commit', '--quiet', '-m', 'Delete old test');
      git('sparse-checkout', 'set', 'scripts');
      expect(existsSync(join(repoRoot, 'server', 'kept.test.js'))).toBe(false);
      mkdirSync(join(repoRoot, 'server'), { recursive: true });
      writeFileSync(join(repoRoot, 'server', 'deleted.test.js'), '// stale untracked copy\n');

      const shard1 = join(fixture, 'shard1');
      const shard2 = join(fixture, 'shard2');
      const merged = join(fixture, 'merged');
      const keptKey = 'a'.repeat(64);
      const deletedKey = 'b'.repeat(64);

      writeMemoEntry(shard1, keptKey, { test: 'server/kept.test.js', workspace: 'server', source: 'ci', commit: 'abc' });
      writeMemoRecord(shard1, 'server', 'server/kept.test.js', ['server/kept.test.js']);
      writeMemoEntry(shard2, deletedKey, { test: 'server/deleted.test.js', workspace: 'server', source: 'ci', commit: 'abc' });
      writeMemoRecord(shard2, 'server', 'server/deleted.test.js', ['server/deleted.test.js']);

      const result = mergeTestMemoDirs(merged, [shard1, shard2, join(fixture, 'missing')], { prune: true, repoRoot });
      expect(result.sources).toBe(2);
      expect(result.pruned).toEqual({ entries: 1, records: 1, removedEntries: 1, removedRecords: 1 });
      expect(readMemoEntry(merged, keptKey, { test: 'server/kept.test.js', workspace: 'server' })).toBeTruthy();
      expect(readMemoRecord(merged, 'server', 'server/kept.test.js')).toBeTruthy();
      expect(readMemoEntry(merged, deletedKey, { test: 'server/deleted.test.js', workspace: 'server' })).toBeNull();
      expect(readMemoRecord(merged, 'server', 'server/deleted.test.js')).toBeNull();
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('merges facts/<workspace>.json across all shards in mergeTestMemoDirs instead of dropping shards 2..N', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-merge-facts-'));
    try {
      const now = Date.parse('2026-11-23T12:00:00.000Z');
      const at = (offsetMs) => new Date(now + offsetMs).toISOString();
      const [shard1, shard2, shard3, merged] = ['shard1', 'shard2', 'shard3', 'merged'].map((name) => join(fixture, name));
      const writeFacts = (root, version, entries) => {
        mkdirSync(join(root, 'facts'), { recursive: true });
        writeFileSync(join(root, 'facts', 'server.json'), JSON.stringify({ version, entries }));
      };
      // Shard 1 carries a stale version; shards 2 and 3 carry the current version with overlapping and distinct keys.
      writeFacts(shard1, 'v0', { stale: { facts: { from: 's1' }, lookups: [], usedAt: at(-120_000) } });
      writeFacts(shard2, 'v1', {
        a: { facts: { from: 's2' }, lookups: [], usedAt: at(-60_000) },
        shared: { facts: { from: 's2-older' }, lookups: [], usedAt: at(-50_000) },
      });
      writeFacts(shard3, 'v1', {
        b: { facts: { from: 's3' }, lookups: [], usedAt: at(-20_000) },
        shared: { facts: { from: 's3-newer' }, lookups: [], usedAt: at(-10_000) },
      });

      const result = mergeTestMemoDirs(merged, [shard1, shard2, shard3], { now });
      expect(result.sources).toBe(3);
      expect(JSON.parse(readFileSync(join(merged, 'facts', 'server.json'), 'utf8'))).toEqual({
        version: 'v1',
        entries: {
          a: { facts: { from: 's2' }, lookups: [], usedAt: at(-60_000) },
          b: { facts: { from: 's3' }, lookups: [], usedAt: at(-20_000) },
          shared: { facts: { from: 's3-newer' }, lookups: [], usedAt: at(-10_000) },
        },
      });
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('disables only the browser memo for explicitly requested cold dispatches', () => {
    expect(ciYml).toMatch(/\n {6}browser_timing:\n[^\n]+\n {8}type: choice\n {8}default: ordinary\n {8}options:\n {10}- ordinary\n {10}- cold-smoke\n {10}- cold-full\n {2}workflow_call:/);
    const browser = jobs.browser;
    const manualSmoke = "github.event_name == 'workflow_dispatch' && inputs.browser_timing == 'cold-smoke'";
    const prSmoke = "github.event_name == 'pull_request' && !fromJSON(needs.impact.outputs.plan).release_version_changed && inputs.full != true";
    expect(browser).toContain(`PORTOS_BROWSER_TEST_PROFILE: \${{ (${manualSmoke} && 'smoke') || (${prSmoke} && 'smoke' || 'full') }}`);
    const coldDispatch = `github.event_name == 'workflow_dispatch' && contains(fromJSON('["cold-smoke","cold-full"]'), inputs.browser_timing)`;
    expect(browser).toContain(`PORTOS_TEST_MEMO: \${{ ${coldDispatch} && 'off' || '' }}`);
    const concurrency = ciYml.match(/^ {2}group: (.+)$/m)?.[1];
    expect(concurrency).toBe(`ci-\${{ github.workflow }}-\${{ github.event.pull_request.number || (github.event_name == 'schedule' && 'schedule') || github.ref }}\${{ ${coldDispatch} && format(':{0}', inputs.browser_timing) || '' }}`);
    for (const name of ['Restore the test memo', 'Save the test memo']) {
      expect(step(browser, name)).toContain("env.PORTOS_TEST_MEMO != 'off'");
    }
    expect(jobs['full-gate']).toContain(`&& !(${manualSmoke})`);
    expect(jobs['publish-merged-memo-browser']).toContain(`&& !(${coldDispatch})`);
    for (const [id, job] of Object.entries(jobs)) {
      if (['browser', 'impact', 'full-gate', 'publish-merged-memo-browser'].includes(id)) continue;
      expect(job).not.toContain('inputs.browser_timing');
    }
  });

  it('keeps the database consumer on its unsharded restore and save path', () => {
    const job = jobs.database;
    const invocation = step(job, 'Restore the test memo');
    expect(invocation).toMatch(/suite: db\n\s+partition: db\n/);
    expect(invocation).not.toContain('prefer-merged');
    expect(actionYml).toMatch(/prefer-merged:\n[\s\S]*?default: 'false'/);
    expect(actionYml).toContain('value: ${{ steps.restore.outputs.cache-primary-key }}');
    const restore = step(job, 'Restore from the trusted memo cache');
    const save = step(job, 'Save the test memo');
    expect(restoreKey(restore)).toBe('test-memo-${{ runner.os }}-${{ runner.arch }}-db-${{ github.run_id }}');
    expect(memoPath(restore)).toBe(memoPath(step(job, 'Publish the memo cache')));
    expect(save).toContain('key: ${{ steps.test-memo.outputs.key }}');
    expect(save).toContain("steps.db-tests.outcome == 'success' && steps.db-tests.outputs.memo-written == 'true'");
  });
});
