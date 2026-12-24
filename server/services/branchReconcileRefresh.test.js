import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { materializeGitRepo, SKIP_HEAVY_INTEGRATION } from '../lib/gitTestRepo.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const getApp = vi.hoisted(() => vi.fn());
const owners = vi.hoisted(() => vi.fn(async () => []));
vi.mock('../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-refresh-inventory-'),
}));
vi.mock('./repoCleanupObservation.js', async original => {
  const actual = await original();
  return { ...actual, readCheckoutPathPresence: vi.fn(actual.readCheckoutPathPresence), readLocalBranchPresence: vi.fn(actual.readLocalBranchPresence) };
});
vi.mock('./apps.js', () => ({ getAppById: getApp }));
vi.mock('./cos/cosClaimOwnership.js', () => ({ readClaimOwnershipAgents: owners }));
vi.mock('./agent/agentState.js', () => ({ getActiveAgentIds: () => new Set() }));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: async () => 'UTC' }));
vi.mock('./supersededLedger.js', async importOriginal => ({ ...await importOriginal(), readVerdictLedger: async () => [] }));

import { readCheckoutPathPresence, readLocalBranchPresence } from './repoCleanupObservation.js';
import { PATHS } from '../lib/paths.js';
import { getBranchReconcileOutcome, getBranchReconcileInventory, recordBranchReconcileOutcome } from './branchReconcileOutcome.js';
import { refreshBranchReconcileInventory } from './branchReconcileRefresh.js';

describe.skipIf(SKIP_HEAVY_INTEGRATION)('branch reconciliation inventory refresh (real Git)', () => {
  let scratch;
  let repoPath;
  beforeAll(async () => {
    scratch = realpathSync(await mkdtemp(join(tmpdir(), 'portos-refresh-git-')));
    repoPath = join(scratch, 'repo');
    await mkdir(repoPath);
    await materializeGitRepo(repoPath);
    await execGit(['branch', 'release'], repoPath);
    getApp.mockResolvedValue({ id: 'example', repoPath });
  });
  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true });
    await cleanupTempDataRoots();
  });

  it('replaces stale local and remote inventory without changing Git or dispatching work', async () => {
    const missing = { branch: 'fix/old', path: join(scratch, 'missing'), head: 'a'.repeat(40), locked: false, lockReason: null, reason: 'checkout-retained' };
    await recordBranchReconcileOutcome('example', { status: 'incomplete', remaining: [missing, { branch: 'peer-old', reason: 'remote-branch-held' }] });
    const refs = (await execGit(['show-ref'], repoPath)).stdout;
    await writeFile(join(repoPath, 'private-untracked.txt'), 'preserve this content');
    const result = await refreshBranchReconcileInventory('example');
    expect(result.outcome).toMatchObject({ remaining: [], remoteInventory: { reaped: [], reported: [] }, observedAt: expect.any(String) });
    expect(result.outcome).not.toHaveProperty('retirementObligations');
    expect((await execGit(['show-ref'], repoPath)).stdout).toBe(refs);
    expect(await readFile(join(repoPath, 'private-untracked.txt'), 'utf8')).toBe('preserve this content');
    const schedule = JSON.parse(await readFile(join(PATHS.cos, 'task-schedule.json'), 'utf8'));
    expect(schedule.onDemandRequests || []).toEqual([]);
    expect(schedule.executions['task:branch-reconcile'].perApp.example.lastRun).toBeFalsy();

    await execGit(['branch', 'fix/current'], repoPath);
    const current = await refreshBranchReconcileInventory('example');
    expect(current.outcome.remaining).toEqual(expect.arrayContaining([expect.objectContaining({ branch: 'fix/current', reason: 'cleanup-disabled' })]));
    expect((await execGit(['branch', '--list', 'fix/current'], repoPath)).stdout).toContain('fix/current');
  });

  it('preserves the last scan on unreadable ownership and rejects unknown targets', async () => {
    const before = await getBranchReconcileOutcome('example');
    owners.mockResolvedValueOnce(null);
    await expect(refreshBranchReconcileInventory('example')).rejects.toMatchObject({ status: 503 });
    expect(await getBranchReconcileOutcome('example')).toEqual(before);
    getApp.mockResolvedValueOnce(null);
    await expect(refreshBranchReconcileInventory('missing')).rejects.toMatchObject({ status: 404 });
  });

  it.each(['no prior ref row', 'checkout first', 'ref first'])('prunes vanished checkout rows without merging remote holds or duplicating local refs: %s', async order => {
    const head = (await execGit(['rev-parse', 'HEAD'], repoPath)).stdout.trim();
    await execGit(['branch', '-f', 'fix/survivor', head], repoPath);
    const survivor = { branch: 'fix/survivor', path: join(scratch, 'missing-survivor'), head, locked: true,
      lockReason: 'former lock', checkoutIdentity: 'a'.repeat(64), reason: 'retirement-provenance-unverified' };
    const remote = { branch: survivor.branch, reason: 'remote-branch-held' };
    const branch = { branch: survivor.branch, head, locked: false, lockReason: null, reason: 'cleanup-disabled' };
    const local = order === 'no prior ref row' ? [survivor] : order === 'checkout first' ? [survivor, branch] : [branch, survivor];
    await recordBranchReconcileOutcome('example', { status: 'incomplete', remaining: [remote, ...local,
      { branch: 'fix/vanished', path: join(scratch, 'missing-other'), head, reason: 'retirement-receipt-unverified' }] });
    const current = await getBranchReconcileInventory('example');
    expect(current.remaining).toEqual([remote, { ...branch, reason: order === 'no prior ref row' ? 'branch-cleanup-pending' : branch.reason }]);
    expect((await getBranchReconcileOutcome('example')).remaining).toEqual(current.remaining);
    expect(current.retired || []).toEqual([]);
  });
  it('persists unreadable checkout and branch rows without treating them as missing', async () => {
    const rows = [{ branch: 'fix/unknown-path', path: join(scratch, 'unreadable'), head: 'a'.repeat(40), reason: 'checkout-retained' },
      { branch: 'fix/unknown-ref', head: 'b'.repeat(40), reason: 'branch-held' }];
    await recordBranchReconcileOutcome('example', { status: 'incomplete', remaining: rows });
    readCheckoutPathPresence.mockResolvedValueOnce(null);
    readLocalBranchPresence.mockResolvedValueOnce(null);
    expect((await getBranchReconcileInventory('example')).remaining).toEqual(rows);
    expect((await getBranchReconcileOutcome('example')).remaining).toEqual(rows);
  });

});
