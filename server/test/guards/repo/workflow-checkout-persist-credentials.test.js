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

const CHECKOUT_USES = /^uses:\s*["']?actions\/checkout(?:@[^"'\s#]+)?["']?(?:\s+#.*)?$/;
const WITH_HEADER = /^with:\s*(?:#.*)?$/;
const PERSIST_CREDENTIALS_FALSE = /^persist-credentials:\s*false(?:\s+#.*)?$/;
const BLOCK_SCALAR_HEADER = /:\s*[|>][+-]?\d*(?:\s+#.*)?$/;

/**
 * Scan a workflow or composite action YAML document for any step calling
 * `actions/checkout` without `persist-credentials: false` inside its `with:` block.
 */
function findUnprotectedCheckouts(yaml) {
  const lines = yaml.split(/\r?\n/);
  const violations = [];
  let blockScalarIndent = null;
  let step = null;

  const flushStep = () => {
    if (step?.usesLine && !step.persistCredentialsFalse) {
      violations.push({ line: step.usesLine, name: step.name });
    }
    step = null;
  };

  const inspectStepField = (field, lineNumber) => {
    step.inWith = false;
    step.withKeyIndent = null;
    if (CHECKOUT_USES.test(field)) {
      step.usesLine = lineNumber;
    } else if (WITH_HEADER.test(field)) {
      step.inWith = true;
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
          inWith: false,
          withKeyIndent: null,
          persistCredentialsFalse: false,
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
      if (indent === step.keyIndent) {
        inspectStepField(trimmed, i + 1);
      } else if (step.inWith && indent > step.keyIndent) {
        if (step.withKeyIndent === null) step.withKeyIndent = indent;
        if (indent === step.withKeyIndent && PERSIST_CREDENTIALS_FALSE.test(trimmed)) {
          step.persistCredentialsFalse = true;
        }
      }
    }

    if (BLOCK_SCALAR_HEADER.test(trimmed)) {
      blockScalarIndent = indent;
    }
  }

  flushStep();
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
});
