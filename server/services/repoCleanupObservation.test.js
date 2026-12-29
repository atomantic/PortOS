import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execGit } from '../lib/execGit.js';
import { reconcileInventoryRows } from './branchReconcileInventoryPrune.js';
import { materializeGitRepo } from '../lib/gitTestRepo.js';
import { readLocalBranchPresence, readCheckoutPathPresence } from './repoCleanupObservation.js';

vi.mock('../lib/execGit.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, execGit: vi.fn(actual.execGit) };
});

describe('exact local branch absence accounting', () => {
  let root;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'portos-ref-observation-'));
    await materializeGitRepo(root, { identity: { name: 'Test', email: 'test@example.com' } });
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  it('recognizes a broken leaf symlink as occupied rather than removed', async () => {
    const link = join(root, 'vanished-checkout');
    await symlink(join(root, 'missing-target'), link, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await readCheckoutPathPresence(link)).toBe(true);
    expect(await readCheckoutPathPresence(join(root, 'absent'))).toBe(false);
  });

  it('distinguishes occupied, absent and malformed loose references without repairing them', async () => {
    expect(await readLocalBranchPresence(root, 'main')).toBe(true);
    expect(await readLocalBranchPresence(root, 'claim/absent')).toBe(false);
    await mkdir(join(root, '.git', 'refs', 'heads', 'claim'), { recursive: true });
    await writeFile(join(root, '.git', 'refs', 'heads', 'claim', 'absent'), 'invalid occupied ref\n');
    expect(await readLocalBranchPresence(root, 'claim/absent')).toBe(null);
  });
  it('keeps a corrupt packed-refs file unknown rather than proving absence', async () => {
    await writeFile(join(root, '.git', 'packed-refs'), Buffer.from(`^${'a'.repeat(40)}\n`));
    expect(await readLocalBranchPresence(root, 'claim/absent')).toBe(null);
  });

  it('refuses unknown repository errors as absence proof', async () => {
    expect(await readLocalBranchPresence(join(root, 'missing'), 'claim/absent')).toBe(null);
    expect(await readLocalBranchPresence(root, '../bad')).toBe(null);
  });
});

describe('batched local inventory observation (real Git)', () => {
  let root;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'portos-ref-inventory-'));
    await materializeGitRepo(root);
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3 }); });

  const gitCommands = () => execGit.mock.calls.map(([args]) => args[0]);
  const held = branch => ({ branch, head: 'a'.repeat(40), reason: 'branch-held' });
  const checkout = (branch, path) => ({ ...held(branch), path, locked: true, lockReason: 'checkout lock', reason: 'checkout-retained' });

  it('uses two Git calls for many rows while preserving ordering and checkout semantics', async () => {
    const linked = join(root, 'linked');
    await execGit(['worktree', 'add', '--detach', linked], root);
    await execGit(['branch', 'claim/branch-only'], root);
    await execGit(['pack-refs', '--all'], root);
    await execGit(['branch', 'claim/survivor'], root);
    const head = (await execGit(['rev-parse', 'HEAD'], root)).stdout.trim();

    const present = checkout('main', linked);
    const branchOnly = held('claim/branch-only');
    const remote = { branch: 'claim/survivor', reason: 'remote-branch-held' };
    const vanished = Array.from({ length: 24 }, (_, i) => checkout(`gone/${i}`, join(root, `gone-${i}`)));
    execGit.mockClear();

    expect(await reconcileInventoryRows(linked, [
      present, ...vanished, checkout('claim/survivor', join(root, 'old-checkout')),
      checkout('claim/survivor', join(root, 'other-checkout')), remote, branchOnly,
    ])).toEqual([
      present, { branch: 'claim/survivor', head, locked: false, lockReason: null, reason: 'branch-cleanup-pending' },
      remote, { ...branchOnly, head },
    ]);
    expect(gitCommands()).toEqual(['for-each-ref', 'rev-parse']);
  });

  it('skips Git when no row needs a branch check', async () => {
    const present = checkout('main', root);
    const remote = { branch: 'claim/remote', reason: 'remote-branch-held' };
    execGit.mockClear();
    expect(await reconcileInventoryRows(root, [present, remote, { path: join(root, 'gone') }])).toEqual([present, remote]);
    expect(execGit).not.toHaveBeenCalled();
  });

  it.each(['broken ref', 'dangling symlink', 'directory'])('keeps a row occupied by a %s', async kind => {
    const directory = join(root, '.git', 'refs', 'heads', 'claim');
    const looseRef = join(directory, 'occupied');
    await mkdir(directory);
    if (kind === 'broken ref') await writeFile(looseRef, 'invalid occupied ref\n');
    else if (kind === 'dangling symlink') await symlink(join(root, 'missing-target'), looseRef, process.platform === 'win32' ? 'junction' : 'file');
    else await mkdir(looseRef);
    const row = held('claim/occupied');
    execGit.mockClear();

    expect(await reconcileInventoryRows(root, [row])).toEqual([row]);
    expect(gitCommands()).toContain('show-ref');
  });

  it('falls back for every observed branch when Git warns about a broken ref', async () => {
    await writeFile(join(root, '.git', 'refs', 'heads', 'broken'), 'invalid occupied ref\n');
    const row = held('main');
    const head = (await execGit(['rev-parse', 'HEAD'], root)).stdout.trim();
    execGit.mockClear();

    expect(await reconcileInventoryRows(root, [row])).toEqual([{ ...row, head }]);
    expect(gitCommands()).toEqual(['for-each-ref', 'rev-parse', 'check-ref-format', 'show-ref', 'rev-parse']);
  });

  it('attempts a failed listing only once and keeps rows with unreadable refs', async () => {
    await writeFile(join(root, '.git', 'packed-refs'), `^${'a'.repeat(40)}\n`);
    const rows = [held('claim/gone'), held('claim/also-gone')];
    execGit.mockClear();

    expect(await reconcileInventoryRows(root, rows)).toEqual(rows);
    expect(gitCommands().filter(cmd => cmd === 'for-each-ref')).toHaveLength(1);
    expect(gitCommands().filter(cmd => cmd === 'show-ref')).toHaveLength(rows.length);
  });

  it('keeps unsafe refs even when their loose paths have no entries', async () => {
    const invalidRefs = ['claim//invalid', 'claim/.hidden', 'claim.lock/nested'];
    const rows = ['../bad', '-unsafe', ...invalidRefs].map(held);
    execGit.mockClear();

    expect(await reconcileInventoryRows(root, rows)).toEqual(rows);
    expect(gitCommands()).toEqual(['for-each-ref', 'rev-parse', ...invalidRefs.map(() => 'check-ref-format')]);
  });
});
