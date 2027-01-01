import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lstat, mkdtemp, readFile, readlink, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { execFileSync } from '../lib/childProcess.js';
import { materializeGitRepo, SKIP_HEAVY_INTEGRATION } from '../lib/gitTestRepo.js';
import { archivePrunableCheckout, noMountWithin } from './prunableCheckoutRecovery.js';
import { listWorktrees } from './worktree/status.js';
import { repoObservationEnv } from './repoBranchSnapshot.js';

describe.skipIf(SKIP_HEAVY_INTEGRATION)('explicit prunable checkout recovery (real Git)', () => {
  let scratch, repo, archiveRoot;
  const noOwners = async () => [];
  const noProcess = async () => false;
  const noMount = async () => true;
  beforeEach(async () => {
    scratch = await realpath(await mkdtemp(join(tmpdir(), 'portos-prunable-fixture-')));
    repo = join(scratch, 'repo');
    archiveRoot = join(scratch, 'archives');
    await materializeGitRepo(repo, { identity: { email: 'fixture@example.com', name: 'Fixture' } });
  });
  afterEach(async () => { await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  async function broken(name, branch = null, unique = false) {
    const path = join(scratch, name);
    await execGit(['worktree', 'add', ...(branch ? ['-b', branch] : ['--detach']), path, 'main'], repo);
    if (unique) {
      await writeFile(join(path, 'unique.txt'), 'unique detached work');
      await execGit(['add', 'unique.txt'], path);
      await execGit(['commit', '-m', 'detached work'], path);
    }
    const head = (await execGit(['rev-parse', 'HEAD'], path)).stdout.trim();
    await unlink(join(path, '.git'));
    await writeFile(join(path, 'residual.txt'), 'unsaved work');
    return { path: (await listWorktrees(repo)).find(tree => tree.head === head && tree.path.endsWith(name)).path, head, branch, locked: false, lockReason: null };
  }
  const archive = (release, extra = {}) => archivePrunableCheckout({ repoPath: repo, release, inventoryCurrent: async () => true }, {
    archiveRoot, readAgents: noOwners, runtimeIds: async () => new Set(), probe: noProcess, mountedSafe: noMount, ...extra,
  });

  it('preserves detached commit, all residual bytes and original symlink without pruning a sibling', async () => {
    const release = await broken('first', null, true);
    const sibling = await broken('sibling');
    const target = join(scratch, 'outside.txt');
    await writeFile(target, 'outside must remain untouched');
    if (process.platform !== 'win32') await symlink(target, join(release.path, 'ignored-link'));
    const result = await archive(release);
    expect(result).toMatchObject({ ok: true, branchDeleted: false, recoveryRef: `refs/portos/recovered/${release.head}` });
    expect(await readFile(join(result.archiveDir, 'checkout', 'residual.txt'), 'utf8')).toBe('unsaved work');
    expect(await readFile(join(result.archiveDir, 'checkout', 'unique.txt'), 'utf8')).toBe('unique detached work');
    expect(await readFile(join(result.archiveDir, 'git-admin', 'HEAD'), 'utf8')).toContain(release.head);
    expect(JSON.parse(await readFile(join(result.archiveDir, 'manifest.json'), 'utf8'))).toMatchObject({ state: 'retired', head: release.head, recoveryRef: result.recoveryRef });
    if (process.platform !== 'win32') expect(await readlink(join(result.archiveDir, 'checkout', 'ignored-link'))).toBe(target);
    expect(await readFile(target, 'utf8')).toBe('outside must remain untouched');
    expect((await execGit(['rev-parse', result.recoveryRef], repo)).stdout.trim()).toBe(release.head);
    expect((await listWorktrees(repo)).some(tree => tree.path === release.path)).toBe(false);
    expect((await listWorktrees(repo)).some(tree => tree.path === sibling.path && tree.prunable)).toBe(true);
    expect(await readFile(join(sibling.path, 'residual.txt'), 'utf8')).toBe('unsaved work');
    await expect(lstat(release.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps staged-only, merge-stage and reflog-only objects available even after garbage collection', async () => {
    const path = join(scratch, 'object-recovery');
    await execGit(['worktree', 'add', '--detach', path, 'main'], repo);
    const admin = (await execGit(['rev-parse', '--absolute-git-dir'], path)).stdout.trim();
    const head = (await execGit(['rev-parse', 'HEAD'], path)).stdout.trim();
    await writeFile(join(path, 'old.txt'), 'earlier detached commit');
    await execGit(['add', 'old.txt'], path);
    await execGit(['commit', '-m', 'detached reflog-only commit'], path);
    const older = (await execGit(['rev-parse', 'HEAD'], path)).stdout.trim();
    await execGit(['reset', '--hard', head], path);
    await writeFile(join(path, 'staged.txt'), 'staged-only bytes');
    await execGit(['add', 'staged.txt'], path);
    const staged = (await execGit(['rev-parse', ':staged.txt'], path)).stdout.trim();
    await writeFile(join(path, 'staged.txt'), 'newer unstaged bytes');
    const conflicts = [];
    for (let stage = 1; stage <= 3; stage++) {
      const file = join(scratch, `stage-${stage}`);
      await writeFile(file, `merge stage ${stage}`);
      conflicts.push((await execGit(['hash-object', '-w', file], repo)).stdout.trim());
    }
    execFileSync('git', ['-C', path, 'update-index', '--index-info'], {
      input: conflicts.map((oid, index) => `100644 ${oid} ${index + 1}\tconflict.txt\n`).join(''), encoding: 'utf8',
    });
    await unlink(join(path, '.git'));
    const release = { path, head, branch: null, locked: false, lockReason: null };
    const result = await archive(release);
    expect(result).toMatchObject({ ok: true });
    const required = [older, staged, ...conflicts];
    expect(result.recoveryObjectRefs).toEqual(expect.arrayContaining(required.map(oid => `refs/portos/recovery-objects/${oid}`)));
    // Prove the refs, not the original checkout registration/reflog, retain
    // the extra objects. This is a disposable synthetic repository only.
    expect((await execGit(['merge-base', '--is-ancestor', older, head], repo, { ignoreExitCode: true })).exitCode).toBe(1);
    await execGit(['reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all'], repo);
    await execGit(['gc', '--prune=now'], repo);
    expect((await execGit(['show', `${older}:old.txt`], repo)).stdout).toBe('earlier detached commit');
    expect((await execGit(['cat-file', 'blob', staged], repo)).stdout).toBe('staged-only bytes');
    for (const [i, oid] of conflicts.entries()) expect((await execGit(['cat-file', 'blob', oid], repo)).stdout).toBe(`merge stage ${i + 1}`);
    const restoredIndex = (await execGit(['ls-files', '--stage'], repo, { env: { ...repoObservationEnv(), GIT_INDEX_FILE: join(result.archiveDir, 'git-admin', 'index') } })).stdout;
    expect(restoredIndex).toContain(staged);
    conflicts.forEach(oid => expect(restoredIndex).toContain(oid));
    expect(await readFile(join(result.archiveDir, 'checkout', 'staged.txt'), 'utf8')).toBe('newer unstaged bytes');
    expect((await listWorktrees(repo)).some(tree => tree.path === release.path)).toBe(false);
    await expect(lstat(admin)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('pins a staged-only cache-tree object embedded in the archived index', async () => {
    const path = join(scratch, 'cached-tree');
    await execGit(['worktree', 'add', '--detach', path, 'main'], repo);
    const head = (await execGit(['rev-parse', 'HEAD'], path)).stdout.trim();
    await writeFile(join(path, 'staged-tree.txt'), 'staged tree input');
    await execGit(['add', 'staged-tree.txt'], path);
    const tree = (await execGit(['write-tree'], path)).stdout.trim();
    await writeFile(join(path, 'staged-tree.txt'), 'newer unstaged bytes');
    await unlink(join(path, '.git'));
    const result = await archive({ path, head, branch: null, locked: false, lockReason: null });
    expect(result).toMatchObject({ ok: true, recoveryObjectRefs: expect.arrayContaining([`refs/portos/recovery-objects/${tree}`]) });
    await execGit(['reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all'], repo);
    await execGit(['gc', '--prune=now'], repo);
    expect((await execGit(['show', `${tree}:staged-tree.txt`], repo)).stdout).toBe('staged tree input');
  });

  it('holds unreadable or unsupported admin object references instead of retiring the registration', async () => {
    const path = join(scratch, 'malformed-admin');
    await execGit(['worktree', 'add', '--detach', path, 'main'], repo);
    const admin = (await execGit(['rev-parse', '--absolute-git-dir'], path)).stdout.trim();
    const head = (await execGit(['rev-parse', 'HEAD'], path)).stdout.trim();
    await unlink(join(path, '.git'));
    const release = { path, head, branch: null, locked: false, lockReason: null };
    await writeFile(join(admin, 'logs', 'HEAD'), 'unreadable reflog');
    expect(await archive(release)).toMatchObject({ ok: false, reason: 'prunable-admin-objects-unverified' });
    expect((await listWorktrees(repo)).some(tree => tree.path === path && tree.prunable)).toBe(true);
    expect(await lstat(path)).toBeTruthy();
  });

  it('retains the full archive and the untouched registration if recovery is interrupted after the move', async () => {
    const release = await broken('interrupted', null, true);
    const result = await archive(release, { probe: async path => path.includes('/archives/') });
    expect(result).toMatchObject({ ok: false, reason: 'prunable-recovery-incomplete' });
    expect(await readFile(join(result.archiveDir, 'checkout', 'residual.txt'), 'utf8')).toBe('unsaved work');
    expect((await listWorktrees(repo)).some(tree => tree.path === release.path && tree.prunable)).toBe(true);
    expect((await execGit(['rev-parse', `refs/portos/recovered/${release.head}`], repo)).stdout.trim()).toBe(release.head);
    expect(JSON.parse(await readFile(join(result.archiveDir, 'manifest.json'), 'utf8')).state).toBe('archived');
  });

  it('archives only metadata and the detached commit for a verifiably absent directory on a known local parent', async () => {
    const release = await broken('absent', null, true);
    await rm(release.path, { recursive: true });
    expect(await archive(release)).toMatchObject({ ok: false, reason: 'prunable-directory-unverified' });
    expect(await archive({ ...release, directoryPresent: false }, { probe: async path => path === scratch ? null : false })).toMatchObject({ ok: false, reason: 'prunable-directory-absence-unverified' });
    const probe = vi.fn(async path => path === release.path ? null : false);
    const result = await archive({ ...release, directoryPresent: false }, { probe });
    expect(probe.mock.calls.some(([path]) => path === release.path)).toBe(false);
    expect(result).toMatchObject({ ok: true, branchDeleted: false, recoveryRef: `refs/portos/recovered/${release.head}` });
    expect(await readFile(join(result.archiveDir, 'git-admin', 'HEAD'), 'utf8')).toContain(release.head);
    await expect(lstat(join(result.archiveDir, 'checkout'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(join(result.archiveDir, 'manifest.json'), 'utf8'))).toMatchObject({ state: 'retired', directoryPresent: false });
    expect((await listWorktrees(repo)).some(tree => tree.path === release.path)).toBe(false);
    expect((await execGit(['rev-parse', result.recoveryRef], repo)).stdout.trim()).toBe(release.head);
  });

  it('keeps a named feature ref while archiving only the broken registration', async () => {
    const release = await broken('named', 'fix/widget');
    const result = await archive(release);
    expect(result).toMatchObject({ ok: true, branchDeleted: false });
    expect((await execGit(['rev-parse', 'refs/heads/fix/widget'], repo)).stdout.trim()).toBe(release.head);
  });

  it('refuses an active owner, unknown process, mounted subtree or changed head before moving any bytes', async () => {
    const release = await broken('held', null, true);
    expect(await archive(release, { probe: async () => null })).toMatchObject({ ok: false, reason: 'checkout-process-unverified' });
    expect(await archive(release, { mountedSafe: async () => false })).toMatchObject({ ok: false, reason: 'prunable-directory-unverified' });
    expect(await archive({ ...release, head: 'a'.repeat(40) })).toMatchObject({ ok: false, reason: 'prunable-registration-changed' });
    expect(await archive(release, { readAgents: async () => [{ id: 'agent-1', status: 'running', workspacePath: release.path }] })).toMatchObject({ ok: false });
    expect(await archive({ ...release, path: join(scratch, 'missing') })).toMatchObject({ ok: false, reason: 'prunable-directory-unverified' });
    expect(await readFile(join(release.path, 'residual.txt'), 'utf8')).toBe('unsaved work');
  });
});
describe('mount identity checks', () => {
  it('fails closed on unreadable lists and detects a nested mount', async () => {
    expect(await noMountWithin('/fixture/tree', { platform: 'linux', read: vi.fn(async () => '1 0 0:1 / / rw - ext4 /dev/x rw\n2 1 0:2 / /fixture/tree/mount rw - ext4 /dev/y rw\n') })).toBe(false);
    expect(await noMountWithin('/fixture/tree', { platform: 'linux', read: vi.fn(async () => { throw new Error('unavailable'); }) })).toBe(false);
    expect(await noMountWithin('/fixture/tree', { platform: 'darwin', run: vi.fn(async () => ({ stdout: '/dev/fixture on / (apfs, local)\n' })) })).toBe(true);
  });
});
