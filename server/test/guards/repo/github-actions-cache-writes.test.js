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

const EVENT_GUARD = "github.event_name != 'pull_request'";
const DEFAULT_BRANCH_GUARD = "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";

const WORKFLOW_FILES = listYamlFiles(WORKFLOWS_DIR);
const ACTION_FILES = listYamlFiles(ACTIONS_DIR);

/** True when `expr` contains a top-level `||` outside parentheses and single-quoted strings. */
function hasTopLevelOr(expr) {
  let depth = 0;
  let inSingleQuote = false;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (inSingleQuote) {
      if (ch === "'" && expr[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')' && depth > 0) {
      depth -= 1;
    } else if (depth === 0 && ch === '|' && expr[i + 1] === '|') {
      return true;
    }
  }
  return false;
}

function findCacheWriteViolations(yaml) {
  const { doc, locations, violations: parseViolations } = parseGitHubActionsYaml(yaml);
  if (parseViolations.length > 0) return parseViolations;

  const { steps, violations } = getDocumentSteps(doc, locations);
  for (const { step, line } of steps) {
    const uses = typeof step.uses === 'string' ? step.uses : null;
    if (!uses) continue;
    const usesLine = getKeyLine(locations, step, 'uses', line);

    if (/^actions\/cache(?:\/save)?(?:@|$)/.test(uses)) {
      const ifExpr = Object.hasOwn(step, 'if') && typeof step.if === 'string' ? step.if.trim() : '';
      if (!ifExpr) {
        violations.push({ line: usesLine, uses, reason: 'cache write step is missing an if guard' });
      } else if (!ifExpr.includes(EVENT_GUARD)) {
        violations.push({ line: usesLine, uses, reason: `cache write step must require ${EVENT_GUARD}` });
      } else if (!ifExpr.includes(DEFAULT_BRANCH_GUARD)) {
        violations.push({ line: usesLine, uses, reason: `cache write step must require ${DEFAULT_BRANCH_GUARD}` });
      } else if (hasTopLevelOr(ifExpr)) {
        violations.push({ line: usesLine, uses, reason: 'cache write step guard must not use a top-level || disjunction' });
      }
      continue;
    }

    if (/^actions\/setup-node(?:@|$)/.test(uses)) {
      if (Object.hasOwn(step, 'with') && step.with !== null && step.with !== undefined && !isPlainObject(step.with)) {
        violations.push({
          line: getKeyLine(locations, step, 'with', usesLine),
          uses,
          reason: 'actions/setup-node with: must be a mapping',
        });
        continue;
      }
      const withProps = isPlainObject(step.with) ? step.with : {};
      if (Object.hasOwn(withProps, 'cache')) {
        violations.push({ line: usesLine, uses, reason: 'actions/setup-node must not set cache:' });
      } else if (withProps['package-manager-cache'] !== false && withProps['package-manager-cache'] !== 'false') {
        violations.push({ line: usesLine, uses, reason: 'actions/setup-node must set package-manager-cache: false' });
      }
    }
  }
  return violations;
}

describe('GitHub Actions default-branch cache-write policy', () => {
  it('gates every cache write on the default branch and disables built-in setup-node caching', () => {
    expect(WORKFLOW_FILES.length).toBeGreaterThan(0);
    expect(ACTION_FILES.length).toBeGreaterThan(0);
    for (const filename of [...WORKFLOW_FILES, ...ACTION_FILES]) {
      const yaml = readText(filename);
      expect(findCacheWriteViolations(yaml), relative(REPO_ROOT, filename)).toEqual([]);
    }
  });

  it('rejects unguarded actions/cache, actions/cache/save, and setup-node cache fixtures', () => {
    const unguardedCache = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - name: Cache tool',
      "        if: github.event_name != 'pull_request'",
      '        uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
    ].join('\n');
    expect(findCacheWriteViolations(unguardedCache)).toHaveLength(1);

    const unguardedSave = [
      'runs:',
      '  using: composite',
      '  steps:',
      '    - name: Save cache',
      '      uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
    ].join('\n');
    expect(findCacheWriteViolations(unguardedSave)).toHaveLength(1);

    const bypassedOr = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - name: Bypassed save',
      `        if: ${EVENT_GUARD} && ${DEFAULT_BRANCH_GUARD} || github.event_name == 'workflow_dispatch'`,
      '        uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
    ].join('\n');
    expect(findCacheWriteViolations(bypassedOr)).toHaveLength(1);

    const setupNodeWithCache = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - name: Setup Node',
      '        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      '        with:',
      '          node-version: 24.15.0',
      '          cache: npm',
    ].join('\n');
    expect(findCacheWriteViolations(setupNodeWithCache)).toHaveLength(1);

    const setupNodeImplicitCache = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      '        with:',
      '          node-version: 26.x',
    ].join('\n');
    expect(findCacheWriteViolations(setupNodeImplicitCache)).toHaveLength(1);
  });

  it('catches flow steps, detached sequence items, 4-space step indents, and malformed YAML', () => {
    const flowStep = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - { name: Flow save, uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 }',
    ].join('\n');
    expect(findCacheWriteViolations(flowStep)).toEqual([
      expect.objectContaining({ line: 4, reason: 'cache write step is missing an if guard' }),
    ]);

    const detachedItem = [
      'jobs:',
      '  test:',
      '    steps:',
      '      -',
      '        name: Detached save',
      '        uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9',
    ].join('\n');
    expect(findCacheWriteViolations(detachedItem)).toEqual([
      expect.objectContaining({ line: 6, reason: 'cache write step is missing an if guard' }),
    ]);

    const fourSpaceIndent = [
      'jobs:',
      '  test:',
      '    steps:',
      '      -   name: Four-space setup-node',
      '          uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce',
      '          with:',
      '            node-version: 26.x',
    ].join('\n');
    expect(findCacheWriteViolations(fourSpaceIndent)).toEqual([
      expect.objectContaining({ line: 5, reason: 'actions/setup-node must set package-manager-cache: false' }),
    ]);

    const blockScalarStepsNoise = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - name: Print fake steps',
      '        run: |',
      '          steps:',
      '            - uses: actions/cache/save@v6',
      '      - name: Real unguarded save',
      '        uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9',
    ].join('\n');
    expect(findCacheWriteViolations(blockScalarStepsNoise)).toEqual([
      expect.objectContaining({ line: 9, reason: 'cache write step is missing an if guard' }),
    ]);

    const malformed = 'jobs:\n  test:\n    steps: [unclosed';
    expect(findCacheWriteViolations(malformed)).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/YAML parse error:/) }),
    ]);
  });

  it('allows actions/cache/restore, default-branch gated writes, and setup-node with boolean or string false', () => {
    const valid = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      '        with:',
      '          node-version: 26.x',
      '          package-manager-cache: false',
      '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      "        with: { node-version: 26.x, package-manager-cache: 'false' }",
      '      - name: Restore cache',
      '        uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '      - name: Save cache',
      `        if: ${EVENT_GUARD} && ${DEFAULT_BRANCH_GUARD}`,
      '        uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
      '      - name: Restore and save on default branch',
      `        if: ${EVENT_GUARD} && ${DEFAULT_BRANCH_GUARD}`,
      '        uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
    ].join('\n');
    expect(findCacheWriteViolations(valid)).toEqual([]);
  });
});
