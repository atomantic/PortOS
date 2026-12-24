import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, existsSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { collectPregateInputs } from './pregateGitState.js';

import { REPO_ROOT, usePregateFixture } from './pregateTestFixtures.js';

describe('pregate worktree and dependency checks', () => {
  const fixture = usePregateFixture();
  const { trackedPath, clean, git, write, run, prepareWindowsInventory } = fixture;

  // Exercise the real branch and working-tree inventory before stage dispatch.
  // Pregate can provision fresh links (#16802) without repairing the source install.
  it.each(['matching', 'stale', 'stale-with-lock-edit', 'stale-with-manifest-edit',
    'missing-package', 'unreadable-package', 'dangling', 'missing-link', 'unlinked'])(
    'checks %s linked dependencies read-only before executing stages', (state) => {
      // The server lockfile selects the native Windows job.
      prepareWindowsInventory();
      const lock = version => JSON.stringify({ packages: {
        '': {}, 'node_modules/express': { version },
        'node_modules/optional-platform-package': { version: '1.0.0', optional: true },
      } });
      write('server/package-lock.json', lock('5.3.0'));
      // The linker only visits workspaces that have a manifest.
      write('server/package.json', '{}');
      git('add', 'server/package.json', 'server/package-lock.json');
      git('commit', '-qm', 'commit workspace dependency baseline');
      fixture.base = git('rev-parse', 'HEAD');

      const worktree = join(fixture.scratch, 'linked-worktree');
      git('worktree', 'add', '--detach', worktree, fixture.base);
      fixture.root = worktree;
      for (const workspace of ['', 'client', 'server']) mkdirSync(join(fixture.root, workspace, 'node_modules'), { recursive: true });
      const shared = join(fixture.scratch, 'primary', 'server', 'node_modules');
      const autoLinks = ['missing-link', 'unlinked'].includes(state);
      const stale = state.startsWith('stale');
      // The sandbox copies only pregate's builtin-only entrypoints, so the
      // linker entrypoint delegates to the real worktreeManager module.
      write('scripts/link-worktree-deps.js', `import { linkWorktreeDependencies } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'server/services/worktreeManager.js')).href)};
await linkWorktreeDependencies(process.argv[2], process.argv[3]);\n`);
      const installed = join(shared, 'express', 'package.json');
      const modules = join(fixture.root, 'server', 'node_modules');
      mkdirSync(dirname(installed), { recursive: true });
      writeFileSync(installed, state === 'unreadable-package' ? '{broken' : JSON.stringify({ version: stale ? '5.2.1' : '5.3.0' }));
      if (state === 'missing-package') rmSync(installed);
      mkdirSync(join(fixture.scratch, 'source'));
      const sourceReceipt = join(fixture.scratch, 'source', 'deps-hashes.json');
      writeFileSync(sourceReceipt, '{"server":"legacy"}');
      writeFileSync(join(shared, '.package-lock.json'), '{"packages":{"node_modules/express":{"version":"5.3.0"}}}');
      const sourceSnapshot = () => Object.fromEntries([installed, join(shared, '.package-lock.json'), sourceReceipt]
        .map(path => [path, existsSync(path) ? readFileSync(path, 'utf8') : null]));
      const before = sourceSnapshot();
      const fakeBin = join(fixture.scratch, 'fake-bin');
      mkdirSync(fakeBin);
      writeFileSync(join(fakeBin, 'npm'), '#!/usr/bin/env node\nrequire("fs").writeFileSync("unexpected-npm", "called");', { mode: 0o755 });
      writeFileSync(join(fakeBin, 'npm.cmd'), '@node "%~dp0npm" %*\r\n');
      rmSync(modules, { recursive: true });
      const target = state === 'dangling' ? join(fixture.scratch, 'absent-deps') : shared;
      if (state === 'unlinked') mkdirSync(join(modules, '.cache'), { recursive: true });
      else if (state !== 'missing-link') symlinkSync(target, modules, process.platform === 'win32' ? 'junction' : 'dir');
      if (state === 'stale-with-lock-edit') {
        write('server/package-lock.json', lock('5.3.1'));
        git('add', 'server/package-lock.json');
        git('commit', '-qm', 'change server lockfile');
      }
      if (state === 'stale-with-manifest-edit') write('server/package.json', '{"dependencies":{"express":"^5.3.0"}}');
      const focusedTest = 'server/lib/bufferedSpawn.test.js';
      write(focusedTest, '// Changed test fixture\n');
      // Changing scripts selects full lint. Record each stage independently.
      for (const name of ['run-ci-lint.js', 'run-actionlint.js', 'run-shellcheck.js', 'run-ruff.js', 'run-ci-tests.js', 'ensure-deps.js']) {
        write(`scripts/${name}`, `import { mkdirSync, appendFileSync } from 'fs';
          mkdirSync('.cache', { recursive: true });
          appendFileSync('.cache/stages', '${name}\\n');
          if (process.env.CI_TEST_MODE) console.log('fixture-tests', process.env.CI_TEST_MODE, process.env.CI_TEST_FILES);`);
      }
      const result = run('--tests');
      const stagesPath = join(fixture.root, '.cache/stages');
      if (state === 'matching' || state === 'stale' || autoLinks) {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.includes('Linked worktree dependencies from the primary checkout')).toBe(autoLinks);
        const stages = readFileSync(stagesPath, 'utf8').trim().split('\n');
        expect(stages).toContain('run-ci-lint.js');
        expect(stages).toContain('run-ci-tests.js');
        expect(stages).not.toContain('ensure-deps.js');
        if (stale) {
          expect(result.stdout).toContain('Linked dependency version drift; continuing');
          expect(result.stdout).toContain('expected 5.3.0, installed 5.2.1');
          expect(result.stdout).not.toContain('Dependency consistency preflight passed');
          expect(result.stdout).toMatch(/^fixture-tests files .*$/m);
          expect(result.stdout).toContain(focusedTest);
          expect(result.stdout).toContain('server tests passed');
        } else {
          expect(result.stdout).toContain('Dependency consistency preflight passed');
        }
      } else {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Dependency consistency preflight failed');
        const needsLink = state === 'dangling';
        expect(result.stderr).toContain('server (linked node_modules)');
        if (needsLink) expect(result.stderr).toContain('Re-link with: node scripts/link-worktree-deps.js');
        else {
          expect(result.stderr).toContain('owning source checkout');
          expect(result.stderr).toContain('separate clone with its own locked installs');
          expect(result.stderr).toContain('Never run npm install/ci through worktree links');
          expect(result.stderr).not.toContain('missing or unlinked');
          expect(result.stderr).not.toContain('Re-link with:');
        }
        const diagnostic = {
          'stale-with-lock-edit': 'expected 5.3.1, installed 5.2.1',
          'stale-with-manifest-edit': 'expected 5.3.0, installed 5.2.1',
          'missing-package': 'missing package.json (ENOENT)',
          'unreadable-package': 'unreadable package.json (invalid JSON)',
          dangling: 'linked target unavailable',
        }[state];
        expect(result.stderr).toContain(diagnostic);
        expect(existsSync(stagesPath)).toBe(false);
      }
      expect(lstatSync(modules).isSymbolicLink()).toBe(true);
      expect(sourceSnapshot()).toEqual(before);
      expect(existsSync(join(fixture.root, 'unexpected-npm'))).toBe(false);
      expect(readFileSync(sourceReceipt, 'utf8')).toBe('{"server":"legacy"}');
      if (state === 'dangling') expect(existsSync(target)).toBe(false);
    },
  );

  it('falls back to origin/main when the remote default ref is unset', () => {
    git('update-ref', 'refs/remotes/origin/main', fixture.base);
    const preload = `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const original = childProcess.spawnSync;
      childProcess.spawnSync = (command, args, options) => {
        if (command !== 'git' || !args.includes('refs/remotes/origin/HEAD')) return original(command, args, options);
        const result = original(command, args.slice(0, 8), options);
        return { ...result, status: 128 };
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--plan-only',
    ], { cwd: fixture.root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Planning against origin/main');
  });

  it('combines committed and worktree changes while keeping staged path membership', () => {
    const committed = 'docs/committed.md';
    const staged = 'docs/staged add.md';
    const intent = 'docs/intent.md';
    const untracked = 'docs/untracked.md';
    write(committed, '# Committed\n');
    git('add', committed);
    git('commit', '-qm', 'branch change');
    git('rm', trackedPath);
    write(trackedPath, clean); // A staged deletion can have untracked content at the same path.
    write(staged, '# Staged\n');
    git('add', staged);
    write(intent, '# Intent to add\n');
    git('add', '-N', intent);
    write(untracked, '# Untracked\n');

    const inputs = collectPregateInputs(fixture.base, git('rev-parse', 'HEAD^{tree}'), { cwd: fixture.root });
    expect(inputs.changedFiles.filter(path => path.startsWith('docs/'))).toEqual(
      [committed, staged, intent, untracked, trackedPath].sort(),
    );
    expect(inputs.trackedFiles.filter(path => path.startsWith('docs/'))).toEqual([committed, staged, intent].sort());
  });

  it('does not link or check dependencies for --plan-only, even in a bare worktree', () => {
    const worktree = join(fixture.scratch, 'plan-only-worktree');
    git('worktree', 'add', '--detach', worktree, fixture.base);
    fixture.root = worktree;
    const result = run('--plan-only');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('Linked worktree dependencies');
    expect(existsSync(join(fixture.root, 'server', 'node_modules'))).toBe(false);
  });

  it('diagnoses a production-only install before spawning development checks', () => {
    prepareWindowsInventory();
    write('server/package-lock.json', JSON.stringify({ packages: {
      '': {}, 'node_modules/vitest': { version: '5.0.4', dev: true },
    } }));
    write('scripts/run-ci-tests.js', 'throw new Error("unexpected test stage");');
    const result = run('--tests');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('node_modules/vitest: missing package.json');
    expect(result.stderr).toContain('pregate requires development dependencies (--include=dev)');
    expect(result.stderr).not.toContain('unexpected test stage');
  });

  it('refuses missing and unreadable lock evidence rather than calling it a match', () => {
    rmSync(join(fixture.root, 'client', 'package-lock.json'));
    write('server/package-lock.json', '{invalid');
    const result = run('--tests');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('client (owned node_modules)');
    expect(result.stderr).toContain('package-lock.json missing (ENOENT)');
    expect(result.stderr).toContain('server (owned node_modules)');
    expect(result.stderr).toContain('package-lock.json unreadable (invalid JSON)');
  });

});
