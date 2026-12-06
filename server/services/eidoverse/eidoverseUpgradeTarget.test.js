import { lstat } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { execGitSafe } from '../../lib/execGit.js';
import { withEidoverseUpgradeTarget } from './eidoverseUpgradeTarget.js';

vi.mock('../../lib/bufferedSpawn.js', () => ({ bufferedSpawn: vi.fn() }));
vi.mock('../../lib/execGit.js', () => ({ execGitSafe: vi.fn() }));
vi.mock('../../lib/processEnv.js', () => ({ findCommandOnPath: name => name === 'git' ? '/usr/bin/git' : '/tools/bun' }));
vi.mock('./eidoverse.js', () => ({ getBunExecutable: () => '/tools/bun' }));

describe.skipIf(process.platform === 'win32')('managed Eidoverse rehearsal target', () => {
  const commit = 'b0d6aa2fb2e3efa8bb114abeea3dd6bc4dd1ecc3';
  const ref = 'refs/heads/portos';
  const origin = 'https://github.com/atomantic/eidoverse-worlds';
  const run = vi.fn();
  let advertised, remote, dirty, stagedRoot;
  beforeEach(() => {
    remote = origin;
    advertised = commit;
    dirty = '';
    execGitSafe.mockImplementation(async args => ({ exitCode: 0, stdout: args.includes('get-url') ? remote : 'portos' }));
    bufferedSpawn.mockImplementation(async (_git, args, { env, cwd }) => {
      stagedRoot = cwd;
      expect(env).not.toHaveProperty('PORTOS_API_TOKEN');
      const op = args[args.indexOf('-C') + 2];
      const stdout = { 'ls-remote': `${advertised}\t${ref}`, 'symbolic-ref': ref, status: dirty }[op] || '';
      if (op === 'fetch') expect(args.slice(-2)).toEqual([origin, commit]);
      if (op === 'checkout') expect(args.slice(-2)).toEqual(['--detach', commit]);
      return { success: true, code: 0, stdout, stderr: '' };
    });
  });
  afterEach(() => vi.resetAllMocks());
  it('does not contact an unreviewed fork or use a new revision as execution authority', async () => {
    remote = 'https://example.com/fixture/worlds';
    expect(await withEidoverseUpgradeTarget('/fixture', run)).toMatchObject({ reason: 'unreviewed-origin' });
    expect(bufferedSpawn).not.toHaveBeenCalled();
    remote = origin;
    advertised = '01'.repeat(20);
    expect(await withEidoverseUpgradeTarget('/fixture', run)).toMatchObject({ reason: 'unreviewed-target', targetCommit: advertised });
    expect(bufferedSpawn).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });
  it('refuses a dirty checkout before staging', async () => {
    dirty = ' M tools/world.ts';
    expect(await withEidoverseUpgradeTarget('/fixture', run)).toMatchObject({ reason: 'checkout-unverified', targetCommit: commit });
    expect(run).not.toHaveBeenCalled();
  });
  it('drops a report if the advertised branch moves and removes private staging', async () => {
    run.mockImplementationOnce(async target => {
      expect(target).toMatchObject({ commit, checkout: `${stagedRoot}/checkout` });
      advertised = '02'.repeat(20);
      return { status: 'rehearsed' };
    });
    expect(await withEidoverseUpgradeTarget('/fixture', run)).toMatchObject({ reason: 'target-changed', targetCommit: commit });
    expect(run).toHaveBeenCalledOnce();
    await expect(lstat(stagedRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
