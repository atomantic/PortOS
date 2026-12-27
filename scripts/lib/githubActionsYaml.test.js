import { describe, expect, it } from 'vitest';
import {
  getDocumentSteps,
  getKeyLine,
  getKeyMeta,
  getWorkflowJobs,
  isPlainObject,
  parseGitHubActionsYaml,
  parsePermissionsBlock,
  parseWorkflowYaml,
} from './githubActionsYaml.js';

describe('githubActionsYaml', () => {
  describe('parseGitHubActionsYaml / parseWorkflowYaml', () => {
    it('parses block and flow mappings with 1-based line metadata', () => {
      const yaml = [
        'name: Sample',
        'permissions: { contents: read }',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
      ].join('\n');
      const { doc, locations, violations } = parseWorkflowYaml(yaml);
      expect(violations).toEqual([]);
      expect(isPlainObject(doc)).toBe(true);
      expect(getKeyLine(locations, doc, 'name')).toBe(1);
      expect(getKeyLine(locations, doc, 'permissions')).toBe(2);
      expect(getKeyLine(locations, doc.permissions, 'contents')).toBe(2);
      expect(getKeyMeta(locations, doc, 'jobs')?.keyLine).toBe(3);
      expect(getKeyLine(locations, doc, 'missing', 99)).toBe(99);
    });

    it('fails closed on syntax errors and unsupported YAML constructs', () => {
      const malformed = 'jobs:\n  build:\n    steps: [unclosed';
      const malformedResult = parseWorkflowYaml(malformed, '.github/workflows/bad.yml');
      expect(malformedResult.doc).toBeNull();
      expect(malformedResult.violations).toEqual([
        expect.objectContaining({
          file: '.github/workflows/bad.yml',
          line: expect.any(Number),
          reason: expect.stringMatching(/YAML parse error:/),
        }),
      ]);

      const anchorYaml = 'defaults: &d\n  a: 1\njobs:\n  build:\n    runs-on: ubuntu-latest\n';
      const anchorResult = parseWorkflowYaml(anchorYaml);
      expect(anchorResult.doc).toBeNull();
      expect(anchorResult.violations).toEqual([
        expect.objectContaining({
          line: 1,
          reason: expect.stringMatching(/YAML parse error:.*anchors/),
        }),
      ]);

      const multiDoc = 'name: First\n---\nname: Second\n';
      const multiDocResult = parseWorkflowYaml(multiDoc);
      expect(multiDocResult.doc).toBeNull();
      expect(multiDocResult.violations).toEqual([
        expect.objectContaining({
          reason: expect.stringMatching(/YAML parse error:/),
        }),
      ]);
    });

    it('fails closed on non-mapping roots', () => {
      for (const input of ['', '# comment only\n', '- uses: actions/checkout@v7\n', 'just-a-scalar\n']) {
        const result = parseGitHubActionsYaml(input, { kind: 'action' });
        expect(result.doc).toBeNull();
        expect(result.violations).toEqual([{ line: 1, reason: 'action YAML must be a mapping' }]);
      }
    });
  });

  describe('parsePermissionsBlock', () => {
    it('parses shorthands, empty mappings, and flow/block scope mappings', () => {
      const yaml = [
        'permissions: write-all',
        'jobs:',
        '  a:',
        '    permissions: { contents: read, id-token: write, checks: none }',
        '  b:',
        '    permissions: {}',
      ].join('\n');
      const { doc, locations } = parseWorkflowYaml(yaml);

      const top = parsePermissionsBlock(doc.permissions, getKeyLine(locations, doc, 'permissions'), locations, 'top-level');
      expect(top.violations).toEqual([]);
      expect(top.parsed).toMatchObject({ allLevel: 2, allLabel: 'write-all', line: 1 });

      const jobA = parsePermissionsBlock(
        doc.jobs.a.permissions,
        getKeyLine(locations, doc.jobs.a, 'permissions'),
        locations,
        'job "a"',
      );
      expect(jobA.violations).toEqual([]);
      expect(jobA.parsed.allLevel).toBe(0);
      expect(jobA.parsed.scopes.get('contents')).toEqual({ level: 'read', rank: 1, line: 4 });
      expect(jobA.parsed.scopes.get('id-token')).toEqual({ level: 'write', rank: 2, line: 4 });
      expect(jobA.parsed.scopes.get('checks')).toEqual({ level: 'none', rank: 0, line: 4 });

      const jobB = parsePermissionsBlock(
        doc.jobs.b.permissions,
        getKeyLine(locations, doc.jobs.b, 'permissions'),
        locations,
        'job "b"',
      );
      expect(jobB.violations).toEqual([]);
      expect(jobB.parsed.scopes.size).toBe(0);
    });

    it('rejects unknown shorthands, invalid types, and unknown scope levels', () => {
      const yaml = [
        'permissions: admin-all',
        'jobs:',
        '  list:',
        '    permissions: [contents]',
        '  badLevel:',
        '    permissions:',
        '      contents: admin',
      ].join('\n');
      const { doc, locations } = parseWorkflowYaml(yaml);

      const top = parsePermissionsBlock(doc.permissions, 1, locations, 'top-level', 'ci.yml');
      expect(top.parsed).toBeNull();
      expect(top.violations).toEqual([
        expect.objectContaining({ file: 'ci.yml', line: 1, reason: expect.stringMatching(/unknown shorthand "admin-all"/) }),
      ]);

      const list = parsePermissionsBlock(doc.jobs.list.permissions, 4, locations, 'job "list"');
      expect(list.parsed).toBeNull();
      expect(list.violations).toEqual([
        expect.objectContaining({ line: 4, reason: expect.stringMatching(/must be "read-all", "write-all", or a mapping/) }),
      ]);

      const badLevel = parsePermissionsBlock(doc.jobs.badLevel.permissions, 6, locations, 'job "badLevel"');
      expect(badLevel.violations).toEqual([
        expect.objectContaining({ line: 7, reason: expect.stringMatching(/invalid level "admin"/) }),
      ]);
    });
  });

  describe('getWorkflowJobs', () => {
    it('extracts block and flow jobs with 1-based declaration lines', () => {
      const yaml = [
        'jobs:',
        '  lint:',
        '    runs-on: ubuntu-latest',
        '  fast: { runs-on: ubuntu-latest, timeout-minutes: 5 }',
      ].join('\n');
      const { doc, locations } = parseWorkflowYaml(yaml);
      const { jobs, jobsMap, violations } = getWorkflowJobs(doc, locations);
      expect(violations).toEqual([]);
      expect(jobs.map(({ id, line }) => ({ id, line }))).toEqual([
        { id: 'lint', line: 2 },
        { id: 'fast', line: 4 },
      ]);
      expect(jobsMap.get('fast').job['timeout-minutes']).toBe(5);
    });

    it('fails closed on non-mapping jobs or job entries', () => {
      const badJobs = parseWorkflowYaml('jobs: [lint]\n');
      expect(getWorkflowJobs(badJobs.doc, badJobs.locations).violations).toEqual([
        { line: 1, reason: 'jobs must be a mapping' },
      ]);

      const badEntry = parseWorkflowYaml('jobs:\n  lint: true\n');
      expect(getWorkflowJobs(badEntry.doc, badEntry.locations).violations).toEqual([
        { line: 2, reason: 'job "lint" must be a mapping' },
      ]);

      const missingRequired = parseWorkflowYaml('name: NoJobs\n');
      expect(getWorkflowJobs(missingRequired.doc, missingRequired.locations, { required: true }).violations).toEqual([
        { line: 1, reason: 'jobs must be a mapping' },
      ]);
    });
  });

  describe('getDocumentSteps', () => {
    it('extracts workflow steps, composite action steps, flow steps, detached items, and non-2-space indents', () => {
      const workflow = [
        'jobs:',
        '  build:',
        '    steps:',
        '      - { name: Flow, uses: actions/checkout@v7 }',
        '      -',
        '          name: Detached4Space',
        '          uses: actions/setup-node@v7',
        '      - name: Script with fake steps',
        '        run: |',
        '          steps:',
        '            - uses: actions/checkout@v7',
      ].join('\n');
      const parsedWorkflow = parseWorkflowYaml(workflow);
      const { steps, violations } = getDocumentSteps(parsedWorkflow.doc, parsedWorkflow.locations);
      expect(violations).toEqual([]);
      expect(steps.map(({ step, line, jobId }) => ({ name: step.name, uses: step.uses, line, jobId }))).toEqual([
        { name: 'Flow', uses: 'actions/checkout@v7', line: 4, jobId: 'build' },
        { name: 'Detached4Space', uses: 'actions/setup-node@v7', line: 6, jobId: 'build' },
        { name: 'Script with fake steps', uses: undefined, line: 8, jobId: 'build' },
      ]);

      const action = [
        'runs:',
        '  using: composite',
        '  steps:',
        '    - { name: CompositeFlow, uses: actions/cache/save@v6 }',
      ].join('\n');
      const parsedAction = parseGitHubActionsYaml(action, { kind: 'action' });
      const actionSteps = getDocumentSteps(parsedAction.doc, parsedAction.locations);
      expect(actionSteps.violations).toEqual([]);
      expect(actionSteps.steps).toHaveLength(1);
      expect(actionSteps.steps[0]).toMatchObject({ scope: 'runs', jobId: null, line: 4 });
    });

    it('fails closed when runs, steps, or step entries have invalid types', () => {
      const badSteps = parseWorkflowYaml('jobs:\n  build:\n    steps: not-a-list\n');
      expect(getDocumentSteps(badSteps.doc, badSteps.locations).violations).toEqual([
        { line: 3, reason: 'job "build" steps must be a sequence' },
      ]);

      const badStepItem = parseWorkflowYaml('runs:\n  using: composite\n  steps:\n    - just-a-string\n');
      expect(getDocumentSteps(badStepItem.doc, badStepItem.locations).violations).toEqual([
        { line: 4, reason: 'runs step #1 must be a mapping' },
      ]);
    });
  });
});
