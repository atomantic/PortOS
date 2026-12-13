import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execGit } from './execGit.js';
import { commitsSince, committedDuringRun } from './gitCommitProbe.js';
import { makeGitSandbox, resetGitSandbox, destroyGitSandbox, SKIP_HEAVY_INTEGRATION } from './gitTestRepo.js';

// Real-repository boundary for the run-window probe: the host-created merge commits that a
// shared-checkout pull brings in must not read as the agent's work, while the agent's own commits
// (including amended and rebased ones) must.
// The dates sit beyond the sandbox template commit (stamped at build time) so it never falls in the window.
const SINCE = Date.parse('2099-01-10T00:00:00.000Z');
const BEFORE = '2099-01-01T12:00:00Z';
const INSIDE = '2099-01-11T12:00:00Z';
const AGENT_EMAIL = 'agent@example.com';
const HOST = { name: 'Example Host', email: 'host@example.com' };

describe.skipIf(SKIP_HEAVY_INTEGRATION)('commitsSince against a real repository', () => {
  let sandbox;
  let repo;
  let seq = 0;

  const git = (args, env = {}) => execGit(args, repo, { env: { ...process.env, ...env } });
  const identityEnv = (who, date) => ({
    GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email, GIT_COMMITTER_DATE: date,
  });
  const agentEnv = date => identityEnv({ name: 'Example Agent', email: AGENT_EMAIL }, date);
  async function commitFile(name, env) {
    await writeFile(join(repo, name), `content ${seq += 1}\n`);
    await git(['add', name]);
    await git(['commit', '-m', `add ${name}`], env);
  }

  beforeAll(async () => {
    sandbox = await makeGitSandbox({ prefix: 'portos-commit-probe-' });
    sandbox.initialHead = (await execGit(['rev-parse', 'HEAD'], sandbox.repo)).stdout.trim();
  });
  beforeEach(async () => {
    await resetGitSandbox(sandbox);
    repo = sandbox.repo;
    await git(['config', 'user.email', AGENT_EMAIL]);
  });
  afterAll(async () => {
    await destroyGitSandbox(sandbox.scratch);
  });

  it('does not count host-created merge and squash commits dated inside the window', async () => {
    await git(['checkout', '-b', 'feature']);
    await commitFile('feature.txt', identityEnv(HOST, INSIDE));
    await git(['checkout', 'main']);
    await git(['merge', '--no-ff', 'feature', '-m', 'Merge pull request #1'], identityEnv(HOST, INSIDE));
    await commitFile('squash.txt', identityEnv(HOST, INSIDE));
    // The date filter alone would report all three; the committer filter attributes none to the agent.
    expect(Number((await git(['rev-list', '--count', `--since=${new Date(SINCE).toISOString()}`, 'HEAD'])).stdout)).toBe(3);
    expect(await commitsSince(repo, SINCE)).toBe(0);
    expect(await committedDuringRun(repo, SINCE)).toBe(false);
  });

  it('counts the agent’s own commit next to pulled host merges', async () => {
    await commitFile('host.txt', identityEnv(HOST, INSIDE));
    await commitFile('mine.txt', agentEnv(INSIDE));
    expect(await commitsSince(repo, SINCE)).toBe(1);
    expect(await committedDuringRun(repo, SINCE)).toBe(true);
  });

  it('does not count the agent’s commit that predates the window', async () => {
    await commitFile('old.txt', agentEnv(BEFORE));
    expect(await commitsSince(repo, SINCE)).toBe(0);
  });

  it('still counts an amended agent commit', async () => {
    await commitFile('mine.txt', agentEnv(BEFORE));
    await git(['commit', '--amend', '--no-edit'], agentEnv(INSIDE));
    expect(await commitsSince(repo, SINCE)).toBe(1);
  });

  it('still counts an agent commit rebased onto a newly pulled host commit', async () => {
    await git(['checkout', '-b', 'work']);
    await commitFile('mine.txt', agentEnv(BEFORE));
    await git(['checkout', 'main']);
    await commitFile('host.txt', identityEnv(HOST, INSIDE));
    await git(['checkout', 'work']);
    await git(['rebase', 'main'], agentEnv(INSIDE));
    // Only the rebased agent commit counts; the host commit beneath it does not.
    expect(await commitsSince(repo, SINCE)).toBe(1);
  });

  it('counts a run under a pinned committer email that differs from the checkout identity', async () => {
    const PINNED = { name: 'Pinned Bot', email: 'pinned@example.com' };
    await commitFile('host.txt', identityEnv(HOST, INSIDE));
    await commitFile('pinned.txt', identityEnv(PINNED, INSIDE));
    // Without the run identity only the checkout's own identity is known, so the real commit is missed.
    expect(await commitsSince(repo, SINCE)).toBe(0);
    expect(await commitsSince(repo, SINCE, { committerEmail: PINNED.email })).toBe(1);
    // A commit under the checkout's identity in the run's checkout is still local work; the host's is not.
    await commitFile('local.txt', agentEnv(INSIDE));
    expect(await commitsSince(repo, SINCE, { committerEmail: PINNED.email })).toBe(2);
    expect(await commitsSince(repo, SINCE, { committerEmail: [PINNED.email, 'other@example.com'] })).toBe(2);
  });

  it('counts a commit under the identity git derives when no user.email is configured', async () => {
    // No config key anywhere: git takes the identity from the environment, as an unconfigured install does.
    const emptyConfig = join(sandbox.scratch, 'empty-gitconfig');
    await writeFile(emptyConfig, '');
    const keys = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    try {
      await git(['config', '--unset', 'user.email']);
      await git(['config', '--unset', 'user.name']);
      Object.assign(process.env, {
        GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_SYSTEM: emptyConfig,
        GIT_COMMITTER_NAME: 'Env Agent', GIT_COMMITTER_EMAIL: 'env-agent@example.com', GIT_COMMITTER_DATE: INSIDE,
        GIT_AUTHOR_NAME: 'Env Agent', GIT_AUTHOR_EMAIL: 'env-agent@example.com', GIT_AUTHOR_DATE: INSIDE,
      });
      await commitFile('env.txt', {});
      expect(await commitsSince(repo, SINCE)).toBe(1);
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it('is unknown, never zero, when no committer identity resolves', async () => {
    await commitFile('mine.txt', agentEnv(INSIDE));
    await git(['config', 'user.email', '']);
    expect(await commitsSince(repo, SINCE)).toBeNull();
    expect(await committedDuringRun(repo, SINCE)).toBeNull();
  });
});
