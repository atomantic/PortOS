/** Explicit local recovery of one broken Git-linked checkout.
 * This is not a merge decision. Preserve the whole residual directory, Git's
 * administrative metadata and its commit before clearing only that registration.
 */
import { cp, lstat, mkdir, mkdtemp, open, readFile, readlink, readdir, realpath, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from '../lib/childProcess.js';
import { execGit } from '../lib/execGit.js';
import { PATHS, atomicWrite } from '../lib/fileUtils.js';
import { readGitCommonDirectory } from '../lib/gitRepositoryIdentity.js';
import { isPathAtOrInsideDir, sameCheckoutPath, canonicalizePath } from '../lib/pathContainment.js';
import { claimCheckoutOwnerReason } from '../lib/claimContinuation.js';
import { probeProcessCwdInside } from '../lib/processCwdProbe.js';
import { PROTECTED_BRANCHES } from '../lib/gitArgs.js';
import { runningCheckoutRefusal } from '../lib/git/runningCheckoutGuard.js';
import { buildActiveOwnerIds, resolveLiveOwnerReason } from './branchRetirementDecision.js';
import { readClaimOwnershipAgents, withClaimOwnershipLock } from './cos/cosClaimOwnership.js';
import { queueWorktreeCreate } from './worktree/mutationQueue.js';
import { listWorktrees } from './worktree/status.js';
import { preservePrunableHead, preservePrunableAdminObjects } from './prunableRecoveryObjects.js';

const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const refuse = (reason, archiveDir) => ({ ok: false, reason, ...(archiveDir && { archiveDir }) });
const branchOf = tree => tree.branch?.replace(/^refs\/heads\//, '') ?? null;
const knownRecoveryRoots = (repo, source) => [PATHS.worktrees, join(repo, '.claude', 'worktrees'),
  join(homedir(), '.codex', 'worktrees'), join(homedir(), '.gemini', 'antigravity', 'worktrees'),
  join(homedir(), '.gemini', 'antigravity-cli', 'worktrees'), tmpdir(), '/tmp']
  .filter(Boolean).map(canonicalizePath).filter(root => root !== source && isPathAtOrInsideDir(root, source));
const missing = path => lstat(path).then(() => false, error => error.code === 'ENOENT');
const plainDirectory = path => lstat(path).then(stat => stat.isDirectory() && !stat.isSymbolicLink() ? stat : null, () => null);
const smallFile = async path => {
  const info = await lstat(path).catch(() => null);
  return info?.isFile() && !info.isSymbolicLink() && info.size <= 8192 ? readFile(path, 'utf8').catch(() => null) : null;
};
const match = (tree, release) => tree?.prunable && !tree.bare && !tree.locked && release.locked === false
  && (release.lockReason ?? null) === null && tree.head === release.head && branchOf(tree) === (release.branch ?? null)
  && tree.path === release.path;

/** Refuse unknown/mounted paths rather than moving an absent external volume or
 * a nested mount. Symlinked entries are not traversed by the directory rename. */
export async function noMountWithin(source, { platform = process.platform, run = promisify(execFile), read = readFile } = {}) {
  let paths;
  try {
    if (platform === 'linux') {
      const content = await read('/proc/self/mountinfo', 'utf8');
      paths = content.trim().split('\n').map(line => line.split(' ')[4]);
    } else if (platform === 'darwin') {
      const { stdout } = await run('/sbin/mount', [], { timeout: 5000, maxBuffer: 1024 * 1024 });
      paths = stdout.trim().split('\n').map(line => line.match(/ on (.+) \([^\n]*\)$/)?.[1]);
    } else return false;
    if (!paths.length || paths.some(path => !path || !isAbsolute(path))) return false;
    for (const path of paths) {
      const decoded = path.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
      // realpath can fail for an inaccessible mount; its literal location
      // remains a reason to hold if it is inside the selected directory.
      const physical = await realpath(decoded).catch(() => decoded);
      if (isPathAtOrInsideDir(source, decoded) || isPathAtOrInsideDir(source, physical)) return false;
    }
    return true;
  } catch { return false; }
}

/** Read exactly one admin entry whose gitdir pointer names the missing .git
 * file and whose HEAD still agrees with the selected Git registration. */
async function inspectRegistration(repoPath, release, common) {
  const trees = await listWorktrees(repoPath).catch(() => null);
  if (!trees?.length || trees.filter(tree => sameCheckoutPath(tree.path, release.path)).length !== 1
    || !trees.slice(1).some(tree => match(tree, release))) return null;
  const dir = await plainDirectory(join(common, 'worktrees'));
  if (!dir) return null;
  const entries = await readdir(join(common, 'worktrees'), { withFileTypes: true }).catch(() => null);
  if (!entries) return null;
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const admin = join(common, 'worktrees', entry.name);
    const gitdir = (await smallFile(join(admin, 'gitdir')))?.trim();
    if (!gitdir || !isAbsolute(gitdir) || resolve(gitdir) !== resolve(join(release.path, '.git'))) continue;
    const head = (await smallFile(join(admin, 'HEAD')))?.trim();
    const commonPointer = (await smallFile(join(admin, 'commondir')))?.trim();
    if (!head || !commonPointer || await realpath(resolve(admin, commonPointer)).catch(() => null) !== common
      || (release.branch ? head !== `ref: refs/heads/${release.branch}` : head !== release.head)) return null;
    if (await lstat(join(admin, 'locked')).then(() => true, err => err.code !== 'ENOENT')) return null;
    candidates.push(admin);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

// The live admin index/reflog may contain work not represented by HEAD.
// A changed file, unreadable admin metadata, symlink substitution or a size
// beyond the bounded local snapshot keeps the registration rather than deleting it.
async function adminFingerprint(root) {
  const hash = createHash('sha256');
  let count = 0;
  let bytes = 0;
  const visit = async (dir, rel) => {
    for (const name of (await readdir(dir)).sort()) {
      if (++count > 8192) throw new Error('admin-too-large');
      const full = join(dir, name);
      const key = rel ? `${rel}/${name}` : name;
      const info = await lstat(full);
      if (info.isSymbolicLink()) hash.update(JSON.stringify([key, 'link', await readlink(full)]));
      else if (info.isDirectory()) {
        hash.update(JSON.stringify([key, 'dir']));
        await visit(full, key);
      } else if (info.isFile()) {
        bytes += info.size;
        if (bytes > 128 * 1024 * 1024) throw new Error('admin-too-large');
        const file = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        try {
          const before = await file.stat();
          if (!before.isFile() || before.ino !== info.ino || before.dev !== info.dev || before.size !== info.size) throw new Error('admin-changed');
          const content = Buffer.alloc(before.size);
          for (let offset = 0; offset < content.length;) {
            const { bytesRead } = await file.read(content, offset, content.length - offset, offset);
            if (!bytesRead) throw new Error('admin-changed');
            offset += bytesRead;
          }
          const after = await file.stat();
          if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) throw new Error('admin-changed');
          hash.update(JSON.stringify([key, 'file', createHash('sha256').update(content).digest('hex')]));
        } finally { await file.close(); }
      } else throw new Error('admin-unsupported-entry');
    }
  };
  try { await visit(root, ''); return hash.digest('hex'); } catch { return null; }
}

async function checkoutOwner(repoPath, release, readAgents, runtimeIds, probe, processPath = release.path) {
  const agents = await readAgents().catch(() => null);
  if (!Array.isArray(agents)) return 'claim-ownership-unreadable';
  const claim = claimCheckoutOwnerReason({ branchName: release.branch || 'HEAD', holderPath: release.path, sourceWorkspace: repoPath, agents });
  if (claim) return claim;
  const ids = buildActiveOwnerIds(await runtimeIds(), agents);
  if (!(ids instanceof Set)) return 'claim-ownership-unreadable';
  const live = resolveLiveOwnerReason({ branch: release.branch, path: release.path, locked: false, activeAgentIds: ids });
  if (live) return live;
  return await probe(processPath, { requireComplete: true }) === false ? null : 'checkout-process-unverified';
}


export async function archivePrunableCheckout({ repoPath, release, inventoryCurrent }, {
  archiveRoot = join(PATHS.cos, 'held-checkout-archives'),
  readAgents = readClaimOwnershipAgents,
  runtimeIds = async () => new Set((await import('./agent/agentState.js')).getActiveAgentIds()),
  probe = probeProcessCwdInside, mountedSafe = noMountWithin,
} = {}) {
  if (!release?.path || !isAbsolute(release.path) || !SHA.test(release.head || '') || release.locked
    || PROTECTED_BRANCHES.includes(release.branch) || runningCheckoutRefusal(repoPath)) return refuse('prunable-release-unverified');
  // Claim registration and worktree creation cannot race the two retirement
  // steps. Nothing in this flow grants authority to publish or delete a branch.
  return withClaimOwnershipLock(() => queueWorktreeCreate(repoPath, async () => {
    if (release.branch) {
      const { getDefaultBranch } = await import('./git/status.js');
      const defaultBranch = await getDefaultBranch(repoPath, { allowRemote: false, strict: true }).catch(() => null);
      if (!defaultBranch || release.branch === defaultBranch) return refuse('protected-branch');
    }
    const common = await readGitCommonDirectory(repoPath);
    const repo = await realpath(repoPath).catch(() => null);
    const expectedPresent = release.directoryPresent !== false;
    const info = await plainDirectory(release.path);
    const physicalParent = await realpath(dirname(release.path)).catch(() => null);
    const parent = physicalParent && await plainDirectory(physicalParent);
    const source = expectedPresent ? await realpath(release.path).catch(() => null) : physicalParent && join(physicalParent, basename(release.path));
    if (!common || !repo || !source || !parent || (expectedPresent ? !info || info.dev !== parent.dev : !await missing(release.path))
      || isPathAtOrInsideDir(source, repo) || isPathAtOrInsideDir(source, common)
      || isPathAtOrInsideDir(common, source) || !await missing(join(source, '.git'))
      || !await mountedSafe(source)) return refuse('prunable-directory-unverified');
    const knownRoots = knownRecoveryRoots(repo, source);
    if (!knownRoots.length) return refuse('prunable-directory-unverified');
    // A missing path alone is not evidence: its physical parent and a known
    // local root must exist on the same device, and neither a mount nor a
    // process may occupy the parent. An absent offline volume remains held.
    if (!expectedPresent) {
      let sameDeviceRoot = false;
      for (const root of knownRoots) if ((await plainDirectory(root))?.dev === parent.dev && await mountedSafe(root)) sameDeviceRoot = true;
      if (!sameDeviceRoot || !await mountedSafe(physicalParent) || await probe(physicalParent, { requireComplete: true }) !== false) return refuse('prunable-directory-absence-unverified');
    }
    const sourceCurrent = async present => {
      const liveParent = await plainDirectory(physicalParent);
      if (!liveParent || liveParent.dev !== parent.dev || liveParent.ino !== parent.ino
        || await realpath(dirname(release.path)).catch(() => null) !== physicalParent || !await mountedSafe(source)) return false;
      if (!present) return await missing(release.path) && (expectedPresent || (await mountedSafe(physicalParent) && await probe(physicalParent, { requireComplete: true }) === false));
      const live = await plainDirectory(source);
      return Boolean(live && live.dev === info.dev && live.ino === info.ino
        && await realpath(release.path).catch(() => null) === source && await missing(join(source, '.git')));
    };
    const admin = await inspectRegistration(repoPath, release, common);
    if (!admin || !await mountedSafe(admin) || !await inventoryCurrent()) return refuse('prunable-registration-changed');
    const owner = await checkoutOwner(repoPath, release, readAgents, runtimeIds, probe, expectedPresent ? source : physicalParent);
    if (owner) return refuse(owner);
    const recoveryRef = await preservePrunableHead(repoPath, release.head);
    if (!recoveryRef) return refuse('recovery-ref-failed');

    let archiveDir;
    let moved = false;
    let retired = false;
    let recoveryObjectRefs = [];
    const manifest = () => ({ version: 1, repoPath, checkoutPath: release.path, head: release.head,
      branch: release.branch ?? null, recoveryRef, recoveryObjectRefs, adminPath: admin,
      directoryPresent: expectedPresent, state: retired ? 'retired' : moved ? 'archived' : 'prepared' });
    try {
      const expectedRoot = canonicalizePath(archiveRoot);
      if (isPathAtOrInsideDir(source, expectedRoot) || isPathAtOrInsideDir(expectedRoot, source)
        || isPathAtOrInsideDir(common, expectedRoot)) return refuse('prunable-archive-unavailable');
      await mkdir(archiveRoot, { recursive: true, mode: 0o700 });
      const root = await realpath(archiveRoot);
      const rootInfo = await plainDirectory(archiveRoot);
      if (!rootInfo || rootInfo.dev !== parent.dev || isPathAtOrInsideDir(source, root)
        || isPathAtOrInsideDir(root, source) || isPathAtOrInsideDir(common, root)) return refuse('prunable-archive-unavailable');
      archiveDir = await mkdtemp(join(root, 'prunable-'));
      // Preserve administrative state (index, reflog, HEAD, config) before Git
      // clears it. Links are copied as links; the checkout itself is moved,
      // not recursively copied or traversed, and cannot cross filesystems.
      const adminHash = await adminFingerprint(admin);
      if (!adminHash) return refuse('prunable-admin-unverified', archiveDir);
      const retained = await preservePrunableAdminObjects(repoPath, admin, release.head);
      if (!retained) return refuse('prunable-admin-objects-unverified', archiveDir);
      recoveryObjectRefs = retained;
      await cp(admin, join(archiveDir, 'git-admin'), { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false });
      if (await adminFingerprint(join(archiveDir, 'git-admin')) !== adminHash) return refuse('prunable-admin-changed', archiveDir);
      await atomicWrite(join(archiveDir, 'manifest.json'), manifest());
      if (!await sourceCurrent(expectedPresent) || await inspectRegistration(repoPath, release, common) !== admin
        || !await inventoryCurrent()) return refuse('prunable-registration-changed', archiveDir);
      const latestOwner = await checkoutOwner(repoPath, release, readAgents, runtimeIds, probe, expectedPresent ? source : physicalParent);
      if (latestOwner) return refuse(latestOwner, archiveDir);
      if (expectedPresent) {
        await rename(source, join(archiveDir, 'checkout'));
        moved = true;
        const archived = await plainDirectory(join(archiveDir, 'checkout'));
        if (!archived || archived.dev !== info.dev || archived.ino !== info.ino) throw new Error('prunable-directory-changed');
        await atomicWrite(join(archiveDir, 'manifest.json'), manifest());
      }
      // The original directory is gone only because its entire content now
      // resides in the archive. Git can remove this precise stale registration
      // without force; never invoke worktree prune (which affects siblings).
      if (!await sourceCurrent(false) || await inspectRegistration(repoPath, release, common) !== admin
        || !await inventoryCurrent(moved)) throw new Error('prunable-registration-changed');
      const stillOwned = await checkoutOwner(repoPath, release, readAgents, runtimeIds, probe, moved ? join(archiveDir, 'checkout') : physicalParent);
      if (stillOwned || (expectedPresent && await probe(join(archiveDir, 'checkout'), { requireComplete: true }) !== false)) throw new Error(stillOwned || 'checkout-process-unverified');
      if (!await mountedSafe(admin) || await adminFingerprint(admin) !== adminHash || await probe(admin, { requireComplete: true }) !== false) throw new Error('prunable-admin-changed');
      if (!await sourceCurrent(false) || await inspectRegistration(repoPath, release, common) !== admin || !await inventoryCurrent(moved)) throw new Error('prunable-registration-changed');
      const removed = await execGit(['worktree', 'remove', release.path], repoPath, { ignoreExitCode: true }).catch(() => null);
      if (removed?.exitCode !== 0) throw new Error('prunable-registration-remove-failed');
      const remaining = await listWorktrees(repoPath).catch(() => null);
      if (!remaining || remaining.some(tree => sameCheckoutPath(tree.path, release.path))) throw new Error('prunable-registration-unverified');
      retired = true;
      await atomicWrite(join(archiveDir, 'manifest.json'), manifest()).catch(() => null);
      return { ok: true, branchDeleted: false, archiveDir, recoveryRef, recoveryObjectRefs };
    } catch {
      // A partial recovery retains the archive, commit and manifest. Do not
      // rename back: another process may recreate the original path at any
      // instant, and POSIX rename can replace an empty directory.
      return refuse('prunable-recovery-incomplete', archiveDir);
    }
  })).catch(() => refuse('prunable-recovery-unavailable'));
}

export async function archiveInventoriedPrunableCheckout({ appId, release }, opts = {}) {
  const [{ getAppById }, outcomes] = await Promise.all([import('./apps.js'), import('./branchReconcileOutcome.js')]);
  const app = await getAppById(appId);
  if (!app?.repoPath) return refuse('app-not-found');
  if (release.branch && app.contributionMode === 'upstream') {
    const { readContributionRuntimeBranches } = await import('./upstreamContributionFollowUp.js');
    const runtime = await readContributionRuntimeBranches(app.repoPath).catch(() => null);
    if (!runtime || runtime.includes(release.branch)) return refuse('protected-branch');
  }
  const inventoryCurrent = async (moved = false) => {
    const current = await getAppById(appId);
    if (current?.repoPath !== app.repoPath || current.contributionMode !== app.contributionMode) return false;
    const { readPendingMergeBranches } = await import('./reconcileOwnership.js');
    const pending = await readPendingMergeBranches(current).catch(() => null);
    if (pending === null || (release.branch ? pending?.has(release.branch) : pending?.size > 0)) return false;
    return (await outcomes.getBranchReconcileOutcome(appId))?.remaining?.some(row => row.reason === 'worktree-prunable'
      && row.path === release.path && row.head === release.head && (row.branch ?? null) === (release.branch ?? null)
      && row.locked === release.locked && (row.lockReason ?? null) === (release.lockReason ?? null)
      && (moved || Boolean(row.checkoutMissing) === !release.directoryPresent)) === true;
  };
  // Only the persisted inventory observation authorizes presence. If a read
  // merely annotated a newly missing directory, require a fresh inventory
  // refresh before accepting that different operator confirmation.
  if (!await inventoryCurrent()) return refuse('release-not-in-inventory');
  const result = await archivePrunableCheckout({ repoPath: app.repoPath, release, inventoryCurrent }, opts);
  if (result.ok) await outcomes.recordHeldCheckoutRetirement(appId, {
    path: release.path, branch: release.branch ?? null, head: release.head, branchDeleted: false,
    checkoutOnly: true, archiveDir: result.archiveDir, recoveryRef: result.recoveryRef,
  });
  return result;
}
