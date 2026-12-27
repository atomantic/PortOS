import { basename, join } from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  getDocumentSteps,
  getKeyLine,
  getWorkflowJobs,
  listYamlFiles,
  parseWorkflowYaml,
} from '../../../../scripts/lib/githubActionsYaml.js';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
const WORKFLOW_FILES = listYamlFiles(WORKFLOWS_DIR).map((path) => basename(path));

function isPositiveInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function findTimeoutViolations(yaml, file) {
  const { doc, locations, violations: parseViolations } = parseWorkflowYaml(yaml, file);
  if (parseViolations.length > 0) return parseViolations;

  const { jobs, violations } = getWorkflowJobs(doc, locations, { file, required: true });
  for (const { id, job, line } of jobs) {
    // GitHub rejects timeout-minutes on a job that only calls a reusable workflow.
    if (Object.hasOwn(job, 'uses')) continue;
    const timeout = job['timeout-minutes'];
    if (!isPositiveInteger(timeout)) {
      const timeoutLine = Object.hasOwn(job, 'timeout-minutes')
        ? getKeyLine(locations, job, 'timeout-minutes', line)
        : line;
      violations.push({
        ...(file === undefined ? {} : { file }),
        jobId: id,
        line: timeoutLine,
        reason: `job "${id}" must declare a positive integer timeout-minutes`,
      });
    }
  }
  return violations;
}

// A hung Vitest worker or child process otherwise holds a runner for GitHub's
// 360-minute default and stalls the required gate jobs behind it.
describe('GitHub Actions job timeout contract', () => {
  it('discovers workflow files under .github/workflows/', () => {
    expect(WORKFLOW_FILES.length).toBeGreaterThan(0);
  });

  describe.each(WORKFLOW_FILES)('%s job timeouts', (file) => {
    const yaml = readText(join(WORKFLOWS_DIR, file));

    it('gives every non-reusable job an integer timeout-minutes', () => {
      const { doc, locations, violations: parseViolations } = parseWorkflowYaml(yaml, file);
      expect(parseViolations).toEqual([]);
      const { jobs, violations: jobViolations } = getWorkflowJobs(doc, locations, { file, required: true });
      expect(jobViolations).toEqual([]);
      expect(jobs.length).toBeGreaterThan(0);
      expect(findTimeoutViolations(yaml, file)).toEqual([]);
    });
  });

  it('flags missing or invalid timeouts, flow jobs, block-scalar uses noise, and malformed YAML while skipping reusable callers', () => {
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
      '  block-scalar-uses:',
      '   name: |',
      '    uses: ./.github/workflows/ci.yml',
      '   runs-on: ubuntu-latest',
      '  flow-missing: { runs-on: ubuntu-latest }',
      '  flow-valid: { runs-on: ubuntu-latest, timeout-minutes: 5 }',
    ].join('\n');

    const violations = findTimeoutViolations(yaml);
    expect(violations.map((v) => v.jobId)).toEqual([
      'missing',
      'zero-timeout',
      'non-integer',
      'commented',
      'block-scalar-uses',
      'flow-missing',
    ]);
    expect(violations.find((v) => v.jobId === 'block-scalar-uses')).toMatchObject({ line: 24 });
    expect(violations.find((v) => v.jobId === 'flow-missing')).toMatchObject({ line: 28 });

    const malformed = 'jobs:\n  build: { runs-on: ubuntu-latest';
    expect(findTimeoutViolations(malformed, 'bad.yml')).toEqual([
      expect.objectContaining({
        file: 'bad.yml',
        reason: expect.stringMatching(/YAML parse error:/),
      }),
    ]);
  });
});

// A step-level timeout fails the step and keeps its log; only the job-level
// timeout cancels the job and loses it (#10415).
describe('ci.yml Windows server test step', () => {
  const ciYaml = readText(join(WORKFLOWS_DIR, 'ci.yml'));

  it('has its own timeout-minutes below the job timeout', () => {
    const { doc, locations, violations: parseViolations } = parseWorkflowYaml(ciYaml, 'ci.yml');
    expect(parseViolations).toEqual([]);
    const { jobsMap, violations: jobViolations } = getWorkflowJobs(doc, locations, { file: 'ci.yml', required: true });
    expect(jobViolations).toEqual([]);
    const { steps, violations: stepViolations } = getDocumentSteps(doc, locations, { file: 'ci.yml' });
    expect(stepViolations).toEqual([]);

    const winStepEntry = steps.find(({ step }) => step.name === 'Run server tests on Windows');
    expect(winStepEntry).toBeDefined();
    const parentJob = jobsMap.get(winStepEntry.jobId)?.job;
    expect(parentJob).toBeDefined();

    const stepMin = winStepEntry.step['timeout-minutes'];
    const jobMin = parentJob['timeout-minutes'];
    expect(isPositiveInteger(stepMin)).toBe(true);
    expect(isPositiveInteger(jobMin)).toBe(true);
    expect(stepMin).toBeLessThan(jobMin);
  });
});
