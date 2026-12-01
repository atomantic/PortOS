/**
 * Destructive-action guard for the clean-reinstall path (issue #5691).
 *
 * `cleanWorkspaceDeps` (and its `update.sh` / `update.ps1` twins) used to delete
 * `package-lock.json` whenever `git check-ignore` said the lockfile was ignored
 * — correct while the client and server locks were gitignored, dead since all
 * four workspace lockfiles became tracked. Restoring that delete would be silent
 * and dangerous: a `git pull` that changes a `package.json` would wipe the
 * committed lock and let `npm install` re-resolve transitive versions past the
 * `overrides` pins (which is how the node-tar / ws advisories are held
 * down), with no other detector in the suite.
 *
 * The behavioural test alone cannot catch that regression — the old code ran
 * `git check-ignore` with `cwd` pinned to the repo root, so it always answered
 * "not ignored" for a temp directory outside the checkout. So the premise (every
 * workspace lockfile is tracked) and the absence of the delete are asserted too.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, copyFileSync, utimesSync, renameSync, symlinkSync, lstatSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, relative } from 'path';
import { fileURLToPath } from 'url';
import { cleanWorkspaceDeps, CRITICAL_PACKAGES, installWorkspace, WORKSPACES } from './ensure-deps.js';
import { writeDependencyHashes } from './lib/dependencyReceipts.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Every helper that wipes a workspace's installed deps before a reinstall. */
const REINSTALL_HELPERS = ['scripts/ensure-deps.js', 'scripts/setup.js', 'scripts/update.mjs'];

/** True when `source` can delete a workspace lockfile, or asks git whether it may. */
const deletesLockfile = (source) => (
  /check-ignore/.test(source)
  || /(rmSync|rm -f|rm -rf|Remove-Item)[^\n]*package-lock\.json/.test(source)
);

