import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  getDocumentSteps,
  getKeyLine,
  listYamlFiles,
  parseGitHubActionsYaml,
} from '../../../../scripts/lib/githubActionsYaml.js';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
const ACTIONS_DIR = join(REPO_ROOT, '.github/actions');

const WORKFLOW_FILES = listYamlFiles(WORKFLOWS_DIR);
const ACTION_FILES = listYamlFiles(ACTIONS_DIR);

/**
 * Scan a workflow or composite action YAML document for any step calling
 * `actions/cache/save` without a step-level `continue-on-error: true`.
 */
function findUnguardedCacheSaves(yaml) {
  const { doc, locations, violations: parseViolations } = parseGitHubActionsYaml(yaml);
  if (parseViolations.length > 0) return parseViolations;

  const { steps, violations } = getDocumentSteps(doc, locations);
  for (const { step, line } of steps) {
    if (typeof step.uses !== 'string' || !/^actions\/cache\/save(?:@|$)/.test(step.uses)) continue;
    const usesLine = getKeyLine(locations, step, 'uses', line);
    const name = Object.hasOwn(step, 'name') && step.name !== null && step.name !== undefined
      ? String(step.name)
      : '';
    if (step['continue-on-error'] !== true) {
      violations.push({ line: usesLine, name });
    }
  }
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

  it('catches flow-style cache saves, detached items, string true, and fails closed on malformed YAML', () => {
    const flowUnguarded = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - { name: Flow save, uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 }',
    ].join('\n');
    expect(findUnguardedCacheSaves(flowUnguarded)).toEqual([{ line: 4, name: 'Flow save' }]);

    const flowGuarded = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - { name: Flow safe, uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9, continue-on-error: true }',
    ].join('\n');
    expect(findUnguardedCacheSaves(flowGuarded)).toEqual([]);

    const quotedTrue = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - name: Quoted true',
      "        continue-on-error: 'true'",
      '        uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9',
    ].join('\n');
    expect(findUnguardedCacheSaves(quotedTrue)).toEqual([{ line: 6, name: 'Quoted true' }]);

    const detachedUnguarded = [
      'runs:',
      '  using: composite',
      '  steps:',
      '    -',
      '        name: Detached save',
      '        uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9',
    ].join('\n');
    expect(findUnguardedCacheSaves(detachedUnguarded)).toEqual([{ line: 6, name: 'Detached save' }]);

    const malformed = 'jobs:\n  test:\n    steps: [unclosed';
    expect(findUnguardedCacheSaves(malformed)).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/YAML parse error:/) }),
    ]);
  });
});
