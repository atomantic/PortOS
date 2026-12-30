import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Once a hook is installed, pushes get a default limit the slow one never fits in,
// so only a caller that passes its own can finish. The sandbox's own push has no such limit.
const hook = vi.hoisted(() => ({ installed: false }));
vi.mock('../lib/execGit.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, execGit: (args, cwd, options) => actual.execGit(args, cwd, hook.installed && args[0] === 'push' ? { timeout: 200, ...options } : options) };
});

import { execGit } from '../lib/execGit.js';
import { destroyGitSandbox, makeGitSandbox, SKIP_HEAVY_INTEGRATION } from '../lib/gitTestRepo.js';
import { isPidAlive } from '../lib/processLiveness.js';
import { publishAppQualitySnapshot, QUALITY_SNAPSHOT_BRANCH } from './appQualitySnapshotFile.js';
import * as git from './git.js';
import { GIT_PUSH_OPTIONS } from './worktree/gitErrors.js';

describe.skipIf(SKIP_HEAVY_INTEGRATION)('pushes in a repository with a pre-push hook', () => {
  let repo, origin, scratch;
  const refHead = async (dir, ref) => (await execGit(['rev-parse', ref], dir)).stdout.trim();
  const commitFile = async name => {
    await writeFile(join(repo, name), `${name}\n`);
    await execGit(['add', name], repo);
    await execGit(['commit', '-m', `Add ${name}`], repo);
  };
  const installHook = async body => {
    await writeFile(join(repo, '.git', 'hooks', 'pre-push'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    await execGit(['config', 'core.hooksPath', join(repo, '.git', 'hooks')], repo);
    hook.installed = true;
  };

  beforeEach(async () => { ({ repo, origin, scratch } = await makeGitSandbox({ origin: true })); });
  afterEach(async () => {
    hook.installed = false;
    vi.restoreAllMocks();
    await destroyGitSandbox(scratch);
  });

  it.each(['push', 'pushAll', 'syncBranch', 'rebaseAndPushDefaultBranch'])('%s waits for a slow hook', async action => {
    await commitFile('local.txt');
    await installHook('sleep 0.6');
    expect(await git[action](repo)).toMatchObject({ success: true });
    expect(await refHead(origin, 'main')).toBe(await refHead(repo, 'main'));
  });

  it('stops what the hook started when a push reaches its limit', async () => {
    await commitFile('local.txt');
    const pidFile = join(scratch, 'hook-child.pid');
    await installHook(`sleep 60 & echo $! > '${pidFile}'; wait`);
    await expect(execGit(['push', 'origin', 'main'], repo, { ...GIT_PUSH_OPTIONS, timeout: 1500 })).rejects.toMatchObject({ code: 'GIT_TIMEOUT' });
    const pid = Number(await readFile(pidFile, 'utf8'));
    await vi.waitFor(() => expect(isPidAlive(pid, { ignoreLinuxZombies: true })).toBe(false), { timeout: 5000 });
  });

  // Git and its pipes close at once, which must not call off the SIGKILL. Only the grace period is simulated.
  it('kills a hook that ignores SIGTERM and closed its output', async () => {
    await commitFile('local.txt');
    const pidFile = join(scratch, 'hook.pid');
    await installHook(`trap "" TERM; echo $$ > '${pidFile}'; exec sleep 60 >/dev/null 2>&1`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new AbortController();
    const alive = pid => isPidAlive(pid, { ignoreLinuxZombies: true });
    let pid;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const push = execGit(['push', 'origin', 'main'], repo, { ...GIT_PUSH_OPTIONS, signal: controller.signal });
      const stopped = expect(push).rejects.toMatchObject({ code: 'ABORT_ERR' });
      pid = await vi.waitFor(async () => {
        const written = Number(await readFile(pidFile, 'utf8'));
        expect(written).toBeGreaterThan(0);
        return written;
      }, { timeout: 5000 });
      controller.abort();
      await stopped;
      vi.advanceTimersByTime(19_999);
      expect(alive(pid)).toBe(true);
      vi.advanceTimersByTime(1);
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('git push ignored SIGTERM'));
    } finally {
      vi.useRealTimers();
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });

  it('reports the reason a hook gives, wherever it prints it and however long its log is', async () => {
    await commitFile('local.txt');
    const log = 'i=0; while [ $i -lt 60 ]; do echo "checking file number $i"; i=$((i+1)); done';
    for (const stream of ['', ' >&2']) {
      await installHook(`${log}; echo "2 tests failed"${stream}; exit 1`);
      await expect(git.push(repo)).rejects.toMatchObject({ code: 'GIT_PUSH_FAILED', message: expect.stringContaining('2 tests failed') });
      for (const action of ['syncBranch', 'rebaseAndPushDefaultBranch']) {
        const { success, error } = await git[action](repo);
        expect(success).toBe(false);
        expect(error).toContain('2 tests failed');
        expect(error.length).toBeLessThanOrEqual(1024);
      }
    }
  });

  it('skips the hook for a caller that already ran the gate on the commit', async () => {
    await commitFile('local.txt');
    await installHook('exit 1');
    expect(await git.push(repo, 'main', { skipHook: true })).toMatchObject({ success: true });
    expect(await refHead(origin, 'main')).toBe(await refHead(repo, 'main'));
  });

  it('publishes the generated quality snapshot past a hook that refuses', async () => {
    await installHook('exit 1');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const url = 'https://github.com/example/app/pull/42';
    expect(await publishAppQualitySnapshot({ id: 'example-id', repoPath: repo }, {
      git: { ...git, createPR: async () => ({ success: true, url, cli: 'gh' }), mergePR: async () => ({ success: true }) },
      checkSnapshotPublicationOwnership: async () => ({ admitted: true }),
      probePrForBranch: async () => ({ prState: null, prUrl: null, prNumber: null, readable: true }),
      buildQualitySnapshot: async () => ({
        schemaVersion: 1, repository: 'a'.repeat(64),
        measurements: [{
          measurementId: 'b'.repeat(64), assessedAt: '2026-09-10T10:00:00Z',
          report: { version: 1, category: 'security', score: 82, worstSeverity: 5, coverage: 'broad', confidence: 'high', scannedFiles: 12, totalFiles: 12 },
        }],
      }),
    })).toMatchObject({ published: true, prUrl: url });
    expect((await execGit(['ls-tree', '--name-only', QUALITY_SNAPSHOT_BRANCH, '.quality.json'], origin)).stdout.trim()).toBe('.quality.json');
  });
});