describe('clean reinstall keeps the committed lockfile (#5691)', () => {
  it('wipes node_modules and keeps the lockfile', () => {
    const dir = mkdtempSync(join(tmpdir(), 'portos-ensure-deps-'));
    try {
      mkdirSync(join(dir, 'node_modules', 'left-over'), { recursive: true });
      writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3}');

      cleanWorkspaceDeps(dir);

      expect(existsSync(join(dir, 'node_modules'))).toBe(false);
      expect(existsSync(join(dir, 'package-lock.json'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The premise the deletion removal rests on. If a workspace lockfile is ever
  // untracked again, this fails first and says so — rather than the reinstall
  // path quietly reverting to a per-install lock nobody can reproduce.
  it('tracks a lockfile for every workspace ensure-deps cleans', () => {
    const tracked = new Set(
      execFileSync('git', ['ls-files', '*package-lock.json'], { cwd: REPO_ROOT, encoding: 'utf8' })
        .split('\n')
        .filter(Boolean)
    );

    expect(WORKSPACES.length).toBeGreaterThan(0);
    for (const { dir, label } of WORKSPACES) {
      const lockPath = [relative(REPO_ROOT, dir), 'package-lock.json'].filter(Boolean).join('/');
      expect(tracked, `${label} lockfile must stay tracked`).toContain(lockPath);
    }
  });

  // The detector decides whether the scan below means anything, so it is
  // verified against both spellings of the removed path rather than trusted.
  it('deletesLockfile flags the removed delete path in every helper language', () => {
    expect(deletesLockfile("if (lockfileIsGitignored(dir)) rmSync(join(dir, 'package-lock.json'), { force: true });")).toBe(true);
    expect(deletesLockfile('if git check-ignore -q "$dir/package-lock.json"; then rm -f "$dir/package-lock.json"; fi')).toBe(true);
    expect(deletesLockfile('Remove-Item -Force "$Dir/package-lock.json" -ErrorAction SilentlyContinue')).toBe(true);
    expect(deletesLockfile("rmSync(join(dir, 'node_modules'), { recursive: true, force: true });")).toBe(false);
  });

  it('no reinstall helper deletes a workspace lockfile', () => {
    const offenders = REINSTALL_HELPERS.filter(
      (relativePath) => deletesLockfile(readFileSync(join(REPO_ROOT, relativePath), 'utf8'))
    );

    expect(offenders).toEqual([]);
  });
});

// scripts/setup.js (first run) and this module (startup repair) must share one
// install implementation: cwd-based `npm install --no-save`, the clean retry and
// the trusted rebuilds. A second copy is how setup.ps1 drifted from the README path.
describe('one install implementation (#16820)', () => {
  it('exports the installer that scripts/setup.js imports', () => {
    expect(typeof installWorkspace).toBe('function');
    expect(readFileSync(join(REPO_ROOT, 'scripts', 'setup.js'), 'utf8')).toMatch(/import \{[^}]*\binstallWorkspace\b[^}]*\} from '\.\/ensure-deps\.js'/);
  });

  it('no script installs a workspace through npm --prefix, which needs Developer Mode on Windows', () => {
    for (const file of ['package.json', 'setup.sh', 'setup.ps1', 'update.sh', 'update.ps1', 'scripts/update.mjs', 'scripts/setup.js', 'scripts/ensure-deps.js']) {
      expect(readFileSync(join(REPO_ROOT, file), 'utf8'), file).not.toMatch(/npm install[^\n]*--prefix/);
    }
  });
});

describe('critical-package probes (#20765)', () => {
  it('only probes packages the workspace manifest declares', () => {
    expect(CRITICAL_PACKAGES.length).toBeGreaterThan(0);
    for (const { label, pkg } of CRITICAL_PACKAGES) {
      const workspace = WORKSPACES.find((entry) => entry.label === label);
      expect(workspace, `${pkg} names unknown workspace ${label}`).toBeDefined();
      const manifest = JSON.parse(readFileSync(join(workspace.dir, 'package.json'), 'utf8'));
      const declared = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
      const segments = pkg.split('/');
      const name = segments.slice(0, pkg.startsWith('@') ? 2 : 1).join('/');
      expect(declared, `${label} does not declare ${name}`).toContain(name);
    }
  });
});

// Exercise the startup CLI against a disposable checkout. Only the npm process
// and native rebuild boundary are replaced; selection, cleanup and receipts use
// the real filesystem. No package manager touches this checkout's dependencies.
describe('startup dependency reconciliation', () => {
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'portos-deps-startup-'));
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
    mkdirSync(join(root, 'server', 'lib'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    copyFileSync(join(REPO_ROOT, 'scripts', 'ensure-deps.js'), join(root, 'scripts', 'ensure-deps.js'));
    copyFileSync(join(REPO_ROOT, 'scripts', 'lib', 'directInvocation.js'), join(root, 'scripts', 'lib', 'directInvocation.js'));
    copyFileSync(join(REPO_ROOT, 'scripts', 'lib', 'workspaceDependencies.js'), join(root, 'scripts', 'lib', 'workspaceDependencies.js'));
    copyFileSync(join(REPO_ROOT, 'scripts', 'lib', 'dependencyReceipts.js'), join(root, 'scripts', 'lib', 'dependencyReceipts.js'));
    writeFileSync(join(root, 'scripts', 'trusted-rebuilds.js'), `
      export const rebuildTrusted = () => true;
    `);
    writeFileSync(join(root, 'server', 'lib', 'bufferedSpawn.js'), `
      import { fileURLToPath } from 'url';
      export const prepareCliSpawn = (command, args) => ({
        command: process.execPath,
        args: [fileURLToPath(new URL('../../fake-npm.js', import.meta.url)), ...args]
      });
    `);
    writeFileSync(join(root, 'fake-npm.js'), `
      import { mkdirSync, writeFileSync, readFileSync } from 'fs';
      import { join } from 'path';
      const dir = process.cwd();
      const files = dir.endsWith('client') ? ['vite/bin/vite.js'] : ['pm2/bin/pm2', 'pg/package.json'];
      for (const file of files) {
        mkdirSync(join(dir, 'node_modules', file, '..'), { recursive: true });
        writeFileSync(join(dir, 'node_modules', file), '{}');
      }
      writeFileSync(join(dir, 'node_modules', 'installed-lock.json'), readFileSync(join(dir, 'package-lock.json')));
      writeFileSync(join(dir, 'node_modules', '.package-lock.json'), '{}');
      writeFileSync(join(dir, 'node_modules', 'npm-ran'), '1');
    `);
    for (const label of ['client', 'server']) {
      const dir = join(root, label);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), label === 'server' ? '{"type":"module"}' : '{}');
      writeFileSync(join(dir, 'package-lock.json'), '{"version":"old"}');
    }
    return {
      root,
      run: () => execFileSync(process.execPath, [join(root, 'scripts', 'ensure-deps.js')], { cwd: root, encoding: 'utf8', stdio: 'pipe' }),
      client: join(root, 'client'),
      receipt: join(root, 'data', 'deps-hashes.json'),
    };
  }

  // A worktree must never repair dependencies owned by its source
  // checkout. Check all workspaces before touching even an earlier local tree.
  it.each(['warm', 'changed', 'missing-package', 'dangling'])('refuses %s shared dependencies before any startup mutation', (state) => {
    const f = fixture();
    try {
      f.run();
      const modules = join(f.root, 'server', 'node_modules');
      const shared = join(f.root, 'shared-server-deps');
      renameSync(modules, shared);
      if (state === 'changed') writeFileSync(join(f.root, 'server', 'package-lock.json'), '{"version":"new"}');
      if (state === 'missing-package') rmSync(join(shared, 'pg'), { recursive: true });
      const target = state === 'dangling' ? join(f.root, 'absent-deps') : shared;
      symlinkSync(target, modules, process.platform === 'win32' ? 'junction' : 'dir');

      // Client is visited before server and must be left alone on refusal.
      writeFileSync(join(f.client, 'package-lock.json'), '{"version":"new"}');
      writeFileSync(join(f.client, 'node_modules', 'keep'), 'original');
      const receipt = readFileSync(f.receipt, 'utf8');

      expect(f.run).toThrow(/Refusing dependency repair.*server.*node_modules.*linked/);
      expect(lstatSync(modules).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(f.client, 'node_modules', 'keep'), 'utf8')).toBe('original');
      expect(readFileSync(f.receipt, 'utf8')).toBe(receipt);
      expect(readFileSync(join(shared, 'installed-lock.json'), 'utf8')).toBe('{"version":"old"}');
      if (state === 'missing-package') expect(existsSync(join(shared, 'pg'))).toBe(false);
      if (state === 'dangling') expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it('installs a lockfile-only update once and preserves the committed inputs', () => {
    const f = fixture();
    try {
      f.run();
      const updated = '{"version":"new"}';
      writeFileSync(join(f.client, 'package-lock.json'), updated);
      writeFileSync(join(f.client, 'node_modules', 'stale'), 'old tree');
      f.run();
      expect(readFileSync(join(f.client, 'node_modules', 'installed-lock.json'), 'utf8')).toBe(updated);
      expect(existsSync(join(f.client, 'node_modules', 'stale'))).toBe(false);
      expect(readFileSync(join(f.client, 'package-lock.json'), 'utf8')).toBe(updated);
      expect(readFileSync(join(f.client, 'package.json'), 'utf8')).toBe('{}');
      writeFileSync(join(f.client, 'node_modules', 'keep'), 'unchanged tree');
      expect(f.run()).not.toContain('reinstall');
      expect(existsSync(join(f.client, 'node_modules', 'keep'))).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it('detects a newer lockfile without a receipt and upgrades legacy manifest-only receipts', () => {
    const f = fixture();
    try {
      f.run();
      rmSync(f.receipt);
      const updated = '{"version":"new"}';
      writeFileSync(join(f.client, 'package-lock.json'), updated);
      const oldTime = new Date('2020-01-01T00:00:00Z');
      const installTime = new Date('2020-01-02T00:00:00Z');
      const updateTime = new Date('2020-01-03T00:00:00Z');
      utimesSync(join(f.client, 'package.json'), oldTime, oldTime);
      utimesSync(join(f.client, 'node_modules', '.package-lock.json'), installTime, installTime);
      utimesSync(join(f.client, 'package-lock.json'), updateTime, updateTime);
      f.run();
      expect(readFileSync(join(f.client, 'node_modules', 'installed-lock.json'), 'utf8')).toBe(updated);

      // Old installs persist a bare SHA-256 of package.json. They cannot prove
      // which lockfile was installed, so reconcile once before trusting v2.
      const hashes = JSON.parse(readFileSync(f.receipt, 'utf8'));
      hashes.client = createHash('sha256').update('{}').digest('hex');
      writeFileSync(f.receipt, JSON.stringify(hashes));
      writeFileSync(join(f.client, 'node_modules', 'stale'), 'legacy tree');
      f.run();
      expect(existsSync(join(f.client, 'node_modules', 'stale'))).toBe(false);
      expect(f.run()).not.toContain('reinstall');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it('repairs a changed project npm config once when startup has recorded install evidence', () => {
    const f = fixture();
    try {
      f.run();
      writeFileSync(join(f.client, '.npmrc'), 'ignore-scripts=true\n');
      for (const dir of [f.client, join(f.root, 'server')]) {
        rmSync(join(dir, 'node_modules', 'npm-ran'));
      }
      expect(f.run()).toContain('client dependency inputs changed');
      expect(existsSync(join(f.client, 'node_modules', 'npm-ran'))).toBe(true);
      expect(existsSync(join(f.root, 'node_modules', 'npm-ran'))).toBe(false);
      expect(existsSync(join(f.root, 'server', 'node_modules', 'npm-ran'))).toBe(false);
      expect(f.run()).not.toMatch(/reinstall|installing/i);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  // setup.js and update.mjs both persist this receipt. A matching v2 hash plus
  // an already-installed tree must not be installed again.
  it('performs zero installs when writeDependencyHashes matches the installed inputs', () => {
    const f = fixture();
    try {
      for (const label of ['client', 'server']) {
        const dir = join(f.root, label);
        execFileSync(process.execPath, [join(f.root, 'fake-npm.js')], { cwd: dir });
      }
      const hashes = writeDependencyHashes(f.root);
      for (const label of ['client', 'server']) {
        const dir = join(f.root, label);
        const hash = createHash('sha256').update(readFileSync(join(dir, 'package.json'))).update('\0');
        hash.update(readFileSync(join(dir, 'package-lock.json')));
        expect(hashes[label]).toBe(`v2:${hash.digest('hex')}`);
        rmSync(join(dir, 'node_modules', 'npm-ran'));
      }
      expect(JSON.parse(readFileSync(f.receipt, 'utf8'))).toEqual(hashes);
      const output = f.run();
      expect(output).not.toMatch(/reinstall|installing/i);
      for (const label of ['client', 'server']) {
        const dir = join(f.root, label);
        expect(existsSync(join(dir, 'node_modules', 'npm-ran'))).toBe(false);
      }
      expect(existsSync(join(f.root, 'server', 'node_modules', 'pm2', 'bin', 'pm2'))).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});
