import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { changedReleaseVersion, resolveReleaseVersion } from './release-version-change.js';

const SCRIPT_PATH = fileURLToPath(new URL('./release-version-change.js', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function withTempRepo(fn) {
  const root = mkdtempSync(join(tmpdir(), 'portos-release-version-'));
  const outputPath = join(root, 'github-output');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = (manifest, message, extraFiles = {}) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
    for (const [name, content] of Object.entries(extraFiles)) {
      writeFileSync(join(root, name), content);
    }
    git('add', '--all');
    git(
      '-c', 'user.name=Example Contributor',
      '-c', 'user.email=contributor@example.com',
      '-c', 'commit.gpgsign=false',
      'commit', '-qm', message,
    );
    return git('rev-parse', 'HEAD');
  };
  const runScript = (eventName) => {
    writeFileSync(outputPath, '');
    const env = { ...process.env, GITHUB_OUTPUT: outputPath };
    if (eventName === undefined) {
      delete env.GITHUB_EVENT_NAME;
    } else {
      env.GITHUB_EVENT_NAME = eventName;
    }
    execFileSync(process.execPath, [SCRIPT_PATH], {
      cwd: root,
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return readFileSync(outputPath, 'utf8').trim();
  };

  try {
    git('init', '-q');
    git('config', 'core.hooksPath', join(root, 'empty-hooks'));
    return fn({ root, git, commit, runScript });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('release-version-change', () => {
  it('outputs a version on push only when HEAD changes the root package.json version', () => {
    withTempRepo(({ commit, runScript }) => {
      commit({ version: '1.2.3', description: 'base' }, 'base');
      commit({ version: '1.2.3', description: 'manifest edit' }, 'manifest edit');
      expect(runScript('push')).toBe('version=');
      expect(runScript(undefined)).toBe('version=');

      commit({ version: '1.2.3', description: 'manifest edit' }, 'non-manifest follow-up', { 'README.md': 'hello\n' });
      expect(runScript('push')).toBe('version=');

      commit({ version: '1.2.4', description: 'release bump' }, 'release bump');
      expect(runScript('push')).toBe('version=1.2.4');
    });
  });

  it('resolves HEAD version on workflow_dispatch even when HEAD^1 carries the same version', () => {
    withTempRepo(({ commit, runScript }) => {
      commit({ version: '2.5.0', description: 'initial release commit' }, 'initial');
      // Works even on a root commit with no HEAD^1.
      expect(runScript('workflow_dispatch')).toBe('version=2.5.0');

      commit({ version: '2.5.0', description: 'follow-up fix' }, 'follow-up', { 'README.md': 'updated\n' });
      expect(runScript('push')).toBe('version=');
      expect(runScript('workflow_dispatch')).toBe('version=2.5.0');

      commit({ version: '2.5.0', description: 'manifest metadata tweak' }, 'manifest tweak');
      expect(runScript('push')).toBe('version=');
      expect(runScript('workflow_dispatch')).toBe('version=2.5.0');
    });
  });

  it.each([
    ['prerelease semver', { version: '1.2.3-rc.1' }],
    ['v-prefixed string', { version: 'v1.2.3' }],
    ['non-semver text', { version: 'invalid' }],
    ['missing version field', { name: 'portos' }],
  ])('rejects invalid semver on workflow_dispatch (%s)', (_label, manifest) => {
    withTempRepo(({ commit, runScript }) => {
      commit({ version: '1.2.3' }, 'base');
      commit(manifest, 'bad version');
      expect(() => runScript('workflow_dispatch')).toThrow(
        /The root package\.json must have a numeric major\.minor\.patch version\./,
      );
    });
  });

  it('exports changedReleaseVersion and resolveReleaseVersion with expected semantics', () => {
    const rootVersion = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version;
    expect(changedReleaseVersion('HEAD', 'HEAD')).toBeNull();
    expect(resolveReleaseVersion({ eventName: 'push', base: 'HEAD', head: 'HEAD' })).toBeNull();
    expect(resolveReleaseVersion({ eventName: 'workflow_dispatch' })).toBe(rootVersion);
  });
});
