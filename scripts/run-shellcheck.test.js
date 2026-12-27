import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  SHELL_FILE_RE,
  SHELLCHECK_HOSTED_VERSION,
  isPosixShellShebang,
  isZshShebang,
  parseShellcheckVersion,
  probeShellcheck,
  selectShellFiles,
  shellcheckDriftNote,
  touchesShellcheckTooling,
} from './lib/shellcheck.js';
import { allShellFiles, resolveTargets } from './run-shellcheck.js';

const REPO_ROOT = join(import.meta.dirname, '..');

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

  it('recognizes .sh paths and detects zsh and POSIX shell shebangs', () => {
    expect(SHELL_FILE_RE.test('setup.sh')).toBe(true);
    expect(SHELL_FILE_RE.test('scripts/db.sh')).toBe(true);
    expect(SHELL_FILE_RE.test('scripts/run-shellcheck.js')).toBe(false);
    expect(isZshShebang('#!/bin/zsh\necho hi\n')).toBe(true);
    expect(isZshShebang('#!/usr/bin/env zsh\necho hi\n')).toBe(true);
    expect(isZshShebang('#!/usr/bin/env bash\necho hi\n')).toBe(false);
    expect(isZshShebang('#!/bin/sh\necho hi\n')).toBe(false);
    expect(isPosixShellShebang('#!/bin/sh\necho hi\n')).toBe(true);
    expect(isPosixShellShebang('#!/bin/sh -eu\necho hi\n')).toBe(true);
    expect(isPosixShellShebang('#!/bin/bash\necho hi\n')).toBe(true);
    expect(isPosixShellShebang('#!/usr/bin/env sh\necho hi\n')).toBe(true);
    expect(isPosixShellShebang('#!/usr/bin/env bash\necho hi\n')).toBe(true);
    expect(isPosixShellShebang('#!/usr/bin/env -S bash -eu\necho hi\n')).toBe(true);
    expect(isPosixShellShebang('#!/bin/zsh\necho hi\n')).toBe(false);
    expect(isPosixShellShebang('#!/usr/bin/env zsh\necho hi\n')).toBe(false);
    expect(isPosixShellShebang('#!/usr/bin/env node\nconsole.log(1)\n')).toBe(false);
    expect(isPosixShellShebang('#!/usr/bin/env python3\nprint(1)\n')).toBe(false);
    expect(isPosixShellShebang('#!/bin/ssh\n')).toBe(false);
    expect(isPosixShellShebang('FROM node:22\n')).toBe(false);
  });

  it('filters to eligible .sh, known extensionless files and composite actions while excluding zsh scripts and known-bad fixtures', () => {
    expect(selectShellFiles([
      'setup.sh',
      'scripts/db.sh',
      'scripts/lib/dbPgvector.sh',
      '.github/actions/db-tools/action.yml',
      '.github/workflows/ci.yml',
      '.githooks/pre-push',
      'server/lib/agentGuard/bin/pm2',
      'LICENSE',
      'docker/umbrel/Dockerfile',
      'lib/slashdo',
      'scripts/SLASHDO_VERSION',
      'shell/ghostty.sh',
      'scripts/fixtures/shellcheck/unquoted-expansion.sh',
      'scripts/fixtures/shellcheck/unquoted-composite-action.yml',
      'scripts/run-shellcheck.js',
      'docs/README.md',
    ])).toEqual([
      'setup.sh',
      'scripts/db.sh',
      'scripts/lib/dbPgvector.sh',
      '.github/actions/db-tools/action.yml',
      '.githooks/pre-push',
      'server/lib/agentGuard/bin/pm2',
    ]);
  });

  it('excludes zsh scripts and discovers extensionless POSIX scripts when repoRoot is provided', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shellcheck-select-'));
    roots.push(dir);
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    mkdirSync(join(dir, 'bin'), { recursive: true });
    mkdirSync(join(dir, 'submod'), { recursive: true });
    writeFileSync(join(dir, 'scripts/ok.sh'), '#!/usr/bin/env bash\necho ok\n');
    writeFileSync(join(dir, 'scripts/zsh-only.sh'), '#!/usr/bin/env zsh\necho nope\n');
    writeFileSync(join(dir, 'bin/posix-sh'), '#!/bin/sh\necho ok\n');
    writeFileSync(join(dir, 'bin/posix-bash'), '#!/usr/bin/env bash\necho ok\n');
    writeFileSync(join(dir, 'bin/zsh-tool'), '#!/usr/bin/env zsh\necho nope\n');
    writeFileSync(join(dir, 'bin/node-tool'), '#!/usr/bin/env node\nconsole.log("ok");\n');
    writeFileSync(join(dir, 'LICENSE'), 'MIT License\n');
    writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22\n');
    expect(selectShellFiles([
      'scripts/ok.sh',
      'scripts/zsh-only.sh',
      'bin/posix-sh',
      'bin/posix-bash',
      'bin/zsh-tool',
      'bin/node-tool',
      'LICENSE',
      'Dockerfile',
      'submod',
      'bin/missing-script',
    ], { repoRoot: dir })).toEqual([
      'scripts/ok.sh',
      'bin/posix-sh',
      'bin/posix-bash',
    ]);
  });

  it('lints every tracked eligible shell script and composite action in full mode and only changed ones in files mode', () => {
    const full = resolveTargets({ env: { CI_LINT_MODE: 'full' } });
    expect(full).toEqual(allShellFiles());
    expect(full).toEqual(expect.arrayContaining([
      '.githooks/pre-push',
      'setup.sh',
      'scripts/db.sh',
      'scripts/lib/dbPgvector.sh',
      'server/lib/agentGuard/bin/pm2',
      '.github/actions/db-tools/action.yml',
      '.github/actions/restore-memo-shard/action.yml',
    ]));
    expect(full).not.toContain('shell/ghostty.sh');
    expect(full).not.toContain('LICENSE');
    expect(full).not.toContain('lib/slashdo');
    expect(full).not.toContain('scripts/SLASHDO_VERSION');
    expect(full.some((path) => path.endsWith('/Dockerfile'))).toBe(false);
    expect(full.some((path) => path.startsWith('scripts/fixtures/shellcheck/'))).toBe(false);

    expect(resolveTargets({
      env: {
        CI_LINT_MODE: 'files',
        CI_LINT_FILES: JSON.stringify([
          'client/src/App.jsx',
          'scripts/db.sh',
          '.github/actions/restore-memo-shard/action.yml',
          '.githooks/pre-push',
          'server/lib/agentGuard/bin/pm2',
          'LICENSE',
          'shell/ghostty.sh',
        ]),
      },
    })).toEqual(['scripts/db.sh', '.github/actions/restore-memo-shard/action.yml', '.githooks/pre-push', 'server/lib/agentGuard/bin/pm2']);
  });

  it('expands files mode to every tracked eligible shell file when shellcheck tooling changes', () => {
    const toolingFiles = [
      'scripts/lib/shellcheck.js',
      'scripts/lib/compositeActions.js',
      'scripts/run-shellcheck.js',
      'scripts/fixtures/shellcheck/unquoted-expansion.sh',
      'scripts/fixtures/shellcheck/unquoted-composite-action.yml',
    ];
    for (const file of toolingFiles) {
      expect(touchesShellcheckTooling([file]), file).toBe(true);
      expect(resolveTargets({ env: { CI_LINT_MODE: 'files', CI_LINT_FILES: JSON.stringify([file]) } }), file)
        .toEqual(allShellFiles());
    }
    expect(touchesShellcheckTooling(['scripts/run-actionlint.js', 'scripts/db.sh'])).toBe(false);

    const extraShell = 'scripts/untracked-preview.sh';
    expect(resolveTargets({
      env: {
        CI_LINT_MODE: 'files',
        CI_LINT_FILES: JSON.stringify(['scripts/lib/compositeActions.js', extraShell, 'scripts/db.sh', 'shell/ghostty.sh']),
      },
    })).toEqual([...new Set([...allShellFiles(), extraShell])].sort());
  });

  it('takes explicit positional paths relative to cwd for the known-bad fixture proof', () => {
    expect(resolveTargets({
      argv: ['scripts/fixtures/shellcheck/unquoted-expansion.sh'],
      cwd: REPO_ROOT,
      env: { CI_LINT_MODE: 'full' },
    })).toEqual(['scripts/fixtures/shellcheck/unquoted-expansion.sh']);
    expect(resolveTargets({
      argv: ['scripts/fixtures/shellcheck/unquoted-composite-action.yml'],
      cwd: REPO_ROOT,
      env: { CI_LINT_MODE: 'full' },
    })).toEqual(['scripts/fixtures/shellcheck/unquoted-composite-action.yml']);
    expect(resolveTargets({
      argv: ['scripts/fixtures/shellcheck/unquoted-composite-action.yml'],
      cwd: REPO_ROOT,
      env: { CI_LINT_MODE: 'files', CI_LINT_FILES: JSON.stringify(['scripts/run-shellcheck.js']) },
    })).toEqual(['scripts/fixtures/shellcheck/unquoted-composite-action.yml']);
  });
});

