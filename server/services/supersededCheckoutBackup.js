/**
 * Restorable backup of a dirty checkout whose uncommitted edits a SUPERSEDED
 * verdict covers, taken just before a person's explicit "Back up and retire"
 * (#21425). The tracked diff (staged and unstaged, binary-safe) and every
 * untracked, non-ignored file are copied; git-ignored files are regenerable and
 * go with the checkout. Automatic cleanup never calls this: only a click
 * discards a working copy.
 *
 * `fingerprint` hashes exactly what was captured, so removal can prove the
 * checkout still holds nothing the backup does not.
 */

import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { PATHS, atomicWrite } from '../lib/fileUtils.js';

export const SUPERSEDED_BACKUP_DIR = 'superseded-checkout-backups';
// A checkout whose unaccounted-for work exceeds this stays in place instead.
export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;

const sha256 = data => createHash('sha256').update(data).digest('hex');

/**
 * Read what a checkout holds beyond its HEAD commit.
 * @returns {Promise<{ ok: true, patch: Buffer, files: { rel: string, kind: 'file'|'symlink', target?: string, hash: string, size: number }[], fingerprint: string } | { ok: false, reason: string }>}
 */
export async function readCheckoutSnapshot(checkoutPath) {
  const [diff, others] = await Promise.all([
    execGit(['diff', 'HEAD', '--binary', '--no-ext-diff'], checkoutPath, { bufferOutput: true, maxBuffer: MAX_BACKUP_BYTES }).catch(() => null),
    execGit(['ls-files', '--others', '--exclude-standard', '-z'], checkoutPath, { maxBuffer: 16 * 1024 * 1024 }).catch(() => null),
  ]);
  if (!diff || !others) return { ok: false, reason: 'backup-unreadable' };
  const patch = Buffer.from(diff.stdout);
  let total = patch.length;
  const files = [];
  for (const rel of others.stdout.split('\0').filter(Boolean)) {
    const info = await lstat(join(checkoutPath, rel)).catch(() => null);
    if (!info) return { ok: false, reason: 'backup-unreadable' };
    if (info.isSymbolicLink()) {
      const target = await readlink(join(checkoutPath, rel)).catch(() => null);
      if (target === null) return { ok: false, reason: 'backup-unreadable' };
      files.push({ rel, kind: 'symlink', target, hash: sha256(target), size: 0 });
    } else if (info.isFile()) {
      total += info.size;
      if (total > MAX_BACKUP_BYTES) return { ok: false, reason: 'backup-too-large' };
      const hash = await readFile(join(checkoutPath, rel)).then(sha256, () => null);
      if (hash === null) return { ok: false, reason: 'backup-unreadable' };
      files.push({ rel, kind: 'file', hash, size: info.size });
    } else {
      return { ok: false, reason: 'backup-unsupported-entry' };
    }
  }
  const fingerprint = sha256(JSON.stringify([sha256(patch), files.map(({ rel, kind, hash }) => [rel, kind, hash])]));
  return { ok: true, patch, files, fingerprint };
}

/**
 * Write the backup and its manifest. The manifest lands last, so a directory
 * without one is an incomplete backup and never evidence of preservation.
 * @returns {Promise<{ archiveDir: string }>}
 */
export async function writeCheckoutBackup(snapshot, { appId, branch, head, path, verdict }, { now = new Date() } = {}) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const archiveDir = join(PATHS.cos, SUPERSEDED_BACKUP_DIR, String(appId).replace(/[^A-Za-z0-9._-]/g, '_'), `${head.slice(0, 12)}-${stamp}`);
  await mkdir(join(archiveDir, 'untracked'), { recursive: true });
  await writeFile(join(archiveDir, 'tracked.patch'), snapshot.patch);
  for (const file of snapshot.files) {
    const dest = join(archiveDir, 'untracked', file.rel);
    await mkdir(dirname(dest), { recursive: true });
    if (file.kind === 'file') await copyFile(join(path, file.rel), dest);
  }
  await atomicWrite(join(archiveDir, 'manifest.json'), {
    version: 1, createdAt: now.toISOString(), appId, branch, head, checkoutPath: path,
    verdict: { replacedBy: verdict.replacedBy, replacedByNote: verdict.replacedByNote ?? null, was: verdict.was ?? null },
    fingerprint: snapshot.fingerprint,
    // Symlinks cannot be stored portably as copies; their targets are recorded.
    untracked: snapshot.files.map(({ rel, kind, target, hash }) => ({ rel, kind, hash, ...(kind === 'symlink' && { target }) })),
    restore: `git worktree add --detach <dir> ${head} && git -C <dir> apply <archiveDir>/tracked.patch && cp -R <archiveDir>/untracked/. <dir>/`,
  });
  return { archiveDir };
}
