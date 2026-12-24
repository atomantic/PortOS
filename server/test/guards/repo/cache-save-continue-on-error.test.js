import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
const ACTIONS_DIR = join(REPO_ROOT, '.github/actions');

function listYamlFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return listYamlFiles(path);
    return entry.isFile() && /\.ya?ml$/i.test(entry.name) ? [path] : [];
  }).sort();
}

const WORKFLOW_FILES = listYamlFiles(WORKFLOWS_DIR);
const ACTION_FILES = listYamlFiles(ACTIONS_DIR);

const CACHE_SAVE_USES = /^uses:\s*["']?actions\/cache\/save(?:@[^"'\s#]+)?["']?(?:\s+#.*)?$/;
const CONTINUE_ON_ERROR_TRUE = /^continue-on-error:\s*true(?:\s+#.*)?$/;
const BLOCK_SCALAR_HEADER = /:\s*[|>][+-]?\d*(?:\s+#.*)?$/;

/**
 * Scan a workflow or composite action YAML document for any step calling
 * `actions/cache/save` without a step-level `continue-on-error: true`.
 */
function findUnguardedCacheSaves(yaml) {
  const lines = yaml.split(/\r?\n/);
  const violations = [];
  let blockScalarIndent = null;
  let step = null;

  const flushStep = () => {
    if (step?.usesLine && !step.continueOnError) {
      violations.push({ line: step.usesLine, name: step.name });
    }
    step = null;
  };

  const inspectStepField = (field, lineNumber) => {
    if (CACHE_SAVE_USES.test(field)) {
      step.usesLine = lineNumber;
    } else if (CONTINUE_ON_ERROR_TRUE.test(field)) {
      step.continueOnError = true;
    } else if (/^name:\s*/.test(field)) {
      step.name = field.replace(/^name:\s*/, '').replace(/\s+#.*$/, '').trim();
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = line.length - line.trimStart().length;

    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }

    if (step && indent <= step.indent) {
      flushStep();
    }

    const itemMatch = line.match(/^(\s*)-(?:\s+(.*))?$/);
    if (itemMatch) {
      const itemIndent = itemMatch[1].length;
      const rawRest = itemMatch[2] ?? '';
      const rest = rawRest.trim();
      if (!step) {
        const keyIndent = rest ? line.length - rawRest.length : null;
        step = {
          indent: itemIndent,
          keyIndent,
          usesLine: null,
          continueOnError: false,
          name: '',
        };
        if (rest) inspectStepField(rest, i + 1);
      }
      if (rest && BLOCK_SCALAR_HEADER.test(rest)) {
        blockScalarIndent = step.keyIndent ?? itemIndent;
      }
      continue;
    }

    if (step) {
      if (step.keyIndent === null) step.keyIndent = indent;
      if (indent === step.keyIndent) inspectStepField(trimmed, i + 1);
    }

    if (BLOCK_SCALAR_HEADER.test(trimmed)) {
      blockScalarIndent = indent;
    }
  }

  flushStep();
  return violations;
}

describe('GitHub Actions cache save continue-on-error contract', () => {
  it('sets continue-on-error: true on every actions/cache/save step in workflows and composite actions', () => {
    expect(WORKFLOW_FILES.length).toBeGreaterThan(0);
    expect(ACTION_FILES.length).toBeGreaterThan(0);
    for (const filename of [...WORKFLOW_FILES, ...ACTION_FILES]) {
      const yaml = readText(filename);
      expect(findUnguardedCacheSaves(yaml), relative(REPO_ROOT, filename)).toEqual([]);
    }
  });

  it('flags actions/cache/save steps missing continue-on-error: true and allows guarded ones', () => {
    const passingBefore = [
      '  steps:',
      '    - name: Save cache',
      '      continue-on-error: true',
      '      uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '      with:',
      '        path: /tmp/cache',
      '        key: test-key',
    ].join('\n');
    expect(findUnguardedCacheSaves(passingBefore)).toEqual([]);

    const passingAfter = [
      '  steps:',
      '    - uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '      with:',
      '        path: /tmp/cache',
      '        key: test-key',
      '      continue-on-error: true # ignore 409 conflicts',
    ].join('\n');
    expect(findUnguardedCacheSaves(passingAfter)).toEqual([]);

    const restoreOnly = [
      '  steps:',
      '    - name: Restore cache',
      '      uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '      with:',
      '        path: /tmp/cache',
      '        key: test-key',
    ].join('\n');
    expect(findUnguardedCacheSaves(restoreOnly)).toEqual([]);

    const blockScalarMention = [
      'description: >-',
      '  The job saves it afterwards with actions/cache/save.',
      'runs:',
      '  using: composite',
      '  steps:',
      '    - name: Echo example',
      '      run: |',
      '        - uses: actions/cache/save@v6',
    ].join('\n');
    expect(findUnguardedCacheSaves(blockScalarMention)).toEqual([]);

    const missingGuard = [
      '  steps:',
      '    - name: Save cache',
      '      uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '      with:',
      '        path: /tmp/cache',
      '        key: test-key',
    ].join('\n');
    expect(findUnguardedCacheSaves(missingGuard)).toEqual([{ line: 3, name: 'Save cache' }]);

    const falseGuard = [
      '  steps:',
      '    - name: Save cache',
      '      continue-on-error: false',
      '      uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
    ].join('\n');
    expect(findUnguardedCacheSaves(falseGuard)).toEqual([{ line: 4, name: 'Save cache' }]);

    const commentedGuard = [
      '  steps:',
      '    - name: Save cache',
      '      # continue-on-error: true',
      '      uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
    ].join('\n');
    expect(findUnguardedCacheSaves(commentedGuard)).toEqual([{ line: 4, name: 'Save cache' }]);

    const nestedWithGuard = [
      '  steps:',
      '    - name: Save cache',
      '      uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '      with:',
      '        continue-on-error: true',
    ].join('\n');
    expect(findUnguardedCacheSaves(nestedWithGuard)).toEqual([{ line: 3, name: 'Save cache' }]);
  });
});
