import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkWorkspaceCacheIsolation } from './lib/workspaceCacheFixture.js';
import { readCiJobs } from './lib/ciWorkflowJobs.js';
import { createTestPhaseDiagnostics } from '../lib/testPhaseDiagnostics.js';

const vitestCacheSteps = body => body.split(/\n {6}- /).filter(step => step.startsWith('name: Cache Vitest transform artifacts'))
  .map(step => step.split(/\n {6}#/)[0]);

describe('checkout-owned server Vite caches with shared dependencies', () => {
  it('keeps CI artifact-cache restores pointed at the owned test cache roots', () => {
    const jobs = readCiJobs();
    const shardSuffix = '-${{ matrix.shard }}of${{ strategy.job-total }}';
    const browserShardSuffix = '-${{ matrix.shard }}of${{ needs.impact.outputs.browser_shard_count }}';
    const lockHash = "${{ hashFiles(format('{0}/package-lock.json', inputs.workspace)) }}";
    const configHash = "${{ inputs.workspace == 'server' && hashFiles('server/vitest.config.js', 'server/vitest.config.db.js', 'scripts/vitestCiPool.js') || hashFiles(format('{0}/vitest.config.js', inputs.workspace), 'scripts/vitestCiPool.js') }}";
    for (const [id, workspace, suffix] of [
      ['server', 'server', shardSuffix], ['database', 'server', ''], ['browser', 'server', `-browser${browserShardSuffix}`],
      ['windows-server', 'server', '-1of1'], ['macos-native', 'server', '-macos-native'], ['client', 'client', shardSuffix],
    ]) {
      const key = `vitest-${workspace}-\${{ runner.os }}-${lockHash}-${configHash}`;
      const fallbacks = [
        `vitest-${workspace}-\${{ runner.os }}-${lockHash}-`,
        `vitest-${workspace}-\${{ runner.os }}-`,
      ];
      for (const prefix of fallbacks) expect(key.startsWith(prefix)).toBe(true);
      expect(jobs[id], id).toContain('uses: ./.github/actions/vitest-cache');
      expect(jobs[id], id).toContain(`workspace: ${workspace}`);
      const caches = vitestCacheSteps(jobs[id]);
      expect(caches, id).toHaveLength(2);
      for (const cache of caches) {
        expect(cache).not.toContain('node_modules/.vite');
        expect(cache).toContain(`${workspace}/.cache/vitest\n`);
        if (workspace === 'server') expect(cache).toContain("inputs.workspace == 'server' && 'server/.cache/vitest-db'");
        expect(cache).toContain(`key: ${key}${suffix}\n`);
        expect(cache.split('restore-keys: |\n')[1].trim().split('\n').map(line => line.trim())).toEqual(fallbacks);
      }
    }
  });

  it('saves Vitest transform caches only on default-branch non-PR runs', () => {
    // A cache saved on a PR or feature branch is private to its ref, so non-default runs only restore.
    const jobs = readCiJobs();
    const cachePairs = ['client', 'server', 'database', 'browser', 'windows-server', 'macos-native'].map(id => vitestCacheSteps(jobs[id]));
    for (const steps of cachePairs) {
      expect(steps).toHaveLength(2);
      const restore = steps.find(step => step.includes('actions/cache/restore@'));
      const save = steps.find(step => step.includes('actions/cache@'));
      expect(restore).toContain("github.event_name == 'pull_request' || github.ref != format('refs/heads/{0}', github.event.repository.default_branch)");
      expect(save).toContain("github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
    }
  });

  it('restores the APT cache everywhere and saves it only from the designated writer on default-branch non-PR runs', () => {
    const dbTools = readFileSync(new URL('../.github/actions/db-tools/action.yml', import.meta.url), 'utf8');
    const [restore, save] = ['Restore', 'Save'].map(verb => dbTools.split(/\n\s*- name: /).find(step => step.startsWith(`${verb} APT package`)));
    expect(restore).toContain('uses: actions/cache/restore@');
    expect(restore).not.toContain('if:');
    expect(save).toContain('uses: actions/cache/save@');
    expect(save).toContain("inputs.save-cache == 'true' && github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
    const jobs = readCiJobs();
    expect(jobs.database).toContain("save-cache: 'true'");
    expect(jobs.browser).toContain('save-cache: ${{ matrix.shard == fromJSON(needs.impact.outputs.browser_shards)[0] }}');
  });

  it('keeps setup-action cache saves behind the single designated writer and never fails the job', () => {
    // Parallel jobs race any unguarded save of the same key (409), and setup-node's npm cache adds a duplicate.
    for (const action of ['setup-server', 'setup-client', 'setup-node-server']) {
      const body = readFileSync(new URL(`../.github/actions/${action}/action.yml`, import.meta.url), 'utf8');
      expect(body, action).not.toContain('uses: actions/cache@');
      expect(body, action).not.toContain('cache: npm');
      const saves = body.split(/\n {4}- name: /).filter(step => step.includes('uses: actions/cache/save@'));
      expect(saves.length, action).toBeGreaterThan(0);
      for (const save of saves) {
        expect(save, action).toContain("inputs.save-cache == 'true' && github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
        expect(save, action).toContain('continue-on-error: true');
      }
    }
  });

  for (const [configName, cacheName] of [['vitest.config.js', 'vitest'], ['vitest.config.db.js', 'vitest-db']]) {
    it.concurrent(`server ${configName} keeps concurrent publications separate and reuses its owned cache`, async ({ signal, onTestFailed }) => {
      const children = new Map();
      onTestFailed(({ task }) => {
        const evidence = `Cache children: ${JSON.stringify([...children.values()])}`;
        for (const error of task.result.errors) {
          error.message += `\n${evidence}`;
          if (error.stack) error.stack += `\n${evidence}`;
        }
      });
      await checkWorkspaceCacheIsolation('server', configName, cacheName, expect, signal, {
        phase: createTestPhaseDiagnostics(onTestFailed),
        onChild: row => children.set(row.name, row),
      });
    });
  }

  it('settles cancelled concurrent cache publishers before removing their shared host', async () => {
    let host;
    const controller = new AbortController();
    const pending = checkWorkspaceCacheIsolation('server', 'vitest.config.js', 'vitest', expect, controller.signal, { onHost: value => { host = value; } });
    // Both launches have started synchronously, before the first await.
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(host).toBeDefined();
    expect(existsSync(host)).toBe(false);
  }, 15000);
});