// Never a real release, so these cases survive every SHELLCHECK_HOSTED_VERSION update.
const DRIFTED_VERSION = '0.0.1';

describe('shellcheck version drift note', () => {
  it('stays silent when the local version is the one hosted CI last used', () => {
    expect(shellcheckDriftNote(SHELLCHECK_HOSTED_VERSION)).toBeNull();
  });

  it('names both versions in one line when they differ', () => {
    const note = shellcheckDriftNote(DRIFTED_VERSION);
    expect(note).not.toContain('\n');
    expect(note).toContain(DRIFTED_VERSION);
    expect(note).toContain(SHELLCHECK_HOSTED_VERSION);
  });

  it('reports an absent or unparseable version as unknown, never as a match', () => {
    for (const version of [null, undefined, '']) {
      const note = shellcheckDriftNote(version);
      expect(note).toContain('unknown');
    }
  });
});

describe.skipIf(process.platform === 'win32')('shellcheck launcher version note', () => {
  const roots = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

  // A stand-in shellcheck: `--version` prints the given text, any other call exits 0 without linting.
  function fakeShellcheck(versionLine) {
    const dir = mkdtempSync(join(tmpdir(), 'shellcheck-fake-'));
    roots.push(dir);
    const bin = join(dir, 'shellcheck');
    writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  printf '%s\\n' '${versionLine}'\n  exit 0\nfi\nexit 0\n`);
    chmodSync(bin, 0o755);
    return bin;
  }

  // Drop pregate's own handoff vars so a run under pregate cannot leak them into these cases.
  const launch = (env) => {
    const base = { ...process.env, CI_LINT_MODE: 'files' };
    delete base.PORTOS_PREGATE_SHELLCHECK_BIN;
    delete base.PORTOS_PREGATE_SHELLCHECK_VERSION;
    delete base.SHELLCHECK_BIN;
    return spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/run-shellcheck.js'), 'scripts/db.sh'], {
      cwd: REPO_ROOT, encoding: 'utf8', env: { ...base, ...env },
    });
  };
  const notes = (stdout) => stdout.split('\n').filter((line) => line.includes('hosted CI last used'));

  it('prints no note when the standalone probe matches the hosted version', () => {
    const result = launch({ SHELLCHECK_BIN: fakeShellcheck(`version: ${SHELLCHECK_HOSTED_VERSION}`) });
    expect(result.status).toBe(0);
    expect(notes(result.stdout)).toEqual([]);
  });

  it('prints one console.log note for a differing version and still exits by the findings alone', () => {
    const result = launch({ SHELLCHECK_BIN: fakeShellcheck(`version: ${DRIFTED_VERSION}`) });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(notes(result.stdout)).toHaveLength(1);
    expect(notes(result.stdout)[0]).toContain(DRIFTED_VERSION);
    expect(notes(result.stdout)[0]).toContain(SHELLCHECK_HOSTED_VERSION);
  });

  it('reports an unparseable version as unknown on the standalone path', () => {
    const result = launch({ SHELLCHECK_BIN: fakeShellcheck('shellcheck: no version line') });
    expect(result.status).toBe(0);
    expect(notes(result.stdout)).toHaveLength(1);
    expect(notes(result.stdout)[0]).toContain('unknown');
  });

  it('uses the version pregate already probed and does not probe again', () => {
    // A second probe would read the hosted version here and print no note.
    const bin = fakeShellcheck(`version: ${SHELLCHECK_HOSTED_VERSION}`);
    const probed = launch({ PORTOS_PREGATE_SHELLCHECK_BIN: bin, PORTOS_PREGATE_SHELLCHECK_VERSION: DRIFTED_VERSION });
    expect(probed.status).toBe(0);
    expect(notes(probed.stdout)).toHaveLength(1);
    const unknown = launch({ PORTOS_PREGATE_SHELLCHECK_BIN: bin, PORTOS_PREGATE_SHELLCHECK_VERSION: '' });
    expect(notes(unknown.stdout)[0]).toContain('unknown');
    const matched = launch({ PORTOS_PREGATE_SHELLCHECK_BIN: bin, PORTOS_PREGATE_SHELLCHECK_VERSION: SHELLCHECK_HOSTED_VERSION });
    expect(notes(matched.stdout)).toEqual([]);
  });

  it('remaps composite action diagnostics to the source YAML path/line and cleans up temp files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shellcheck-composite-'));
    roots.push(dir);
    const isolatedTmp = join(dir, 'tmp');
    mkdirSync(isolatedTmp, { recursive: true });
    const bin = join(dir, 'shellcheck');
    writeFileSync(bin, [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then',
      `  printf 'version: %s\\n' '${SHELLCHECK_HOSTED_VERSION}'`,
      '  exit 0',
      'fi',
      'printf "In %s line 2:\\necho \\$TARGET\\n     ^-----^ SC2086 (info): Double quote.\\n" "$1"',
      'exit 1',
      '',
    ].join('\n'));
    chmodSync(bin, 0o755);

    const base = { ...process.env, CI_LINT_MODE: 'files', TMPDIR: isolatedTmp, TMP: isolatedTmp, TEMP: isolatedTmp };
    delete base.PORTOS_PREGATE_SHELLCHECK_BIN;
    delete base.PORTOS_PREGATE_SHELLCHECK_VERSION;
    const result = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts/run-shellcheck.js'), 'scripts/fixtures/shellcheck/unquoted-composite-action.yml'],
      { cwd: REPO_ROOT, encoding: 'utf8', env: { ...base, SHELLCHECK_BIN: bin } },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('In scripts/fixtures/shellcheck/unquoted-composite-action.yml line 17:');
    expect(result.stdout).toContain('SC2086');
    expect(readdirSync(isolatedTmp)).toEqual([]);
  });

  it('extracts flow-style, detached-dash, and folded composite action steps and fails closed on unsupported YAML', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shellcheck-yaml-forms-'));
    roots.push(dir);
    const isolatedTmp = join(dir, 'tmp');
    mkdirSync(isolatedTmp, { recursive: true });

    const actionPath = join(dir, 'tricky-action.yml');
    writeFileSync(actionPath, [
      'name: Tricky',
      'inputs:',
      '  x:',
      '    required: true',
      'runs:',
      '  using: composite',
      '  steps:',
      "    - { shell: bash, run: 'echo $X' }",
      '    -',
      '      shell: bash',
      '      run: >',
      '        echo',
      '        $Y',
      '',
      '        echo $Z',
      '',
    ].join('\n'));

    // Fake shellcheck that records each extracted temp script's contents and reports line 2/3.
    const capturedPath = join(dir, 'captured.txt');
    const bin = join(dir, 'shellcheck');
    writeFileSync(bin, [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then',
      `  printf 'version: %s\\n' '${SHELLCHECK_HOSTED_VERSION}'`,
      '  exit 0',
      'fi',
      `for f in "$@"; do printf '===\\n' >> '${capturedPath}'; cat "$f" >> '${capturedPath}'; done`,
      'printf "In %s line 2:\\nSC2086\\n" "$1"',
      'printf "In %s line 3:\\nSC2086\\n" "$2"',
      'exit 1',
      '',
    ].join('\n'));
    chmodSync(bin, 0o755);

    const base = { ...process.env, CI_LINT_MODE: 'files', TMPDIR: isolatedTmp, TMP: isolatedTmp, TEMP: isolatedTmp };
    delete base.PORTOS_PREGATE_SHELLCHECK_BIN;
    delete base.PORTOS_PREGATE_SHELLCHECK_VERSION;
    const result = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts/run-shellcheck.js'), actionPath],
      { cwd: REPO_ROOT, encoding: 'utf8', env: { ...base, SHELLCHECK_BIN: bin } },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('line 8:');
    expect(result.stdout).toContain('line 15:');
    expect(readdirSync(isolatedTmp)).toEqual([]);
    const captured = readFileSync(capturedPath, 'utf8');
    expect(captured).toContain('#!/usr/bin/env bash\necho $X\n');
    expect(captured).toContain('#!/usr/bin/env bash\necho $Y\necho $Z\n');

    const badPath = join(dir, 'bad-action.yml');
    writeFileSync(badPath, 'name: Bad\nruns:\n  using: composite\n  steps:\n    - &a { shell: bash, run: echo hi }\n');
    const badResult = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts/run-shellcheck.js'), badPath],
      { cwd: REPO_ROOT, encoding: 'utf8', env: { ...base, SHELLCHECK_BIN: bin } },
    );
    expect(badResult.status).toBe(1);
    expect(badResult.stderr).toContain('tags and anchors');
  });
});
