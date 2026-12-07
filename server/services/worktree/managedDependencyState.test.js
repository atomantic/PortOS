import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { dependencyCheckGuidance, readManagedDependencyState } from './managedDependencyState.js';
import { linkWorktreeDependencies } from './dependencies.js';
import { formatClaimDependencyStatus } from '../claimDependencyLock.js';
import { installManagedPackages } from './installManagedPackages.js';
import { withDependencyAdmission } from './managedDependencyAdmission.js';
import { readClaimOwnershipAgents } from '../cos/cosClaimOwnershipState.js';

vi.mock('../cos/cosClaimOwnershipState.js', () => ({ readClaimOwnershipAgents: vi.fn() }));

let repo;
let app;
const lock = (manager, version, receipt) => manager === 'pnpm' ? `lockfileVersion: '9.0'\nversion: ${version}\n` :
  JSON.stringify({ packages: { ...(receipt ? {} : { '': {} }), 'node_modules/example': { version } } });
async function fixture(dir, manager, version, receipt = false) {
  const file = manager === 'pnpm'
    ? (receipt ? 'node_modules/.pnpm/lock.yaml' : 'pnpm-lock.yaml')
    : (receipt ? 'node_modules/.package-lock.json' : 'package-lock.json');
  await mkdir(dirname(join(dir, file)), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{}');
  await writeFile(join(dir, file), lock(manager, version, receipt));
}

beforeEach(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), 'portos-dependency-test-')));
  app = { id: 'example', repoPath: repo };
  readClaimOwnershipAgents.mockResolvedValue([]);
});
afterEach(async () => { await rm(repo, { recursive: true, force: true }); });

describe('managed package state', () => {
  it.each(['pnpm', 'npm'])('checks independent %s packages and invalidates cached receipts', async manager => {
    expect(await readManagedDependencyState(app)).toEqual([]);
    const child = join(repo, 'client');
    for (const dir of [repo, child]) await fixture(dir, manager, '2');
    const read = () => readManagedDependencyState(app);
    expect((await read()).map(row => row.status)).toEqual(['absent', 'absent']);
    for (const dir of [repo, child]) await fixture(dir, manager, '1', true);
    expect((await read()).map(row => row.status)).toEqual(['stale', 'stale']);
    await fixture(repo, manager, '2', true);
    expect(dependencyCheckGuidance(await read())).toMatch(/"client".*detached worktree.*checks you could not run/);
    const target = join(repo, '.fixture-worktree');
    for (const dir of [target, join(target, 'client')]) await fixture(dir, manager, '2');
    const outcomes = await linkWorktreeDependencies(repo, target, { verifyRootLockfile: true });
    expect(await realpath(join(target, 'node_modules'))).toBe(join(repo, 'node_modules'));
    await expect(lstat(join(target, 'client/node_modules'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(formatClaimDependencyStatus(outcomes)).toContain(manager === 'pnpm' ? 'pnpm install --frozen-lockfile' : 'npm ci');
    expect(formatClaimDependencyStatus(outcomes)).toContain('client');
    await fixture(child, manager, '2', true);
    const current = await read();
    expect(current.map(row => row.status)).toEqual(['matching', 'matching']);
    expect(current.every(row => Number.isFinite(Date.parse(row.receiptAt)))).toBe(true);
    expect(dependencyCheckGuidance(current)).toBe('');
    await linkWorktreeDependencies(repo, target, { verifyRootLockfile: true });
    expect(await realpath(join(target, 'client/node_modules'))).toBe(join(child, 'node_modules'));
    expect(await readManagedDependencyState({ ...app, id: 'portos-default' })).toEqual([]);
  });

  it('keeps linked module directories out of managed installs', async () => {
    const target = join(repo, '.external-modules');
    await fixture(repo, 'npm', '1');
    await mkdir(target);
    await symlink(target, join(repo, 'node_modules'), 'junction');
    expect((await readManagedDependencyState(app))[0].status).toBe('unverified');
    const run = vi.fn();
    await expect(installManagedPackages(app, vi.fn(), run)).rejects.toThrow(/local dependency/);
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses active agents and concurrent launches, then streams each frozen install', async () => {
    await fixture(repo, 'npm', '1');
    await fixture(join(repo, 'client'), 'pnpm', '1');
    const emit = vi.fn();
    const run = vi.fn(async (manager, _args, dir) => fixture(dir, manager, '1', true));
    const install = () => installManagedPackages(app, emit, run);
    readClaimOwnershipAgents.mockResolvedValueOnce([{ status: 'running', metadata: { workspacePath: repo } }]);
    await expect(install()).rejects.toThrow('active agent');
    await withDependencyAdmission(repo, false, () => expect(install()).rejects.toThrow('busy'));
    expect(run).not.toHaveBeenCalled();
    await expect(install()).resolves.toMatchObject({ success: true });
    expect(run.mock.calls).toEqual([['npm', ['ci'], repo], ['pnpm', ['install', '--frozen-lockfile'], join(repo, 'client')]]);
    expect(emit.mock.calls.map(call => call[1])).toEqual(['running', 'done', 'running', 'done']);
    expect((await readManagedDependencyState(app)).map(row => row.status)).toEqual(['matching', 'matching']);
  });

  it('refuses active worktree agents referencing the checkout via sourceWorkspace', async () => {
    await fixture(repo, 'npm', '1');
    const worktreePath = join(repo, '.fixture-worktree');
    const run = vi.fn();
    for (const agent of [
      { status: 'running', metadata: { workspacePath: worktreePath, sourceWorkspace: repo } },
      { status: 'running', workspacePath: worktreePath, sourceWorkspace: repo },
      { status: 'running', workspacePath: repo },
    ]) {
      readClaimOwnershipAgents.mockResolvedValueOnce([agent]);
      await expect(installManagedPackages(app, vi.fn(), run)).rejects.toThrow('active agent');
    }
    expect(run).not.toHaveBeenCalled();
  });
});
