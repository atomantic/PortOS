import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createWorkingTreeHasher } from './pregateTreeStability.js';

import { usePregateFixture } from './pregateTestFixtures.js';

describe('working tree snapshots', () => {
  it('hashes the working tree — modified, deleted, untracked, not ignored — exactly as a commit of it would', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-pregate-tree-'));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    try {
      git('init', '-q');
      git('config', 'core.hooksPath', join(root, 'empty-hooks'));
      git('config', 'user.name', 'Example Contributor');
      git('config', 'user.email', 'contributor@example.com');
      git('config', 'commit.gpgsign', 'false');
      writeFileSync(join(root, '.gitignore'), '/.cache/\n*.log\n');
      writeFileSync(join(root, 'kept.txt'), 'kept\n');
      writeFileSync(join(root, 'edited.txt'), 'before\n');
      writeFileSync(join(root, 'removed.txt'), 'gone\n');
      git('add', '--all');
      git('commit', '-qm', 'base');
      const committedTree = git('rev-parse', 'HEAD^{tree}');

      writeFileSync(join(root, 'edited.txt'), 'after\n');
      rmSync(join(root, 'removed.txt'));
      mkdirSync(join(root, 'nested'));
      writeFileSync(join(root, 'nested', 'added.txt'), 'new\n');
      writeFileSync(join(root, 'noise.log'), 'ignored\n');
      mkdirSync(join(root, '.cache'));
      writeFileSync(join(root, '.cache', 'report.json'), '{}');
      const indexBefore = readFileSync(join(root, '.git', 'index'));
      const statusBefore = git('status', '--porcelain=v1', '--untracked-files=all');

      const hashWorkingTree = createWorkingTreeHasher(root);
      const hash = hashWorkingTree();

      expect(hash).not.toBe(committedTree);
      expect(readFileSync(join(root, '.git', 'index'))).toEqual(indexBefore);
      expect(git('status', '--porcelain=v1', '--untracked-files=all')).toBe(statusBefore);
      expect(hashWorkingTree()).toBe(hash);

      git('add', '--all');
      git('commit', '-qm', 'validated state');
      expect(git('rev-parse', 'HEAD^{tree}')).toBe(hash);
      expect(git('ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual(['.gitignore', 'edited.txt', 'kept.txt', 'nested/added.txt']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A same-size edit whose stat data matches the index entry is caught only by
  // Git's racy-clean check against the index file's own mtime, which a plain
  // copy of the index resets to "now".
  it('hashes a racily clean same-size edit as its current content', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-pregate-racy-'));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    try {
      git('init', '-q');
      git('config', 'core.hooksPath', join(root, 'empty-hooks'));
      git('config', 'user.name', 'Example Contributor');
      git('config', 'user.email', 'contributor@example.com');
      git('config', 'commit.gpgsign', 'false');
      // Compare only size and whole-second mtime, so the edit is stat-identical.
      git('config', 'core.checkStat', 'minimal');
      git('config', 'core.trustctime', 'false');
      const past = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
      writeFileSync(join(root, 'value.js'), 'export const value = 1;\n');
      utimesSync(join(root, 'value.js'), past, past);
      git('add', '--all');
      git('commit', '-qm', 'base');
      utimesSync(join(root, '.git', 'index'), past, past);
      writeFileSync(join(root, 'value.js'), 'export const value = 2;\n');
      utimesSync(join(root, 'value.js'), past, past);

      const tree = createWorkingTreeHasher(root)();

      expect(git('rev-parse', `${tree}:value.js`)).toBe(git('hash-object', 'value.js'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('CLI tree stability', () => {
  const fixture = usePregateFixture();
  const { write, prepareGuardFixture } = fixture;

  it.each([0, 1, 21])('verifies tree stability after every stage has run (%i added files)', (added) => {
    prepareGuardFixture();
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    write('server/lib/removed.js', 'export {};\n');
    if (added) write('.cache/mutate', String(added));
    const trace = join(fixture.root, '.cache/git-trace.jsonl');
    const result = spawnSync(process.execPath, ['scripts/pregate.js', '--base', fixture.base, '--full', '--skip-build', '--skip-browser', '--skip-db'], {
      cwd: fixture.root, encoding: 'utf8',
      env: { ...process.env, PATH: `${join(fixture.scratch, 'fake-bin')}${delimiter}${process.env.PATH}`, GIT_TRACE2_EVENT: trace },
    });
    expect(result.status, result.stderr).toBe(added ? 1 : 0);
    const snapshotDiffs = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(({ event, argv }) => event === 'start' && argv.includes('diff-tree') && !argv.includes('--stdin'));
    expect(snapshotDiffs).toHaveLength(added ? 1 : 0);
    if (added) {
      expect(result.stderr).toContain('The working tree changed while pregate ran');
      expect(result.stdout).not.toContain('Pregate passed');
      const paths = result.stderr.match(/^ {2}[ADM]\t.+$/gm);
      expect(paths).toHaveLength(Math.min(added + 2, 20));
      expect(paths).toContain('  M\tserver/lib/helper.js');
      expect(paths).toContain('  A\tserver/lib/new-00.js');
      if (added === 1) expect(paths).toContain('  D\tserver/lib/removed.js');
      else expect(result.stderr).toContain('\n  and 3 more\n');
    } else {
      expect(result.stdout).toContain('Pregate passed');
    }
    const events = readFileSync(join(fixture.root, '.cache/events'), 'utf8').trim().split('\n');
    expect(events.indexOf('catalog')).toBeLessThan(events.indexOf('lint'));
    expect(events.at(-1)).toBe('smoke');
    expect(events).toContain('{"broad":true}');
    expect(result.stdout).toContain('boot smoke passed');
  });

  it.each([false, true])('fails validation when a dirty file changes during focused selection (hash error: %s)', (hashError) => {
    prepareGuardFixture();
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    const preload = `
      import fsPromises from 'node:fs/promises';
      import childProcess from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const original = fsPromises.readFile;
      const execFileSync = childProcess.execFileSync;
      let edited = false;
      childProcess.execFileSync = (file, args, ...options) => {
        if (${hashError} && edited && file === 'git' && args[0] === 'add' && args[1] === '-A') {
          throw new Error('fixture cannot hash the final tree');
        }
        return execFileSync(file, args, ...options);
      };
      fsPromises.readFile = (path, ...args) => {
        if (!edited && path.endsWith('socketEventInventory.test.js')) {
          writeFileSync('server/lib/helper.js', '// Helper.\\nexport const helper = 2;\\n');
          edited = true;
        }
        return original(path, ...args);
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--base', fixture.base, '--tests',
    ], { cwd: fixture.root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(hashError ? 2 : 1);
    if (hashError) {
      expect(result.stderr).toContain('❌ Cannot verify working tree stability: fixture cannot hash the final tree\n');
      expect(result.stderr).not.toMatch(/^ {2}[ADM]\t/m);
    } else {
      expect(result.stderr).toContain('The working tree changed while pregate ran');
      expect(result.stderr).toContain('  M\tserver/lib/helper.js');
    }
    expect(result.stdout).toContain('server tests passed');
    expect(result.stdout).not.toContain('Pregate passed');
  });
});
