/**
 * "Back up and retire" for a dirty checkout whose uncommitted edits a fresh
 * SUPERSEDED verdict covers (#21425), through real Git: the backup is written
 * before removal, and any change to the tip, the dirt or the verdict since the
 * inventory keeps the checkout. A dirty checkout without a verdict keeps today's
 * refusal.
 */
import { expect, vi } from 'vitest';
// Load the factories before any import below resolves a mocked module.
import { mockBranchCompletionPolicy, mockExecGit, mockPaths, mockTaskScheduleStore, injected } from './_heldCheckoutRecoveryMocks.js';
import { existsSync, writeFileSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { PATHS } from '../lib/paths.js';

vi.mock('../lib/paths.js', async importOriginal => mockPaths(await importOriginal()));
vi.mock('../lib/execGit.js', async importOriginal => mockExecGit(await importOriginal()));
vi.mock('./forgeExecOptions.js', () => ({ resolveForgeExecOptions: async () => ({ env: { ...process.env } }) }));
vi.mock('./branchCompletionPolicy.js', async importOriginal => mockBranchCompletionPolicy(await importOriginal()));
vi.mock('./taskScheduleStore.js', async importOriginal => mockTaskScheduleStore(await importOriginal()));
vi.mock('./forgeAuth.js', async importOriginal => ({ ...await importOriginal(), resolveForgeForRepo: async () => ({ cli: 'gh', env: null }) }));
const probe = vi.hoisted(() => ({ delivered: false }));
vi.mock('./prProbe.js', async importOriginal => ({ ...await importOriginal(),
  isMergedPrHead: async () => false,
  probePrForBranch: async () => ({ readable: true, cli: 'gh',
    prState: probe.delivered ? 'MERGED' : null, prHead: null, prUrl: probe.delivered ? 'https://github.com/example/repo/pull/7' : null }) }));
vi.mock('./mergedPrEvidence.js', () => ({ readMergedPrDelivery: async () => probe.delivered ? { scopeProof: 'ancestor-of-delivered-head' } : null }));
vi.mock('./apps.js', () => ({ getAppById: async (id) => (injected.app?.id === id ? injected.app : null) }));
vi.mock('../lib/processCwdProbe.js', () => ({ createProcessCwdProbe: () => async () => false, probeProcessCwdInside: async () => false, hasProcessCwdInside: async () => false }));

import { describeHeldCheckoutRecovery, it, repo, external, noOwners } from './_heldCheckoutRecoveryFixture.testFixtures.js';
const { retireInventoriedCheckout } = await import('./heldCheckoutRecovery.js');
const { recordBranchReconcileOutcome, getBranchReconcileOutcome } = await import('./branchReconcileOutcome.js');
const { recordVerdict } = await import('./supersededLedger.js');
const { worktreeDirtyPaths } = await import('./branchReconcile/retireCheckouts.js');
const { SUPERSEDED_BACKUP_DIR } = await import('./supersededCheckoutBackup.js');

const git = async (args, cwd) => (await execGit(args, cwd)).stdout.trim();
// The temp data root outlives one case, so cases compare counts, not existence.
const backupCount = async () => (await readdir(join(PATHS.cos, SUPERSEDED_BACKUP_DIR, 'app-1')).catch(() => [])).length;

/** A claim-style checkout with one commit, uncommitted edits and a verdict at its tip. */
async function supersededCheckout(name, { verdict = true } = {}) {
  const branch = `claim/${name}`;
  const path = join(external, name);
  await execGit(['worktree', 'add', '-b', branch, path, 'main'], repo);
  await writeFile(join(path, 'feature.txt'), 'committed\n');
  await execGit(['add', 'feature.txt'], path);
  await execGit(['commit', '-m', `feat: ${name}`], path);
  await writeFile(join(path, 'initial.txt'), 'tracked edit\n');
  await writeFile(join(path, 'untracked.txt'), 'untracked work\n');
  await writeFile(join(repo, 'replacement.txt'), 'landed under another name\n');
  await execGit(['add', 'replacement.txt'], repo);
  await execGit(['commit', '-m', 'feat: replacement'], repo);
  const replacedBy = await git(['rev-parse', 'HEAD'], repo);
  const [gitPath, head] = [await git(['rev-parse', '--show-toplevel'], path), await git(['rev-parse', 'HEAD'], path)];
  if (verdict) {
    await recordVerdict({ branch, repoPath: repo, verdict: 'SUPERSEDED', tip: head, dirtyPaths: await worktreeDirtyPaths(gitPath),
      collisionPaths: [], replacedBy: [replacedBy], replacedByNote: 'replacement.txt landed on main' });
  }
  const release = { path: gitPath, head, branch, locked: false, lockReason: null };
  await recordBranchReconcileOutcome('app-1', { status: 'incomplete', remaining: [{ ...release, reason: 'worktree-dirty', delivery: 'superseded' }] });
  return { path: gitPath, release, replacedBy };
}
const retireSuperseded = (release, opts = {}) => retireInventoriedCheckout({ appId: 'app-1', release, superseded: true }, { readAgents: noOwners, ...opts });
const branchExists = async branch => (await execGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repo, { ignoreExitCode: true })).exitCode === 0;

