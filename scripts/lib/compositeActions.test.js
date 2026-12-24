import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COMPOSITE_ACTION_FILE_RE,
  discoverCompositeActions,
  extractShellBlocks,
  isCompositeActionFile,
  parseCompositeAction,
  remapShellcheckOutput,
  selectCompositeActionFiles,
  shellDialect,
  writeExtractedShellBlocks,
} from './compositeActions.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..');

describe('compositeActions', () => {
  const roots = [];
  afterEach(() => {
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  it('recognizes and discovers shared composite action paths', () => {
    expect(COMPOSITE_ACTION_FILE_RE.test('.github/actions/db-tools/action.yml')).toBe(true);
    expect(isCompositeActionFile('.github/actions/foo/action.yaml')).toBe(true);
    expect(isCompositeActionFile('.github/workflows/ci.yml')).toBe(false);
    expect(isCompositeActionFile('scripts/fixtures/shellcheck/unquoted-composite-action.yml')).toBe(false);

    expect(selectCompositeActionFiles([
      '.github/actions/db-tools/action.yml',
      '.github/workflows/ci.yml',
      'scripts/db.sh',
    ])).toEqual(['.github/actions/db-tools/action.yml']);

    const discovered = discoverCompositeActions(REPO_ROOT);
    expect(discovered).toEqual(expect.arrayContaining([
      '.github/actions/db-tools/action.yml',
      '.github/actions/diff-base/action.yml',
      '.github/actions/publish-merged-memo/action.yml',
      '.github/actions/restore-memo-shard/action.yml',
      '.github/actions/setup-client/action.yml',
      '.github/actions/setup-server/action.yml',
    ]));
  });

  it('parses inputs, runs.using, single-line and block-scalar run steps with exact line numbers', () => {
    const yaml = [
      'name: Sample',
      'inputs:',
      '  shard:',
      '    required: true',
      '  mode:',
      '    default: fast',
      'runs:',
      '  using: composite',
      '  steps:',
      '    - name: Multi-line bash',
      '      shell: bash',
      '      env:',
      '        SHARD: ${{ inputs.shard }}',
      '      run: |',
      '        # bash comment',
      '        echo "$SHARD"',
      '',
      '    - name: Single-line sh',
      '      if: inputs.mode == \'fast\'',
      '      shell: sh',
      '      run: echo ok',
      '',
      '    - name: PowerShell step',
      '      shell: pwsh',
      '      run: Write-Host hi',
    ].join('\n');

    const parsed = parseCompositeAction(yaml);
    expect(parsed.using).toBe('composite');
    expect(parsed.usingLine).toBe(8);
    expect(parsed.inputNames).toEqual(['shard', 'mode']);
    expect(parsed.steps).toHaveLength(3);

    expect(parsed.steps[0]).toMatchObject({
      name: 'Multi-line bash',
      shell: 'bash',
      run: { content: '# bash comment\necho "$SHARD"', startLine: 15, isBlock: true },
      inputRefs: [{ name: 'shard', line: 13 }],
    });
    expect(parsed.steps[1]).toMatchObject({
      name: 'Single-line sh',
      shell: 'sh',
      run: { content: 'echo ok', startLine: 21, isBlock: false },
      inputRefs: [{ name: 'mode', line: 19 }],
    });

    const blocks = extractShellBlocks(yaml, '.github/actions/sample/action.yml');
    expect(blocks).toHaveLength(2);
    expect(blocks.map((b) => [b.dialect, b.startLine])).toEqual([
      ['bash', 15],
      ['sh', 21],
    ]);
  });

  it('recognizes bash and sh dialects and ignores non-POSIX shells', () => {
    expect(shellDialect('bash')).toBe('bash');
    expect(shellDialect('sh')).toBe('sh');
    expect(shellDialect('bash -e {0}')).toBe('bash');
    expect(shellDialect('pwsh')).toBeNull();
    expect(shellDialect('python')).toBeNull();
    expect(shellDialect(null)).toBeNull();
  });

  it('writes extracted shell blocks with shebangs and remaps shellcheck diagnostics to source lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'composite-extract-'));
    roots.push(dir);
    const blocks = [
      {
        sourcePath: '.github/actions/sample/action.yml',
        stepIndex: 0,
        stepName: 'Multi',
        shell: 'bash',
        dialect: 'bash',
        content: 'x="$1"\necho $x',
        startLine: 15,
      },
      {
        sourcePath: '.github/actions/sample/action.yml',
        stepIndex: 1,
        stepName: 'Single',
        shell: 'sh',
        dialect: 'sh',
        content: 'echo $y',
        startLine: 21,
      },
    ];
    const entries = writeExtractedShellBlocks(blocks, dir);
    expect(entries).toHaveLength(2);
    expect(existsSync(entries[0].tempPath)).toBe(true);
    expect(readFileSync(entries[0].tempPath, 'utf8')).toBe('#!/usr/bin/env bash\nx="$1"\necho $x\n');
    expect(readFileSync(entries[1].tempPath, 'utf8')).toBe('#!/bin/sh\necho $y\n');

    const rawOutput = [
      `In ${entries[0].tempPath} line 3:`,
      'echo $x',
      `In ${entries[1].tempPath} line 2:`,
      'echo $y',
    ].join('\n');

    expect(remapShellcheckOutput(rawOutput, entries)).toBe([
      'In .github/actions/sample/action.yml line 16:',
      'echo $x',
      'In .github/actions/sample/action.yml line 21:',
      'echo $y',
    ].join('\n'));
  });
});
