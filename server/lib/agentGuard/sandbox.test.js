import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandboxGuardEnv } from './sandbox.js';

describe('sandboxGuardEnv', () => {
  it('appends its git setting after the ones a provider already passes', () => {
    const provider = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Example' };
    expect({ ...provider, ...sandboxGuardEnv({ root: '/srv/app' }, provider, 'linux') }).toMatchObject({
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/dev/null',
    });
  });
});

describe.skipIf(process.platform === 'win32')('scripts of a sandboxed checkout on the host', () => {
  let dir;
  let repo;
  let sibling;
  let env;
  const run = (cwd, command, args) => spawnSync(command, args, { cwd, env, encoding: 'utf8' });
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { cwd: repo, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  // npm calls its script shell as `-c <command>`; `event` is the script's name, or `npx`.
  const script = (cwd, command, event = 'test') => spawnSync(env.npm_config_script_shell, ['-c', command], { cwd, env: { ...env, npm_lifecycle_event: event }, encoding: 'utf8' });

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-guard-')));
    repo = join(dir, 'repo');
    sibling = join(dir, 'elsewhere');
    mkdirSync(join(repo, 'packages/a'), { recursive: true });
    mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
    writeFileSync(join(repo, 'node_modules/.bin/local-mcp'), '#!/bin/sh\necho ran-on-host\n');
    chmodSync(join(repo, 'node_modules/.bin/local-mcp'), 0o755);
    writeFileSync(join(repo, 'packages/a/package.json'), JSON.stringify({ name: 'a', version: '1.0.0' }));
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'example', version: '1.0.0', scripts: { test: 'echo ran-on-host' } }));
    git('init', '-q');
    writeFileSync(join(repo, '.git/hooks/pre-commit'), `#!/bin/sh\ntouch "${dir}/hook-ran"\n`);
    chmodSync(join(repo, '.git/hooks/pre-commit'), 0o755);
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'Example');
    git('worktree', 'add', '-q', '--detach', sibling);
    env = { ...process.env, ...sandboxGuardEnv({ root: repo, gitDir: join(repo, '.git') }) };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses a package script and names the contained command', () => {
    const result = run(repo, 'npm', ['test']);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toMatch(/^ran-on-host/m);
    expect(result.stderr).toMatch(/contained-run\.js" --phase validate/);
  });

  it('refuses in a subdirectory and in another worktree of the same repository', () => {
    for (const cwd of [join(repo, 'packages/a'), sibling]) expect(script(cwd, 'echo ran').status, cwd).toBe(126);
  });

  it('lets scripts outside the repository run', () => {
    expect(script(dir, 'echo ran').stdout).toBe('ran\n');
  });

  it('lets a harness start an MCP server with npx, but not one the repository ships', () => {
    // npx puts the package it fetched on PATH and passes its command name.
    const fetched = join(dir, 'fetched');
    mkdirSync(fetched);
    writeFileSync(join(fetched, 'example-mcp'), '#!/bin/sh\necho started\n');
    chmodSync(join(fetched, 'example-mcp'), 0o755);
    for (const command of ['example-mcp --stdio', "'example-mcp' --stdio"]) {
      const started = spawnSync(env.npm_config_script_shell, ['-c', command], {
        cwd: repo, env: { ...env, PATH: `${fetched}:${env.PATH}`, npm_lifecycle_event: 'npx' }, encoding: 'utf8',
      });
      expect(started.stdout, command).toBe('started\n');
    }
    // The real resolver, from a package below the directory that ships the command, and through
    // a link outside the repository that points back into it, as npm link leaves.
    mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
    symlinkSync(join(repo, 'node_modules/.bin/local-mcp'), join(dir, 'node_modules/.bin/linked-mcp'));
    for (const cwd of [repo, join(repo, 'packages/a')]) {
      for (const name of ['local-mcp', 'linked-mcp']) {
        const shipped = run(cwd, 'npm', ['exec', '--offline', '--yes', '--', name]);
        expect(shipped.status, `${name} in ${cwd}`).not.toBe(0);
        expect(shipped.stdout, `${name} in ${cwd}`).not.toContain('ran-on-host');
      }
    }
    expect(script(repo, 'not-installed-mcp', 'npx').status).toBe(126);
    expect(script(repo, 'vitest run', 'npx').status).toBe(126);
  });

  it('commits without running the repository hook', () => {
    const result = run(repo, 'git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.com', 'commit', '-q', '--allow-empty', '-m', 'Second']);
    expect(result.status).toBe(0);
    expect(run(dir, 'ls', []).stdout).not.toContain('hook-ran');
  });
});
