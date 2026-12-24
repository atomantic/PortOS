import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

import { readWorktreeGit } from '../../../../lib/gitWorktree.js';
import { PINNED_DB_IMAGE, PINNED_DB_MAJOR, readPinnedDbImage } from '../../../../scripts/lib/dbImage.js';
import { createGuardCorpus, guardCorpus, readText, REPO_ROOT as ROOT } from '../../../../scripts/lib/guardCorpus.js';

const PINNED = /^pgvector\/pgvector:pg\d+@sha256:[0-9a-f]{64}$/;

const runFile = promisify(execFile);

async function digestHolders(root, digest, corpus = createGuardCorpus(root)) {
  const options = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true };
  // The shared macOS pregate slot bounds concurrent repository guard runs.
  // Give its Git scan a small thread budget without increasing the budget of
  // ordinary standalone or hosted runs.
  const grepThreads = process.env.PORTOS_PREGATE_REPO_GUARD_SLOT === '1' ? 4 : 1;
  // Search tracked worktree bytes, including binary files, without text
  // conversion or recursion into submodules.
  const { stdout, stderr } = await runFile('git', [
    'grep', '-a', '-F', '-l', '-z', '--no-color', '--no-textconv',
    '--no-recurse-submodules', `--threads=${grepThreads}`, '-e', digest, '--',
  ], { ...options, cwd: root, timeout: 30_000 }).catch((error) => {
    if (error.code === 1 && !error.stderr) return { stdout: '', stderr: '' };
    throw error;
  });
  if (stderr) throw new Error(`Git digest scan reported: ${stderr.trim()}`);
  const holders = new Set(stdout.split('\0').filter(Boolean));

  // Git grep skips indexed symlinks and skip-worktree entries. It also
  // skips symlinks on disk even when the index still records a regular file.
  // Use actual worktree types to keep those file targets in the scan.
  const entries = readWorktreeGit(root, ['ls-files', '-t', '--stage', '-z'], options);
  const needle = Buffer.from(digest);
  for (const entry of entries.split('\0')) {
    if (!entry) continue;
    const path = entry.slice(entry.indexOf('\t') + 1);
    const stats = corpus.lstat(path);
    const isLink = stats?.isSymbolicLink();
    const indexedRegular = entry.startsWith('H 100');
    if (indexedRegular && !isLink) continue;
    const absolute = join(root, path);
    const fileStats = isLink ? statSync(absolute, { throwIfNoEntry: false }) : stats;
    if (fileStats?.isFile() && readFileSync(absolute).includes(needle)) holders.add(path);
  }
  return [...holders].sort();
}

// Regression caught: a tag-only database image makes installs at the same
// revision provision different PostgreSQL/pgvector contents depending on pull
// date. Digest changes must be explicit dependency-update PRs.
describe('database image is pinned to a manifest digest', () => {
  const compose = readText(join(ROOT, 'docker-compose.yml'));
  const ci = readText(join(ROOT, '.github/workflows/ci.yml'));

  it('docker-compose.yml references every pgvector image by tag@digest', () => {
    const refs = [...compose.matchAll(/^\s*image:\s*(pgvector\/\S+)\s*$/gm)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(ref).toMatch(PINNED);
    expect(PINNED_DB_IMAGE).toBe(refs[0]);
  });

  // Regression caught: Dependabot's docker-compose ecosystem edits only
  // docker-compose.yml, so any second literal copy fails every bump PR.
  it('the digest literal appears in no tracked file but docker-compose.yml', async () => {
    expect(await digestHolders(ROOT, PINNED_DB_IMAGE.split('@')[1], guardCorpus())).toEqual(['docker-compose.yml']);
  });

  it('finds the literal in tracked text and binary worktree contents', async () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-db-digest-'));
    try {
      const digest = 'sha256:' + 'a'.repeat(64);
      readWorktreeGit(root, ['init', '-q']);
      writeFileSync(join(root, '-copy.txt'), 'old value');
      writeFileSync(join(root, 'copy.bin'), Buffer.from(`\0${digest}\0`));
      writeFileSync(join(root, 'missing.txt'), digest);
      writeFileSync(join(root, 'sparse.txt'), 'old value');
      readWorktreeGit(root, ['add', '--', '-copy.txt', 'copy.bin', 'missing.txt', 'sparse.txt']);
      readWorktreeGit(root, ['update-index', '--skip-worktree', 'sparse.txt']);
      writeFileSync(join(root, '-copy.txt'), digest);
      writeFileSync(join(root, 'sparse.txt'), digest);
      writeFileSync(join(root, 'untracked.txt'), digest);
      unlinkSync(join(root, 'missing.txt'));

      expect(await digestHolders(root, digest)).toEqual(['-copy.txt', 'copy.bin', 'sparse.txt']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('finds the literal through tracked symlinks to untracked files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-db-digest-links-'));
    try {
      const digest = 'sha256:' + 'b'.repeat(64);
      readWorktreeGit(root, ['init', '-q']);
      readWorktreeGit(root, ['config', 'core.symlinks', 'true']);
      writeFileSync(join(root, 'target.txt'), digest);
      symlinkSync('target.txt', join(root, 'tracked-link'));
      symlinkSync('missing.txt', join(root, 'dangling-link'));
      writeFileSync(join(root, 'replaced-file'), 'old value');
      readWorktreeGit(root, ['add', '--', 'tracked-link', 'dangling-link', 'replaced-file']);
      unlinkSync(join(root, 'replaced-file'));
      symlinkSync('target.txt', join(root, 'replaced-file'));

      expect(await digestHolders(root, digest)).toEqual(['replaced-file', 'tracked-link']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Regression caught: a dependency refresh that moves the tag to a new major
  // leaves every existing Docker volume unable to start.
  it(`the pin stays on the PostgreSQL ${PINNED_DB_MAJOR} line its volumes were created with`, () => {
    expect(Number(PINNED_DB_IMAGE.match(/:pg(\d+)@/)[1])).toBe(PINNED_DB_MAJOR);
  });

  it('the CI DB service takes its image from the impact job, which prints the compose pin', () => {
    expect(ci).toMatch(/services:\n\s+postgres:\n\s+image: \$\{\{ needs\.impact\.outputs\.db_image \}\}\n/);
    expect(ci).toContain('db_image: ${{ steps.db-image.outputs.image }}');
    expect(execFileSync('node', [join(ROOT, 'scripts/lib/dbImage.js')], { encoding: 'utf8' }).trim()).toBe(PINNED_DB_IMAGE);
  });

  it('readPinnedDbImage follows a changed digest and refuses a compose file with no pgvector image', () => {
    const bumped = `pgvector/pgvector:pg17@sha256:${'a'.repeat(64)}`;
    expect(readPinnedDbImage(compose.replace(PINNED_DB_IMAGE, bumped))).toBe(bumped);
    expect(() => readPinnedDbImage('services: {}')).toThrow(/no pgvector/);
  });
});

it('runs the selected live pg_dump restore without a memo or availability skip', () => {
  const workflow = readText(join(ROOT, '.github/workflows/ci.yml'));
  expect(workflow).toMatch(/name: Restore a real pg_dump into a scratch database\n\s+if: fromJSON\(needs\.impact\.outputs\.plan\)\.db_live_restore\n\s+timeout-minutes: \d+\n\s+env:\n\s+PORTOS_DB_RESTORE_LIVE: '1'\n\s+PGMODE: native\n\s+run: cd server && npx --no-install vitest run --configLoader native services\/backupDatabaseDump\.restore\.live\.test\.js\n/);
});
