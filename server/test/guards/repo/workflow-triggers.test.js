import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
const WORKFLOW_FILES = readdirSync(WORKFLOWS_DIR).filter((name) => /\.ya?ml$/i.test(name)).sort();

// GitHub restricts this trigger by default on public repositories, so a workflow
// using it ends in `startup_failure` before any job condition is read (#25503).
// It also hands fork-authored PRs a writable token.
const usesTargetTrigger = (yaml) => yaml.split('\n')
  .some((line) => /\bpull_request_target\b/.test(line.replace(/(^|\s)#.*$/, '')));

describe('GitHub Actions trigger contract', () => {
  it('no workflow uses pull_request_target', () => {
    expect(WORKFLOW_FILES.length).toBeGreaterThan(0);
    const offenders = WORKFLOW_FILES.filter((name) => usesTargetTrigger(readText(join(WORKFLOWS_DIR, name))));
    expect(offenders).toEqual([]);
  });

  it('detects every trigger spelling and ignores comments', () => {
    expect(usesTargetTrigger('on:\n  pull_request_target:\n')).toBe(true);
    expect(usesTargetTrigger('on: [push, pull_request_target]')).toBe(true);
    expect(usesTargetTrigger('# pull_request_target is restricted\non: pull_request')).toBe(false);
    expect(usesTargetTrigger('on: pull_request # not pull_request_target')).toBe(false);
  });
});
