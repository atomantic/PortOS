import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';
import { workflowJobs } from '../../../../scripts/lib/workflowJobs.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
const WORKFLOW_FILES = readdirSync(WORKFLOWS_DIR).filter((name) => /\.ya?ml$/i.test(name)).sort();

function findJobsMissingTimeout(jobs) {
  return Object.entries(jobs)
    // GitHub rejects timeout-minutes on a job that only calls a reusable workflow.
    .filter(([, body]) => !/^ {4}uses:/m.test(body))
    .filter(([, body]) => !/^ {4}timeout-minutes:\s*[1-9]\d*\s*$/m.test(body))
    .map(([id]) => id);
}

// A hung Vitest worker or child process otherwise holds a runner for GitHub's
// 360-minute default and stalls the required gate jobs behind it.
describe('GitHub Actions job timeout contract', () => {
  it('discovers workflow files under .github/workflows/', () => {
    expect(WORKFLOW_FILES.length).toBeGreaterThan(0);
  });

  describe.each(WORKFLOW_FILES)('%s job timeouts', (file) => {
    const jobs = workflowJobs(readText(join(WORKFLOWS_DIR, file)));

    it('gives every non-reusable job an integer timeout-minutes', () => {
      expect(Object.keys(jobs).length).toBeGreaterThan(0);
      expect(findJobsMissingTimeout(jobs)).toEqual([]);
    });
  });

  it('flags missing or invalid timeouts and skips reusable caller jobs', () => {
    const yaml = [
      'name: Sample',
      'on: push',
      'jobs:',
      '  valid:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 15',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '  missing:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '  zero-timeout:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 0',
      '  non-integer:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10.5',
      '  commented:',
      '    runs-on: ubuntu-latest',
      '    # timeout-minutes: 10',
      '  reusable-caller:',
      '    uses: ./.github/workflows/ci.yml',
    ].join('\n');

    expect(findJobsMissingTimeout(workflowJobs(yaml))).toEqual([
      'missing',
      'zero-timeout',
      'non-integer',
      'commented',
    ]);
  });
});

// A step-level timeout fails the step and keeps its log; only the job-level
// timeout cancels the job and loses it (#10415).
describe('ci.yml Windows server test step', () => {
  const body = workflowJobs(readText(join(WORKFLOWS_DIR, 'ci.yml')));
  const text = Object.values(body).find((b) => b.includes('name: Run server tests on Windows'));

  it('has its own timeout-minutes below the job timeout', () => {
    const step = text.split('- name: Run server tests on Windows')[1].split(/\n {6}- name:/)[0];
    const stepMin = Number(/^ {8}timeout-minutes:\s*(\d+)\s*$/m.exec(step)?.[1]);
    const jobMin = Number(/^ {4}timeout-minutes:\s*(\d+)\s*$/m.exec(text)?.[1]);
    expect(stepMin).toBeGreaterThan(0);
    expect(stepMin).toBeLessThan(jobMin);
  });
});