describeHeldCheckoutRecovery(() => {
  it('writes a restorable backup, then removes the checkout and branch', async () => {
    const { path, release } = await supersededCheckout('backup-ok');
    const result = await retireSuperseded(release);
    expect(result).toMatchObject({ ok: true, branchDeleted: true });
    expect(existsSync(path)).toBe(false);
    expect(await branchExists(release.branch)).toBe(false);
    // The deleted branch's commits stay reachable for the documented restore.
    expect(await git(['rev-parse', `refs/portos/superseded/${release.head}`], repo)).toBe(release.head);
    const manifest = JSON.parse(await readFile(join(result.archiveDir, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ branch: release.branch, head: release.head, verdict: { replacedByNote: 'replacement.txt landed on main' } });
    expect(await readFile(join(result.archiveDir, 'untracked', 'untracked.txt'), 'utf8')).toBe('untracked work\n');
    // Restore: the patch applies to a fresh checkout of the saved head.
    const restored = join(external, 'restored');
    await execGit(['worktree', 'add', '--detach', restored, release.head], repo);
    await execGit(['apply', join(result.archiveDir, 'tracked.patch')], restored);
    expect(await readFile(join(restored, 'initial.txt'), 'utf8')).toBe('tracked edit\n');
    const outcome = await getBranchReconcileOutcome('app-1');
    expect(outcome.retired[0]).toMatchObject({ path, archiveDir: result.archiveDir, branchDeleted: true });
  });

  it('requires forge delivery before automatically backing up or removing a superseded worktree', async () => {
    const { path, release } = await supersededCheckout('automatic-shipment');
    const before = await backupCount();
    expect(await retireSuperseded(release, { requireShipped: true })).toEqual({ ok: false, reason: 'superseded-delivery-unverified' });
    expect(existsSync(path)).toBe(true);
    expect(await backupCount()).toBe(before);
    probe.delivered = true;
    try {
      expect(await retireSuperseded(release, { requireShipped: true })).toMatchObject({ ok: true, branchDeleted: true });
      expect(existsSync(path)).toBe(false);
      expect(await backupCount()).toBe(before + 1);
    } finally { probe.delivered = false; }
  });

  it('keeps a dirty checkout without a verdict and writes no backup', async () => {
    const { path, release } = await supersededCheckout('no-verdict', { verdict: false });
    const before = await backupCount();
    expect(await retireSuperseded(release)).toEqual({ ok: false, reason: 'superseded-verdict-invalid' });
    expect(existsSync(path)).toBe(true);
    expect(await backupCount()).toBe(before);
    // Today's refusal for the ordinary action is unchanged.
    expect(await retireInventoriedCheckout({ appId: 'app-1', release }, { readAgents: noOwners })).toMatchObject({ ok: false });
    expect(existsSync(path)).toBe(true);
  });

  it('keeps the checkout when its dirt changed after the verdict was recorded', async () => {
    const { path, release } = await supersededCheckout('dirt-changed');
    await writeFile(join(path, 'late.txt'), 'new work the verdict never saw\n');
    expect(await retireSuperseded(release)).toEqual({ ok: false, reason: 'superseded-verdict-invalid' });
    expect(existsSync(join(path, 'late.txt'))).toBe(true);
    expect(await branchExists(release.branch)).toBe(true);
  });

  it('keeps the checkout when its tip moved since the inventory', async () => {
    const { path, release } = await supersededCheckout('tip-moved');
    await execGit(['commit', '--allow-empty', '-m', 'later'], path);
    expect(await retireSuperseded(release)).toEqual({ ok: false, reason: 'checkout-head-changed' });
    expect(existsSync(path)).toBe(true);
  });

  it('keeps the checkout when the verdict is no longer in the inventory row it names', async () => {
    const { path, release } = await supersededCheckout('not-inventoried');
    expect(await retireSuperseded({ ...release, head: 'f'.repeat(40) })).toEqual({ ok: false, reason: 'release-not-in-inventory' });
    expect(existsSync(path)).toBe(true);
  });

  it('keeps the checkout when files change between the backup and the removal', async () => {
    const { path, release } = await supersededCheckout('changed-after-backup');
    const before = await backupCount();
    // The first untracked listing feeds the backup, the second is removal's recheck.
    let listings = 0;
    injected.onOtherFiles = stdout => {
      if (++listings !== 2) return stdout;
      writeFileSync(join(path, 'after-backup.txt'), 'written after the backup\n');
      return `${stdout}after-backup.txt\0`;
    };
    const result = await retireSuperseded(release);
    expect(result).toEqual({ ok: false, reason: 'worktree-changed-since-backup' });
    expect(existsSync(join(path, 'after-backup.txt'))).toBe(true);
    expect(await branchExists(release.branch)).toBe(true);
    expect(await backupCount()).toBe(before + 1);
  });

  it('never unlocks a locked superseded checkout', async () => {
    const { path, release } = await supersededCheckout('locked');
    await execGit(['worktree', 'lock', '--reason', 'owner', path], repo);
    const locked = { ...release, locked: true, lockReason: 'owner' };
    await recordBranchReconcileOutcome('app-1', { status: 'incomplete', remaining: [{ ...locked, reason: 'worktree-dirty', delivery: 'superseded' }] });
    expect(await retireSuperseded(locked)).toEqual({ ok: false, reason: 'worktree-locked' });
    expect(existsSync(path)).toBe(true);
  });
});
