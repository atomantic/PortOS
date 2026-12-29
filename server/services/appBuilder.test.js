import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, parseBuildCommand, hasShellUnsafeArg, ALLOWED_BUILD_CMDS } from './appBuilder.js';

describe('appBuilder.parseBuildCommand', () => {
  it('defaults to "npm run build" when no command is provided', () => {
    const result = parseBuildCommand(undefined);
    expect(result).toEqual({ ok: true, cmd: 'npm', args: ['run', 'build'], buildCommand: 'npm run build' });
  });

  it('accepts an allowlisted command and splits cmd/args', () => {
    const result = parseBuildCommand('npx vite build');
    expect(result).toEqual({ ok: true, cmd: 'npx', args: ['vite', 'build'], buildCommand: 'npx vite build' });
  });

  it('accepts all allowlisted native build tools', () => {
    for (const cmd of ALLOWED_BUILD_CMDS) {
      expect(parseBuildCommand(`${cmd} build`).ok).toBe(true);
    }
  });

  it('rejects a non-allowlisted command with INVALID_BUILD_COMMAND', () => {
    const result = parseBuildCommand('rm -rf /');
    expect(result.ok).toBe(false);
    expect(result.code).toBe('INVALID_BUILD_COMMAND');
    expect(result.message).toContain("'rm' is not allowed");
  });

  it.skipIf(process.platform !== 'win32')('rejects shell-unsafe args for npm/npx on Windows', () => {
    const result = parseBuildCommand('npm run build&whoami');
    expect(result.ok).toBe(false);
    expect(result.code).toBe('INVALID_BUILD_COMMAND');
  });
});

describe('appBuilder.hasShellUnsafeArg', () => {
  // Platform-independent so the cmd.exe metacharacter check has real coverage
  // on every CI runner, not only win32 (where parseBuildCommand applies it).
  it.each(['&', '|', '<', '>', '^', '%', '!', '(', ')'])('flags arg containing %s', (ch) => {
    expect(hasShellUnsafeArg([`build${ch}whoami`])).toBe(true);
  });

  it('passes plain args', () => {
    expect(hasShellUnsafeArg(['run', 'build'])).toBe(false);
  });

  it('returns false for no args', () => {
    expect(hasShellUnsafeArg([])).toBe(false);
  });
});

describe('appBuilder.buildApp', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('builds an npm app with scrubbed install and build environments', async () => {
    const repoPath = await mkdtemp(join(tmpdir(), 'portos-app-builder-'));
    const keys = ['PGPASSWORD', 'PRIVACY_VAULT_KEY', 'OPENAI_API_KEY'];
    try {
      for (const key of keys) vi.stubEnv(key, 'example-unused-value');
      vi.stubEnv('npm_config_cache', join(repoPath, '.npm-cache'));
      vi.stubEnv('npm_config_offline', 'true');
      vi.stubEnv('npm_config_audit', 'false');
      vi.stubEnv('npm_config_ignore_scripts', 'false');
      await writeFile(join(repoPath, 'package.json'), JSON.stringify({
        name: 'example-app',
        private: true,
        scripts: { postinstall: 'node check-env.cjs install', build: 'node check-env.cjs build' },
      }));
      await writeFile(join(repoPath, 'check-env.cjs'), [
        "const assert = require('node:assert/strict');",
        `for (const key of ${JSON.stringify(keys)}) assert.equal(Object.hasOwn(process.env, key), false);`,
        "assert.ok(process.env.PATH || process.env.Path);",
        "assert.ok(process.env.HOME || process.env.USERPROFILE);",
        "require('node:fs').writeFileSync(process.argv[2] + '.checked', 'ok');",
        "process.stdout.write(process.argv[2] + ' checked');",
      ].join('\n'));
      await expect(buildApp({ id: 'example-app', name: 'Example App', repoPath }))
        .resolves.toMatchObject({ success: true, output: expect.stringContaining('build checked') });
      await expect(readFile(join(repoPath, 'install.checked'), 'utf8')).resolves.toBe('ok');
    } finally {
      await rm(repoPath, { recursive: true, force: true });
    }
  }, 15_000);
});
