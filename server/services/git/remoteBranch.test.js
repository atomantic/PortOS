// test-memo: git-fixture — git only ever runs in repositories this suite creates under the temp directory (docs/internal/TEST_MEMO.md#git-fixtures).
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Pass-through spy: every call still runs real Git; the spy only records
// whether a read or push was attempted.
vi.mock('../../lib/execGit.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, execGit: vi.fn(actual.execGit) };
});

import { execGit } from '../../lib/execGit.js';
import { destroyGitSandbox, makeGitSandbox } from '../../lib/gitTestRepo.js';
import {
  deleteRemoteBranchAtHead, readOriginBranchHead,
  REMOTE_DELETE_FAILED, REMOTE_HEAD_CHANGED, REMOTE_TARGET_UNVERIFIED,
} from './remoteBranch.js';

const branch = 'feature/done';
const ref = `refs/heads/${branch}`;
let sandbox, head;
const git = async (args, cwd = sandbox.repo) => (await execGit(args, cwd)).stdout.trim();
// Read the bare repository directly so verification never reaches the spy.
const remoteRef = (origin = sandbox.origin) =>
  execFileSync('git', ['for-each-ref', '--format=%(objectname)', ref], { cwd: origin, encoding: 'utf8' }).trim();
const calls = verb => execGit.mock.calls.filter(([args]) => args[0] === verb);
const advanceRemote = async () => {
  const newer = await git(['commit-tree', `${head}^{tree}`, '-p', head, '-m', 'new remote work']);
  await git(['push', sandbox.origin, `${newer}:${ref}`]);
  return newer;
};

beforeEach(async () => {
  sandbox = await makeGitSandbox({ origin: true, prefix: 'portos-remote-branch-' });
  await git(['checkout', '-b', branch]);
  await writeFile(join(sandbox.repo, 'work.txt'), 'delivered\n');
  await git(['add', 'work.txt']);
  await git(['commit', '-m', 'delivered work']);
  head = await git(['rev-parse', 'HEAD']);
  await git(['push', 'origin', branch]);
  await git(['checkout', 'main']);
  execGit.mockClear();
});

afterEach(async () => { await destroyGitSandbox(sandbox?.scratch); });

