import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveSourceLine, YAML_FILE_RE } from '../../../../scripts/lib/compositeActions.js';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';
import { loadYamlWithLocations } from '../../../lib/yamlLoad.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github', 'workflows');
const WORKFLOW_FILES = readdirSync(WORKFLOWS_DIR)
  .filter((name) => YAML_FILE_RE.test(name))
  .sort();

const isPlainObject = (value) => Object.prototype.toString.call(value) === '[object Object]';

/**
 * Validate a GitHub Actions workflow YAML string against direct `${{ ... }}`
 * interpolation inside step `run:` scripts:
 * - valid YAML within the supported subset (fails closed on parse errors)
 * - reusable workflow jobs (`uses:` without `steps:`) are skipped cleanly
 * - no job step `run:` string may interpolate `${{` directly; pass values via `env:`
 */
function validateWorkflowShellInterpolation(yamlText) {
  let doc;
  let locations;
  try {
    ({ value: doc, locations } = loadYamlWithLocations(String(yamlText ?? '')));
  } catch (error) {
    return [{
      line: error.line ?? 1,
      reason: `YAML parse error: ${error.message}`,
    }];
  }

  if (!isPlainObject(doc)) {
    return [{
      line: 1,
      reason: 'workflow YAML must be a mapping',
    }];
  }

  const violations = [];
  if (!Object.hasOwn(doc, 'jobs') || doc.jobs === null || doc.jobs === undefined) {
    return violations;
  }

  const docMeta = locations.get(doc);
  const jobsEntryMeta = docMeta?.keys.get('jobs');
  const jobsLine = jobsEntryMeta?.valueLine ?? jobsEntryMeta?.keyLine ?? 1;
  if (!isPlainObject(doc.jobs)) {
    return [{
      line: jobsLine,
      reason: 'jobs must be a mapping',
    }];
  }

  const jobsMeta = locations.get(doc.jobs);
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    const jobEntryMeta = jobsMeta?.keys.get(jobId);
    const jobLine = jobEntryMeta?.valueLine ?? jobEntryMeta?.keyLine ?? jobsLine;
    if (!isPlainObject(job)) {
      violations.push({
        line: jobLine,
        reason: `job "${jobId}" must be a mapping`,
      });
      continue;
    }

    // Reusable workflow jobs declare `uses:` without `steps:`.
    if (!Object.hasOwn(job, 'steps') || job.steps === null || job.steps === undefined) {
      continue;
    }

    const jobMeta = locations.get(job);
    const stepsEntryMeta = jobMeta?.keys.get('steps');
    const stepsLine = stepsEntryMeta?.valueLine ?? stepsEntryMeta?.keyLine ?? jobLine;
    if (!Array.isArray(job.steps)) {
      violations.push({
        line: stepsLine,
        reason: `job "${jobId}" steps must be a sequence`,
      });
      continue;
    }

    const stepsMeta = locations.get(job.steps);
    for (let index = 0; index < job.steps.length; index += 1) {
      const step = job.steps[index];
      const stepLine = stepsMeta?.items[index]?.line ?? stepsLine;
      if (!isPlainObject(step)) {
        violations.push({
          line: stepLine,
          reason: `job "${jobId}" step #${index + 1} must be a mapping`,
        });
        continue;
      }

      if (!Object.hasOwn(step, 'run')) continue;

      const stepMeta = locations.get(step);
      const runMeta = stepMeta?.keys.get('run');
      const runLine = runMeta?.valueLine ?? runMeta?.keyLine ?? stepMeta?.line ?? stepLine;
      const label = Object.hasOwn(step, 'name') && step.name !== null && step.name !== undefined
        ? `"${String(step.name)}"`
        : `#${index + 1}`;

      if (typeof step.run !== 'string') {
        violations.push({
          line: runLine,
          reason: `job "${jobId}" step ${label} run: must be a string`,
        });
        continue;
      }

      const runLines = step.run.split('\n');
      for (let i = 0; i < runLines.length; i += 1) {
        if (runLines[i].includes('${{')) {
          violations.push({
            line: resolveSourceLine(runMeta?.lineMap ?? null, runLine, i),
            reason: `job "${jobId}" step ${label} interpolates \${{ ... }} directly inside run:; pass expressions via env:`,
          });
        }
      }
    }
  }

  return violations;
}

