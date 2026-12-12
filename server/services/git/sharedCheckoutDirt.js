// Recover ordinary working files whose exact contents and Git modes already exist in a fetched fast-forward.
import { chmodSync, lstatSync, realpathSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { execGit } from '../../lib/execGit.js';
import { toLiteralPathspec } from '../../lib/gitArgs.js';
import { gitResultError } from './checkoutMutation.js';
import { getStatus } from './status.js';

function stamp(path) {
  try {
    if (realpathSync.native(path) !== path) return null;
    const info = lstatSync(path, { bigint: true });
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

function unchanged(before, after) {
  return after && before.dev === after.dev && before.ino === after.ino && before.mode === after.mode
    && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

async function treeBlob(root, head, path) {
  const { stdout } = await execGit(['ls-tree', '-z', '--full-tree', head, '--', toLiteralPathspec(path)], root);
  const [id] = stdout.split('\t', 1);
  const entry = /^(100644|100755) blob ([a-f0-9]+)$/.exec(id);
  // Paths can contain tabs. Match the complete record suffix without parsing the name.
  if (entry && stdout === `${id}\t${path}\0`) return { mode: entry[1], hash: entry[2] };
  return null;
}

async function repairFile(root, file, localHead, remoteHead) {
  const { path, status } = file;
  if (status !== 'modified' && status !== 'untracked') return;
  const absolute = resolve(root, path);
  // Replacement characters can be an invalid UTF-8 filename rendered lossy by Git output decoding.
  if (path.includes('\uFFFD') || relative(root, absolute).split(sep).join('/') !== path) return;
  const before = stamp(absolute);
  if (!before) return;

  const remote = await treeBlob(root, remoteHead, path);
  const mode = before.mode & 0o100n ? '100755' : '100644';
  if (!remote || remote.mode !== mode) return;
  const { stdout, exitCode } = await execGit(['hash-object', '--no-filters', '--', path], root, { ignoreExitCode: true });
  if (exitCode !== 0 || stdout.trim() !== remote.hash) return;

  let temp;
  try {
    if (status === 'modified') {
      const local = await treeBlob(root, localHead, path);
      if (!local || (local.hash === remote.hash && local.mode === remote.mode)) return;
      const staged = await execGit(['checkout-index', '--temp', '-z', '--', path], root, { ignoreExitCode: true });
      const tempName = /^\.merge_file_[\w]+(?=\t)/.exec(staged.stdout)?.[0];
      if (!tempName) return;
      temp = resolve(root, tempName);
      if (staged.exitCode !== 0 || staged.stdout !== `${tempName}\t${path}\0` || !stamp(temp)) return;
      const permissions = Number(before.mode & 0o777n);
      const restorePermissions = local.mode === '100755' ? permissions | ((permissions & 0o444) >> 2) : permissions & ~0o111;
      chmodSync(temp, restorePermissions);
    }

    const latest = await getStatus(root, { paths: [toLiteralPathspec(path)], expandUntracked: true });
    if (latest.files.length !== 1 || latest.files[0].path !== path || latest.files[0].status !== status) return;
    // Recheck after all async Git work and keep the final check and atomic replacement adjacent.
    if (!unchanged(before, stamp(absolute))) return;
    if (temp) renameSync(temp, absolute);
    else unlinkSync(absolute);
  } finally {
    if (temp) rmSync(temp, { force: true });
  }
}

async function recoverRemoteMatchingDirt(dir, files, localHead, remoteHead) {
  const { stdout } = await execGit(['rev-parse', '--show-toplevel'], dir);
  const root = realpathSync.native(stdout.replace(/\r?\n$/, ''));
  for (const file of files) {
    await repairFile(root, file, localHead, remoteHead);
  }
}

function dirtyPullSkip(branch, behind, status) {
  return { success: true, branch, conflict: false, error: null, skipped: 'dirty-working-tree', behind, dirtyPaths: status.files.map(file => file.path) };
}

export async function prepareSharedCheckoutDirt(dir, branch, localHead, remoteHead) {
  const status = await getStatus(dir);
  if (status.clean) return { recovered: false };

  const { stdout } = await execGit(['rev-list', '--left-right', '--count', `${localHead}...${remoteHead}`], dir);
  const [ahead, behind] = stdout.trim().split(/\s+/).map(Number);
  if (ahead !== 0 || behind === 0) return { skip: dirtyPullSkip(branch, behind, status) };

  const { files } = await getStatus(dir, { expandUntracked: true });
  await recoverRemoteMatchingDirt(dir, files, localHead, remoteHead);
  const latest = await getStatus(dir, { expandUntracked: true });
  if (!latest.clean) return { skip: dirtyPullSkip(branch, behind, latest) };
  return { recovered: true, behind };
}

export async function reportSharedCheckoutMergeFailure(dir, branch, behind, mergeResult) {
  // A known descendant cannot require a rebase, even if a new edit blocks the fast-forward.
  const status = await getStatus(dir, { expandUntracked: true });
  if (!status.clean) return dirtyPullSkip(branch, behind, status);
  return { success: false, branch, conflict: false, error: gitResultError(mergeResult, 'Fast-forward merge failed.') };
}
