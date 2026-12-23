import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  SHELL_FILE_RE,
  isZshShebang,
  parseShellcheckVersion,
  probeShellcheck,
  selectShellFiles,
} from './lib/shellcheck.js';
import { allShellFiles, resolveTargets } from './run-shellcheck.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('shellcheck probe', () => {
  it('parses the version from `shellcheck --version` output', () => {
    expect(parseShellcheckVersion('ShellCheck - shell script analysis tool\nversion: 0.9.0\nlicense: GPLv3\n')).toBe('0.9.0');
    expect(parseShellcheckVersion('version: 0.10.0-rc1\n')).toBe('0.10.0-rc1');
    expect(parseShellcheckVersion('')).toBeNull();
    expect(parseShellcheckVersion('shellcheck: command not found')).toBeNull();
  });

  it('is unavailable with a reason when no binary answers on PATH or SHELLCHECK_BIN', () => {
    expect(probeShellcheck({ env: {}, run: () => null }))
      .toEqual({ ok: false, bin: 'shellcheck', reason: 'no shellcheck at PATH' });
    expect(probeShellcheck({ env: { SHELLCHECK_BIN: '/opt/bin/shellcheck' }, run: () => null }))
      .toEqual({ ok: false, bin: '/opt/bin/shellcheck', reason: 'no shellcheck at SHELLCHECK_BIN' });
  });

  it('is available from PATH or SHELLCHECK_BIN when `--version` succeeds', () => {
    const seen = [];
    const run = (cmd, args) => {
      seen.push([cmd, ...args]);
      return 'ShellCheck - shell script analysis tool\nversion: 0.10.0\n';
    };
    expect(probeShellcheck({ env: { SHELLCHECK_BIN: '/opt/tools/shellcheck' }, run }))
      .toEqual({ ok: true, bin: '/opt/tools/shellcheck', version: '0.10.0' });
    expect(seen).toEqual([['/opt/tools/shellcheck', '--version']]);
  });
});

describe('shell file selection', () => {
  const roots = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

  it('recognizes .sh paths and detects zsh shebangs', () => {
    expect(SHELL_FILE_RE.test('setup.sh')).toBe(true);
    expect(SHELL_FILE_RE.test('scripts/db.sh')).toBe(true);
    expect(SHELL_FILE_RE.test('scripts/run-shellcheck.js')).toBe(false);
    expect(isZshShebang('#!/bin/zsh\necho hi\n')).toBe(true);
    expect(isZshShebang('#!/usr/bin/env zsh\necho hi\n')).toBe(true);
    expect(isZshShebang('#!/usr/bin/env bash\necho hi\n')).toBe(false);
    expect(isZshShebang('#!/bin/sh\necho hi\n')).toBe(false);
  });

  it('filters to eligible .sh files while excluding zsh scripts and known-bad fixtures', () => {
    expect(selectShellFiles([
      'setup.sh',
      'scripts/db.sh',
      'scripts/lib/dbPgvector.sh',
      'shell/ghostty.sh',
      'scripts/fixtures/shellcheck/unquoted-expansion.sh',
      'scripts/run-shellcheck.js',
      'docs/README.md',
    ])).toEqual(['setup.sh', 'scripts/db.sh', 'scripts/lib/dbPgvector.sh']);
  });

  it('excludes any script whose shebang declares zsh when repoRoot is provided', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shellcheck-select-'));
    roots.push(dir);
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'scripts/ok.sh'), '#!/usr/bin/env bash\necho ok\n');
    writeFileSync(join(dir, 'scripts/zsh-only.sh'), '#!/usr/bin/env zsh\necho nope\n');
    expect(selectShellFiles(['scripts/ok.sh', 'scripts/zsh-only.sh'], { repoRoot: dir }))
      .toEqual(['scripts/ok.sh']);
  });

  it('lints every tracked eligible shell script in full mode and only changed ones in files mode', () => {
    const full = resolveTargets({ env: { CI_LINT_MODE: 'full' } });
    expect(full).toEqual(allShellFiles());
    expect(full).toEqual(expect.arrayContaining(['setup.sh', 'scripts/db.sh', 'scripts/lib/dbPgvector.sh']));
    expect(full).not.toContain('shell/ghostty.sh');
    expect(full.some((path) => path.startsWith('scripts/fixtures/shellcheck/'))).toBe(false);

    expect(resolveTargets({
      env: {
        CI_LINT_MODE: 'files',
        CI_LINT_FILES: JSON.stringify(['client/src/App.jsx', 'scripts/db.sh', 'shell/ghostty.sh']),
      },
    })).toEqual(['scripts/db.sh']);
  });

  it('takes explicit positional paths relative to cwd for the known-bad fixture proof', () => {
    expect(resolveTargets({
      argv: ['scripts/fixtures/shellcheck/unquoted-expansion.sh'],
      cwd: REPO_ROOT,
      env: { CI_LINT_MODE: 'full' },
    })).toEqual(['scripts/fixtures/shellcheck/unquoted-expansion.sh']);
  });
});
