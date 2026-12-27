import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  getDocumentSteps,
  getKeyLine,
  isPlainObject,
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
 * `actions/checkout` without `persist-credentials: false` inside its `with:` block.
 */
function findUnprotectedCheckouts(yaml) {
  const { doc, locations, violations: parseViolations } = parseGitHubActionsYaml(yaml);
  if (parseViolations.length > 0) return parseViolations;

  const { steps, violations } = getDocumentSteps(doc, locations);
  for (const { step, line } of steps) {
    if (typeof step.uses !== 'string' || !/^actions\/checkout(?:@|$)/.test(step.uses)) continue;
    const usesLine = getKeyLine(locations, step, 'uses', line);
    const name = Object.hasOwn(step, 'name') && step.name !== null && step.name !== undefined
      ? String(step.name)
      : '';
    const withProps = isPlainObject(step.with) ? step.with : null;
    const persist = withProps && Object.hasOwn(withProps, 'persist-credentials')
      ? withProps['persist-credentials']
      : undefined;
    if (persist !== false && persist !== 'false') {
      violations.push({ line: usesLine, name });
    }
  }
  return violations;
}

describe('GitHub Actions checkout persist-credentials contract', () => {
  it('sets persist-credentials: false on every actions/checkout step in workflows and composite actions', () => {
    expect(WORKFLOW_FILES.length).toBeGreaterThan(0);
    expect(ACTION_FILES.length).toBeGreaterThan(0);
    for (const filename of [...WORKFLOW_FILES, ...ACTION_FILES]) {
      const yaml = readText(filename);
      expect(findUnprotectedCheckouts(yaml), relative(REPO_ROOT, filename)).toEqual([]);
    }
  });

  it('flags actions/checkout steps missing persist-credentials: false and allows protected ones', () => {
    const passing = [
      '  steps:',
      '    - name: Checkout repository',
      '      uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '      with:',
      '        fetch-depth: 2',
      '        persist-credentials: false # avoid leaving token in .git/config',
    ].join('\n');
    expect(findUnprotectedCheckouts(passing)).toEqual([]);

    const passingWithBeforeUses = [
      '  steps:',
      '    - name: Checkout repository',
      '      with:',
      '        persist-credentials: false',
      '      uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    ].join('\n');
    expect(findUnprotectedCheckouts(passingWithBeforeUses)).toEqual([]);

    const otherAction = [
      '  steps:',
      '    - name: Setup Node',
      '      uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      '      with:',
      '        node-version: 26.x',
    ].join('\n');
    expect(findUnprotectedCheckouts(otherAction)).toEqual([]);

    const blockScalarMention = [
      'description: >-',
      '  The job checks out the repository with actions/checkout.',
      'runs:',
      '  using: composite',
      '  steps:',
      '    - name: Echo example',
      '      run: |',
      '        - uses: actions/checkout@v7',
    ].join('\n');
    expect(findUnprotectedCheckouts(blockScalarMention)).toEqual([]);

    const missingWith = [
      '  steps:',
      '    - name: Checkout repository',
      '      uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    ].join('\n');
    expect(findUnprotectedCheckouts(missingWith)).toEqual([{ line: 3, name: 'Checkout repository' }]);

    const missingSettingInWith = [
      '  steps:',
      '    - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '      with:',
      '        fetch-depth: 2',
    ].join('\n');
    expect(findUnprotectedCheckouts(missingSettingInWith)).toEqual([{ line: 2, name: '' }]);

    const persistTrue = [
      '  steps:',
      '    - name: Checkout repository',
      '      uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '      with:',
      '        persist-credentials: true',
    ].join('\n');
    expect(findUnprotectedCheckouts(persistTrue)).toEqual([{ line: 3, name: 'Checkout repository' }]);

    const commentedOut = [
      '  steps:',
      '    - name: Checkout repository',
      '      uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '      with:',
      '        # persist-credentials: false',
      '        fetch-depth: 2',
    ].join('\n');
    expect(findUnprotectedCheckouts(commentedOut)).toEqual([{ line: 3, name: 'Checkout repository' }]);

    const stepLevelPlacement = [
      '  steps:',
      '    - name: Checkout repository',
      '      uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '      persist-credentials: false',
    ].join('\n');
    expect(findUnprotectedCheckouts(stepLevelPlacement)).toEqual([{ line: 3, name: 'Checkout repository' }]);

    const envPlacement = [
      '  steps:',
      '    - name: Checkout repository',
      '      uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '      env:',
      '        persist-credentials: false',
    ].join('\n');
    expect(findUnprotectedCheckouts(envPlacement)).toEqual([{ line: 3, name: 'Checkout repository' }]);
  });

  it('catches flow-style checkouts, handles quoted false and flow with blocks, and fails closed on malformed YAML', () => {
    const flowMissingWith = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - { name: Flow checkout, uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 }',
    ].join('\n');
    expect(findUnprotectedCheckouts(flowMissingWith)).toEqual([{ line: 4, name: 'Flow checkout' }]);

    const flowProtected = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - { name: Flow safe, uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1, with: { persist-credentials: false } }',
      "      - { name: Quoted false, uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1, with: { persist-credentials: 'false' } }",
    ].join('\n');
    expect(findUnprotectedCheckouts(flowProtected)).toEqual([]);

    const detachedUnprotected = [
      'jobs:',
      '  test:',
      '    steps:',
      '      -',
      '          name: Detached checkout',
      '          uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
    ].join('\n');
    expect(findUnprotectedCheckouts(detachedUnprotected)).toEqual([{ line: 6, name: 'Detached checkout' }]);

    const malformed = 'jobs:\n  test:\n    steps: [unclosed';
    expect(findUnprotectedCheckouts(malformed)).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/YAML parse error:/) }),
    ]);
  });
});
