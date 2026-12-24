import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
const ACTIONS_DIR = join(REPO_ROOT, '.github/actions');

const EVENT_GUARD = "github.event_name != 'pull_request'";
const DEFAULT_BRANCH_GUARD = "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";

function listYamlFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return listYamlFiles(path);
    return entry.isFile() && /\.ya?ml$/i.test(entry.name) ? [path] : [];
  }).sort();
}

const WORKFLOW_FILES = listYamlFiles(WORKFLOWS_DIR);
const ACTION_FILES = listYamlFiles(ACTIONS_DIR);

/** Extract individual step blocks from every `steps:` section in a workflow or composite action YAML. */
function extractSteps(yaml) {
  const lines = yaml.split('\n');
  const steps = [];
  let inSteps = false;
  let stepsIndent = -1;
  let stepIndent = -1;
  let current = null;

  const flush = () => {
    if (current) {
      steps.push(current);
      current = null;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      if (current) current.lines.push(line);
      continue;
    }

    const indent = line.length - line.trimStart().length;

    if (inSteps) {
      if (stepIndent === -1) {
        if (indent >= stepsIndent && trimmed.startsWith('- ')) {
          stepIndent = indent;
          current = { startLine: i + 1, indent: stepIndent, lines: [line] };
          continue;
        }
        inSteps = false;
      } else if (indent < stepIndent) {
        flush();
        inSteps = false;
        stepIndent = -1;
      } else if (indent === stepIndent && trimmed.startsWith('- ')) {
        flush();
        current = { startLine: i + 1, indent: stepIndent, lines: [line] };
        continue;
      } else {
        current.lines.push(line);
        continue;
      }
    }

    if (/^steps:\s*(?:#.*)?$/.test(trimmed)) {
      inSteps = true;
      stepsIndent = indent;
      stepIndent = -1;
    }
  }
  flush();
  return steps;
}

/** Parse `uses`, `if`, and `with` keys from a single step block. */
function parseStep(step) {
  let uses = null;
  let ifExpr = null;
  const withProps = {};
  const propIndent = step.indent + 2;

  for (let i = 0; i < step.lines.length; i += 1) {
    const line = step.lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = line.length - line.trimStart().length;
    const isStepHeader = i === 0 && indent === step.indent && trimmed.startsWith('- ');
    if (!isStepHeader && indent !== propIndent) continue;

    const content = isStepHeader ? trimmed.slice(2).trimStart() : trimmed;

    const usesMatch = content.match(/^uses:\s*(["']?)([^"'#\s]+)\1/);
    if (usesMatch) {
      uses = usesMatch[2];
      continue;
    }

    const ifMatch = content.match(/^if:\s*(.*)$/);
    if (ifMatch) {
      const rawValue = ifMatch[1].trim();
      if (/^[>|][+-]?$/.test(rawValue)) {
        const parts = [];
        for (let j = i + 1; j < step.lines.length; j += 1) {
          const next = step.lines[j];
          const nextTrimmed = next.trim();
          if (!nextTrimmed) continue;
          const nextIndent = next.length - next.trimStart().length;
          if (nextIndent <= propIndent) break;
          parts.push(nextTrimmed);
          i = j;
        }
        ifExpr = parts.join(' ');
      } else {
        ifExpr = rawValue;
      }
      continue;
    }

    if (/^with:\s*(?:#.*)?$/.test(content)) {
      let withKeyIndent = -1;
      for (let j = i + 1; j < step.lines.length; j += 1) {
        const next = step.lines[j];
        const nextTrimmed = next.trim();
        if (!nextTrimmed || nextTrimmed.startsWith('#')) continue;
        const nextIndent = next.length - next.trimStart().length;
        if (nextIndent <= propIndent) break;
        if (withKeyIndent === -1) withKeyIndent = nextIndent;
        if (nextIndent === withKeyIndent) {
          const propMatch = nextTrimmed.match(/^([A-Za-z0-9_-]+):\s*(.*?)\s*(?:#.*)?$/);
          if (propMatch) {
            withProps[propMatch[1]] = propMatch[2].replace(/^(['"])(.*)\1$/, '$2');
          }
        }
        i = j;
      }
    }
  }

  return { line: step.startLine, uses, ifExpr, withProps };
}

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
  const violations = [];
  for (const rawStep of extractSteps(yaml)) {
    const step = parseStep(rawStep);
    if (!step.uses) continue;

    if (/^actions\/cache(?:\/save)?(?:@|$)/.test(step.uses)) {
      if (!step.ifExpr) {
        violations.push({ line: step.line, uses: step.uses, reason: 'cache write step is missing an if guard' });
      } else if (!step.ifExpr.includes(EVENT_GUARD)) {
        violations.push({ line: step.line, uses: step.uses, reason: `cache write step must require ${EVENT_GUARD}` });
      } else if (!step.ifExpr.includes(DEFAULT_BRANCH_GUARD)) {
        violations.push({ line: step.line, uses: step.uses, reason: `cache write step must require ${DEFAULT_BRANCH_GUARD}` });
      } else if (hasTopLevelOr(step.ifExpr)) {
        violations.push({ line: step.line, uses: step.uses, reason: 'cache write step guard must not use a top-level || disjunction' });
      }
      continue;
    }

    if (/^actions\/setup-node(?:@|$)/.test(step.uses)) {
      if ('cache' in step.withProps) {
        violations.push({ line: step.line, uses: step.uses, reason: 'actions/setup-node must not set cache:' });
      } else if (step.withProps['package-manager-cache'] !== 'false') {
        violations.push({ line: step.line, uses: step.uses, reason: 'actions/setup-node must set package-manager-cache: false' });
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

  it('allows actions/cache/restore, default-branch gated writes, and setup-node with package-manager-cache: false', () => {
    const valid = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      '        with:',
      '          node-version: 26.x',
      '          package-manager-cache: false',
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
