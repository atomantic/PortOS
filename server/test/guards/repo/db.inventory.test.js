/**
 * Inventory guard for the DB-backed suites: every test that gates on
 * checkHealth()+dbReady must be in the db-config include set. The separate
 * db.guards.test.js covers db.js's test-runner write guards.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, openSync, readSync, closeSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWorktreeGit } from '../../../../lib/gitWorktree.js';
import { resolveDbTestFiles } from '../../../../scripts/lib/dbTestFiles.js';
import { REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const SKIP_DIRS = new Set(['node_modules', 'slashdo', 'coverage', '.git']);
const INVENTORY_SUITE = 'server/test/guards/repo/db.inventory.test.js';

function collectTests(root, dir, files) {
  let entries;
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectTests(root, `${dir}/${entry.name}`, files);
    } else if (entry.name.endsWith('.test.js') && entry.name !== 'db.guards.test.js') {
      const file = `${dir}/${entry.name}`;
      if (file !== INVENTORY_SUITE) files.push(file);
    }
  }
}

function isDbBacked(path, header) {
  const fd = openSync(path, 'r');
  try {
    const bytes = header.subarray(0, readSync(fd, header, 0, header.length, 0));
    // Only candidates containing the ASCII marker need to be decoded.
    if (!bytes.includes('checkHealth')) return false;
    const head = bytes.toString('utf8');
    return /\bcheckHealth\b/.test(head) && /\b(dbReady|requireDbOrSkip)\b/.test(head);
  } finally {
    closeSync(fd);
  }
}

function unconfiguredDbSuites(root) {
  const files = [];
  // Walk the two runner roots directly so new suites are visible even when
  // ignored by Git. Prune dependency and generated directories before descent.
  collectTests(root, 'server', files);
  collectTests(root, 'scripts', files);
  const covered = new Set(resolveDbTestFiles(files));
  // The gate is in the suite header. Reuse one bounded buffer across candidates.
  const header = Buffer.alloc(8192);
  return files.filter((file) => !covered.has(file) && isDbBacked(join(root, file), header));
}

describe('DB-backed test files are covered by vitest.config.db.js', () => {
  it('every checkHealth+dbReady suite is in the db-config include set', () => {
    const offenders = unconfiguredDbSuites(REPO_ROOT);
    expect(
      offenders,
      `These DB-backed suites use checkHealth()+dbReady but are missing from ` +
        `the DB run. Rename each file to end in .db.test.js:\n  ${offenders.join('\n  ')}`,
    ).toEqual([]);
  });

  it('detects new DB-backed suites and honors the runner-specific include patterns', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-db-inventory-'));
    try {
      mkdirSync(join(root, 'server', 'node_modules'), { recursive: true });
      mkdirSync(join(root, 'scripts'));
      const gate = 'const dbReady = await checkHealth();';
      readWorktreeGit(root, ['init', '-q']);
      writeFileSync(join(root, '.gitignore'), 'server/missed.test.js\n');
      writeFileSync(join(root, 'server/missed.test.js'), gate);
      writeFileSync(join(root, 'server/db.test.js'), gate);
      writeFileSync(join(root, 'scripts/valid.db.test.js'), gate);
      writeFileSync(join(root, 'scripts/db.test.js'), 'await requireDbOrSkip(checkHealth);');
      writeFileSync(join(root, 'server/mock.test.js'), 'const mockcheckHealth = dbReady;');
      writeFileSync(join(root, 'server/node_modules/skip.test.js'), gate);

      expect(unconfiguredDbSuites(root)).toEqual(['server/missed.test.js', 'scripts/db.test.js']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