describe('deleteRemoteBranchAtHead', () => {
  it('deletes the branch when origin still holds the expected head', async () => {
    expect(await deleteRemoteBranchAtHead(sandbox.repo, branch, head)).toBeNull();
    expect(await remoteRef()).toBe('');
    expect(calls('push')).toHaveLength(1);
    expect(calls('push')[0][0]).toEqual(['push', '--no-verify', '--no-follow-tags', `--force-with-lease=${ref}:${head}`, '--', 'origin', `:${ref}`]);
  });

  it('deletes past a pre-push hook that refuses, since a deletion gives it nothing to check', async () => {
    await writeFile(join(sandbox.repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await git(['config', 'core.hooksPath', join(sandbox.repo, '.git', 'hooks')]);
    expect(await deleteRemoteBranchAtHead(sandbox.repo, branch, head)).toBeNull();
    expect(remoteRef()).toBe('');
  });

  it('passes Git configuration and environment to every branch cleanup command', async () => {
    const config = ['core.abbrev=12', 'core.askPass='];
    const env = { PORTOS_TEST_REMOTE_BRANCH: 'fixture', GIT_TERMINAL_PROMPT: '1' };
    expect(await deleteRemoteBranchAtHead(sandbox.repo, branch, head, { env, config })).toBeNull();
    expect(remoteRef()).toBe('');
    const verbs = execGit.mock.calls.map(([args, cwd, options]) => {
      expect(args.slice(0, 4)).toEqual(['-c', config[0], '-c', config[1]]);
      expect(cwd).toBe(sandbox.repo);
      expect(options.env).toMatchObject({ PORTOS_TEST_REMOTE_BRANCH: 'fixture', GIT_TERMINAL_PROMPT: '0' });
      expect(options.env.PATH).toBe(process.env.PATH);
      return args[4];
    });
    expect(verbs).toContain('ls-remote');
    expect(verbs).toContain('push');
  });

  it('keeps a branch that moved before the call, without pushing', async () => {
    const newer = await advanceRemote();
    execGit.mockClear();
    expect(await deleteRemoteBranchAtHead(sandbox.repo, branch, head)).toBe(REMOTE_HEAD_CHANGED);
    expect(calls('push')).toHaveLength(0);
    expect(await remoteRef()).toBe(newer);
  });

  it('lets the lease refuse a branch that moves after the head check', async () => {
    let newer;
    const reason = await deleteRemoteBranchAtHead(sandbox.repo, branch, head, { hold: async () => { newer = await advanceRemote(); return null; } });
    expect(reason).toBe(REMOTE_DELETE_FAILED);
    expect(await remoteRef()).toBe(newer);
  });

  it('treats an already absent branch as done and never pushes', async () => {
    await git(['push', sandbox.origin, `:${ref}`]);
    execGit.mockClear();
    expect(await deleteRemoteBranchAtHead(sandbox.repo, branch, head)).toBeNull();
    expect(calls('push')).toHaveLength(0);
  });

  it.each([
    ['a different push URL', () => git(['remote', 'set-url', '--push', 'origin', sandbox.repo])],
    ['two push URLs', async () => {
      await git(['remote', 'set-url', '--push', 'origin', sandbox.origin]);
      await git(['remote', 'set-url', '--add', '--push', 'origin', sandbox.repo]);
    }],
  ])('refuses %s before reading the branch', async (_name, configure) => {
    await configure();
    execGit.mockClear();
    expect(await deleteRemoteBranchAtHead(sandbox.repo, branch, head)).toBe(REMOTE_TARGET_UNVERIFIED);
    expect(calls('ls-remote')).toHaveLength(0);
    expect(calls('push')).toHaveLength(0);
    expect(await remoteRef()).toBe(head);
  });

  it('refuses when origin no longer resolves to the endpoint the caller read evidence from', async () => {
    expect(await deleteRemoteBranchAtHead(sandbox.repo, branch, head, { endpoint: join(sandbox.scratch, 'other.git') }))
      .toBe(REMOTE_TARGET_UNVERIFIED);
    expect(calls('ls-remote')).toHaveLength(0);
    expect(await remoteRef()).toBe(head);
  });

  it('returns the hold reason and deletes nothing', async () => {
    expect(await deleteRemoteBranchAtHead(sandbox.repo, branch, head, { hold: async () => 'claim-owner-active' }))
      .toBe('claim-owner-active');
    expect(calls('push')).toHaveLength(0);
    expect(await remoteRef()).toBe(head);
  });

  it('re-reads the endpoint after the hold and refuses a re-pointed origin', async () => {
    const reason = await deleteRemoteBranchAtHead(sandbox.repo, branch, head, {
      hold: async () => { await git(['remote', 'set-url', '--push', 'origin', sandbox.repo]); return null; },
    });
    expect(reason).toBe(REMOTE_TARGET_UNVERIFIED);
    expect(calls('push')).toHaveLength(0);
    expect(await remoteRef()).toBe(head);
  });

  it('applies an insteadOf rewrite once, reaching only the rewritten target', async () => {
    const otherOrigin = join(sandbox.scratch, 'other-origin.git');
    await git(['init', '--bare', otherOrigin]);
    await git(['push', otherOrigin, `${head}:${ref}`]);
    await git(['config', `url.${sandbox.origin}.insteadOf`, 'alias-origin:']);
    // A second rewrite of the expanded URL would reach the other repository.
    await git(['config', `url.${otherOrigin}.insteadOf`, sandbox.origin]);
    await git(['remote', 'set-url', 'origin', 'alias-origin:']);
    expect(await deleteRemoteBranchAtHead(sandbox.repo, branch, head)).toBeNull();
    expect(await remoteRef()).toBe('');
    expect(await remoteRef(otherOrigin)).toBe(head);
  });

  it.each([
    ['the default-branch name', 'main', h => h],
    ['HEAD', 'HEAD', h => h],
    ['an invalid ref name', 'bad..name', h => h],
    ['an abbreviated head', branch, h => h.slice(0, 12)],
  ])('refuses %s without pushing', async (_name, name, expected) => {
    expect(await deleteRemoteBranchAtHead(sandbox.repo, name, expected(head))).toEqual(expect.any(String));
    expect(calls('push')).toHaveLength(0);
    expect(await remoteRef()).toBe(head);
  });
});

describe('readOriginBranchHead', () => {
  it('distinguishes present, absent and unreadable', async () => {
    expect(await readOriginBranchHead(sandbox.repo, branch)).toEqual({ state: 'present', head });
    expect(await readOriginBranchHead(sandbox.repo, 'never-pushed')).toEqual({ state: 'absent' });
    await git(['remote', 'set-url', 'origin', join(sandbox.scratch, 'missing-origin')]);
    expect(await readOriginBranchHead(sandbox.repo, branch)).toEqual({ state: 'unavailable' });
  });
});
