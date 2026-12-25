import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
const WORKFLOW_FILES = readdirSync(WORKFLOWS_DIR).filter((name) => /\.ya?ml$/i.test(name)).sort();

const stripComment = (line) => line.replace(/(^|\s)#.*$/, '');

/**
 * Extract the top-level `concurrency:` block (inline value or indented child lines),
 * returning null when a workflow omits top-level concurrency.
 */
function extractTopLevelConcurrency(yaml) {
  const lines = yaml.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const clean = stripComment(lines[i]);
    const match = clean.match(/^concurrency:(.*)$/);
    if (!match) continue;
    const inlineValue = match[1].trim();
    if (inlineValue) return { inline: inlineValue, lines: [] };
    const blockLines = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = stripComment(lines[j]);
      if (!next.trim()) continue;
      if (!/^\s+/.test(next)) break;
      blockLines.push(next);
    }
    return { inline: '', lines: blockLines };
  }
  return null;
}

/** True when a workflow declares a non-empty top-level `concurrency` block. */
function hasTopLevelConcurrency(yaml) {
  const block = extractTopLevelConcurrency(yaml);
  if (!block) return false;
  if (block.inline) return true;
  return block.lines.some((line) => /^\s+group:\s*\S+/.test(line));
}

/**
 * Verify auto-reviewer.yml retains its PR-scoped serialization, draft filter,
 * and paginated review lookup guards.
 */
function findAutoReviewerGuardViolations(yaml) {
  const violations = [];
  const concurrency = extractTopLevelConcurrency(yaml);
  if (!concurrency) {
    violations.push('missing top-level concurrency block');
  } else {
    const hasPrGroup = concurrency.lines.some((line) =>
      /^\s+group:\s*auto-reviewer-\$\{\{\s*github\.event\.pull_request\.number\s*\}\}\s*$/.test(line),
    );
    if (!hasPrGroup) {
      violations.push('concurrency.group must be scoped to auto-reviewer-${{ github.event.pull_request.number }}');
    }
    const disablesCancel = concurrency.lines.some((line) => /^\s+cancel-in-progress:\s*false\s*$/.test(line));
    if (!disablesCancel) {
      violations.push('concurrency.cancel-in-progress must be false');
    }
  }

  const activeLines = yaml.split('\n').map(stripComment);
  const excludesDrafts = activeLines.some((line) => /!github\.event\.pull_request\.draft\b/.test(line));
  if (!excludesDrafts) {
    violations.push('request job condition must exclude draft PRs with !github.event.pull_request.draft');
  }

  const hasPaginatedSlurp = activeLines.some((line) =>
    /\bgh\s+api\b/.test(line) && /--paginate\b/.test(line) && /--slurp\b/.test(line),
  );
  if (!hasPaginatedSlurp) {
    violations.push('synchronize review lookup must pass both --paginate and --slurp to gh api');
  }

  return violations;
}

describe('GitHub Actions concurrency contract', () => {
  it('every workflow declares a top-level concurrency block', () => {
    expect(WORKFLOW_FILES.length).toBeGreaterThan(0);
    const missing = WORKFLOW_FILES.filter((name) => !hasTopLevelConcurrency(readText(join(WORKFLOWS_DIR, name))));
    expect(missing).toEqual([]);
  });

  it('rejects workflows that omit, comment out, or only job-scope concurrency', () => {
    expect(hasTopLevelConcurrency('name: Valid\nconcurrency:\n  group: pr-${{ github.ref }}\n')).toBe(true);
    expect(hasTopLevelConcurrency('name: ValidShorthand\nconcurrency: deploy-prod\n')).toBe(true);
    expect(hasTopLevelConcurrency('name: Missing\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: Commented\n# concurrency:\n#   group: test\njobs:\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: Empty\nconcurrency:\njobs:\n  build:\n    runs-on: ubuntu-latest\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: JobScopedOnly\njobs:\n  build:\n    concurrency:\n      group: job-only\n')).toBe(false);
  });
});

describe('auto-reviewer.yml workflow guards', () => {
  const autoReviewerYaml = readText(join(WORKFLOWS_DIR, 'auto-reviewer.yml'));

  it('retains concurrency, draft exclusion, and paginated slurp review lookup', () => {
    expect(findAutoReviewerGuardViolations(autoReviewerYaml)).toEqual([]);
  });

  it('fails when concurrency, draft filter, or pagination flags are dropped', () => {
    const withoutConcurrency = autoReviewerYaml.replace(
      /^concurrency:\n(?: {2}.*\n)+/m,
      '',
    );
    expect(findAutoReviewerGuardViolations(withoutConcurrency)).toContain('missing top-level concurrency block');

    const withCancelInProgress = autoReviewerYaml.replace(
      'cancel-in-progress: false',
      'cancel-in-progress: true',
    );
    expect(findAutoReviewerGuardViolations(withCancelInProgress)).toContain('concurrency.cancel-in-progress must be false');

    const withoutDraftGuard = autoReviewerYaml.replace(
      /!github\.event\.pull_request\.draft\s*&&\s*/,
      '',
    );
    expect(findAutoReviewerGuardViolations(withoutDraftGuard)).toContain(
      'request job condition must exclude draft PRs with !github.event.pull_request.draft',
    );

    const withoutPaginate = autoReviewerYaml.replace('--paginate ', '');
    expect(findAutoReviewerGuardViolations(withoutPaginate)).toContain(
      'synchronize review lookup must pass both --paginate and --slurp to gh api',
    );

    const withoutSlurp = autoReviewerYaml.replace(' --slurp', '');
    expect(findAutoReviewerGuardViolations(withoutSlurp)).toContain(
      'synchronize review lookup must pass both --paginate and --slurp to gh api',
    );
  });
});