describe('GitHub Actions workflow shell-interpolation guard', () => {
  it('bans direct ${{ interpolation inside run: across .github/workflows/*.yml', () => {
    expect(WORKFLOW_FILES.length).toBeGreaterThan(0);
    for (const file of WORKFLOW_FILES) {
      const relPath = `.github/workflows/${file}`;
      const yaml = readText(join(WORKFLOWS_DIR, file));
      expect(validateWorkflowShellInterpolation(yaml), relPath).toEqual([]);
    }
  });

  it('allows env-bound expressions, uses steps, and reusable workflow jobs', () => {
    const valid = [
      'name: Valid workflow',
      'on: push',
      'jobs:',
      '  reusable:',
      '    uses: ./.github/workflows/ci.yml',
      '    with:',
      '      full: true',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - name: Safe script',
      '        env:',
      '          VERSION: ${{ needs.version.outputs.version }}',
      '        run: |',
      '          echo "$VERSION"',
    ].join('\n');
    expect(validateWorkflowShellInterpolation(valid)).toEqual([]);
  });

  it('rejects direct ${{ interpolation in block, folded, quoted, plain, and flow step scalars with exact source lines', () => {
    const blockScalar = [
      'name: Block scalar',
      'on: push',
      'jobs:',
      '  release:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Bad block',
      '        run: |',
      '          echo "ok"',
      '          echo "${{ needs.version.outputs.version }}"',
    ].join('\n');
    expect(validateWorkflowShellInterpolation(blockScalar)).toEqual([
      expect.objectContaining({
        line: 10,
        reason: expect.stringMatching(/job "release" step "Bad block" interpolates \$\{\{/),
      }),
    ]);

    const foldedScalar = [
      'name: Folded scalar',
      'on: push',
      'jobs:',
      '  ci:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Bad folded',
      '        run: >',
      '          echo',
      '          ${{ steps.cache.outputs.cache-hit }}',
    ].join('\n');
    expect(validateWorkflowShellInterpolation(foldedScalar)).toEqual([
      expect.objectContaining({
        line: 9,
        reason: expect.stringMatching(/job "ci" step "Bad folded" interpolates \$\{\{/),
      }),
    ]);

    const singleQuotedScalar = [
      'name: Single quoted',
      'on: push',
      'jobs:',
      '  acceptance:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Bad single quoted',
      "        run: 'test ${{ steps.build.outcome }} = failure'",
    ].join('\n');
    expect(validateWorkflowShellInterpolation(singleQuotedScalar)).toEqual([
      expect.objectContaining({
        line: 8,
        reason: expect.stringMatching(/job "acceptance" step "Bad single quoted" interpolates \$\{\{/),
      }),
    ]);

    const doubleQuotedMultiline = [
      'name: Double quoted',
      'on: push',
      'jobs:',
      '  ci:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Escaped newline',
      '        run: "echo ok\\necho ${{ github.ref }}"',
    ].join('\n');
    expect(validateWorkflowShellInterpolation(doubleQuotedMultiline)).toEqual([
      expect.objectContaining({
        line: 8,
        reason: expect.stringMatching(/job "ci" step "Escaped newline" interpolates \$\{\{/),
      }),
    ]);

    const plainScalar = [
      'name: Plain scalar',
      'on: push',
      'jobs:',
      '  ci:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Bad plain',
      '        run: echo ${{ github.sha }}',
    ].join('\n');
    expect(validateWorkflowShellInterpolation(plainScalar)).toEqual([
      expect.objectContaining({
        line: 8,
        reason: expect.stringMatching(/job "ci" step "Bad plain" interpolates \$\{\{/),
      }),
    ]);

    const flowStep = [
      'name: Flow step',
      'on: push',
      'jobs:',
      '  ci:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      "      - { name: Flow bad, run: 'echo ${{ inputs.x }}' }",
    ].join('\n');
    expect(validateWorkflowShellInterpolation(flowStep)).toEqual([
      expect.objectContaining({
        line: 7,
        reason: expect.stringMatching(/job "ci" step "Flow bad" interpolates \$\{\{/),
      }),
    ]);
  });

  it('fails closed on YAML parse errors and unsupported YAML constructs', () => {
    const malformed = [
      'name: Broken',
      'jobs:',
      '  ci:',
      '    steps: [unclosed',
    ].join('\n');
    expect(validateWorkflowShellInterpolation(malformed)).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/YAML parse error:/) }),
    ]);

    const unsupportedAnchor = [
      'name: Anchor workflow',
      'on: push',
      'jobs:',
      '  ci:',
      '    steps:',
      '      - &step { run: echo hi }',
    ].join('\n');
    expect(validateWorkflowShellInterpolation(unsupportedAnchor)).toEqual([
      expect.objectContaining({ line: 6, reason: expect.stringMatching(/YAML parse error:.*tags and anchors/) }),
    ]);

    const nonStringRun = [
      'name: Non-string run',
      'on: push',
      'jobs:',
      '  ci:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Bad run type',
      '        run: [echo, hi]',
    ].join('\n');
    expect(validateWorkflowShellInterpolation(nonStringRun)).toEqual([
      expect.objectContaining({ line: 8, reason: expect.stringMatching(/run: must be a string/) }),
    ]);
  });
});
