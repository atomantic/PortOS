import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  getDocumentSteps,
  getKeyLine,
  getWorkflowJobs,
  listYamlFiles,
  parseGitHubActionsYaml,
  parsePermissionsBlock,
} from '../../../../scripts/lib/githubActionsYaml.js';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
// Composite actions run external actions too; their `uses:` lines get the same pin contract.
const ACTIONS_DIR = join(REPO_ROOT, '.github/actions');

const WORKFLOW_FILES = listYamlFiles(WORKFLOWS_DIR);
const ACTION_FILES = listYamlFiles(ACTIONS_DIR);
const FULL_COMMIT_REF = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[a-f0-9]{40}$/i;
const RELEASE_VERSION_COMMENT = /^v\d+\.\d+\.\d+$/;
const RELEASE_WRITE_SCOPES = ['contents', 'id-token', 'attestations'];

function inspectUsesField(mapping, fallbackLine, sourceLines, locations, violations) {
  if (!Object.hasOwn(mapping, 'uses')) return;
  const usesLine = getKeyLine(locations, mapping, 'uses', fallbackLine);
  const reference = mapping.uses;
  if (typeof reference !== 'string' || !reference.trim()) {
    violations.push({ line: usesLine, reason: 'malformed uses reference' });
    return;
  }
  if (reference.startsWith('./') && !reference.includes('@')) return;
  if (!FULL_COMMIT_REF.test(reference)) {
    violations.push({ line: usesLine, reference, reason: 'external uses must name a full commit SHA' });
    return;
  }
  const sourceLine = sourceLines[usesLine - 1] ?? '';
  const afterRefIndex = sourceLine.indexOf(reference);
  const tail = afterRefIndex === -1 ? sourceLine : sourceLine.slice(afterRefIndex + reference.length);
  const commentMatch = tail.match(/(?:^|\s)#\s*(.+?)\s*$/);
  const comment = commentMatch ? commentMatch[1] : '';
  if (!RELEASE_VERSION_COMMENT.test(comment)) {
    violations.push({ line: usesLine, reference, reason: 'pinned actions need an exact upstream version comment' });
  }
}

function findUnpinnedUses(yaml) {
  const text = String(yaml ?? '');
  const { doc, locations, violations: parseViolations } = parseGitHubActionsYaml(text);
  if (parseViolations.length > 0) return parseViolations;

  const sourceLines = text.split(/\r?\n/);
  const { jobs } = getWorkflowJobs(doc, locations);
  const { steps, violations } = getDocumentSteps(doc, locations);

  for (const { job, line } of jobs) {
    inspectUsesField(job, line, sourceLines, locations, violations);
  }
  for (const { step, line } of steps) {
    inspectUsesField(step, line, sourceLines, locations, violations);
  }

  return violations;
}

function checkDisallowedReleaseWriteScopes(parsed, contextLabel, file, violations) {
  const push = (line, reason) => violations.push(file === undefined ? { line, reason } : { file, line, reason });
  if (parsed.allLevel >= 2) {
    push(parsed.line, `${contextLabel} must not grant permissions: ${parsed.allLabel}`);
  }
  for (const scope of RELEASE_WRITE_SCOPES) {
    const entry = parsed.scopes.get(scope);
    if (entry && entry.rank >= 2) {
      push(entry.line, `${contextLabel} must not grant ${scope}: write`);
    }
  }
}

function findReleaseWriteScopeViolations(yaml, { isReleaseWorkflow = false, file } = {}) {
  const { doc, locations, violations: parseViolations } = parseGitHubActionsYaml(yaml, { file });
  if (parseViolations.length > 0) return parseViolations;

  const violations = [];
  const push = (line, reason) => violations.push(file === undefined ? { line, reason } : { file, line, reason });

  if (Object.hasOwn(doc, 'permissions')) {
    const permsLine = getKeyLine(locations, doc, 'permissions', 1);
    const { parsed, violations: permsViolations } = parsePermissionsBlock(
      doc.permissions,
      permsLine,
      locations,
      'top-level',
      file,
    );
    violations.push(...permsViolations);
    if (parsed) {
      if (isReleaseWorkflow) {
        if (parsed.allLevel !== 0 || parsed.scopes.size !== 1 || parsed.scopes.get('contents')?.level !== 'read') {
          push(parsed.line, 'release.yml top-level permissions must be exactly { contents: read }');
        }
      } else {
        checkDisallowedReleaseWriteScopes(parsed, 'top-level', file, violations);
      }
    }
  } else if (isReleaseWorkflow) {
    push(1, 'release.yml must declare top-level permissions: { contents: read }');
  }

  const { jobs, jobsMap, violations: jobViolations } = getWorkflowJobs(doc, locations, {
    file,
    required: isReleaseWorkflow,
  });
  violations.push(...jobViolations);

  for (const { id, job, line: jobLine } of jobs) {
    if (isReleaseWorkflow && id === 'release') {
      if (!Object.hasOwn(job, 'permissions')) {
        push(jobLine, 'release.yml job "release" must declare explicit release write permissions');
        continue;
      }
      const permsLine = getKeyLine(locations, job, 'permissions', jobLine);
      const { parsed, violations: permsViolations } = parsePermissionsBlock(
        job.permissions,
        permsLine,
        locations,
        'job "release"',
        file,
      );
      violations.push(...permsViolations);
      if (parsed) {
        const declaredScopes = [...parsed.scopes.entries()].map(([scope, entry]) => `${scope}: ${entry.level}`);
        const expectedScopes = RELEASE_WRITE_SCOPES.map((scope) => `${scope}: write`);
        if (
          parsed.allLevel !== 0
          || declaredScopes.length !== expectedScopes.length
          || !expectedScopes.every((scope) => declaredScopes.includes(scope))
        ) {
          push(
            parsed.line,
            `release.yml job "release" permissions must declare exactly ${expectedScopes.join(', ')}`,
          );
        }
      }
      continue;
    }

    if (!Object.hasOwn(job, 'permissions')) continue;
    const permsLine = getKeyLine(locations, job, 'permissions', jobLine);
    const { parsed, violations: permsViolations } = parsePermissionsBlock(
      job.permissions,
      permsLine,
      locations,
      `job "${id}"`,
      file,
    );
    violations.push(...permsViolations);
    if (parsed) {
      checkDisallowedReleaseWriteScopes(parsed, `job "${id}"`, file, violations);
    }
  }

  if (isReleaseWorkflow && jobViolations.length === 0 && !jobsMap.has('release')) {
    push(1, 'release.yml must define a "release" job');
  }

  return violations;
}

describe('GitHub Actions immutable pin contract', () => {
  it('pins every external action and keeps its exact version beside the SHA', () => {
    expect(ACTION_FILES.length).toBeGreaterThan(0);
    for (const filename of [...WORKFLOW_FILES, ...ACTION_FILES]) {
      const yaml = readText(filename);
      expect(findUnpinnedUses(yaml), relative(REPO_ROOT, filename)).toEqual([]);
    }
  });

  it('rejects branch, tag, flow-style, and malformed refs while allowing pinned and local refs', () => {
    const branchRef = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - uses: actions/checkout@main',
    ].join('\n');
    expect(findUnpinnedUses(branchRef)).toEqual([
      expect.objectContaining({ line: 4, reference: 'actions/checkout@main' }),
    ]);

    const tagRef = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - uses: actions/checkout@v7',
    ].join('\n');
    expect(findUnpinnedUses(tagRef)).toEqual([
      expect.objectContaining({ line: 4, reference: 'actions/checkout@v7' }),
    ]);

    const flowUnpinned = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - { name: Checkout, uses: actions/checkout@main }',
    ].join('\n');
    expect(findUnpinnedUses(flowUnpinned)).toEqual([
      expect.objectContaining({ line: 4, reference: 'actions/checkout@main' }),
    ]);

    const flowPinnedWithoutComment = [
      'jobs:',
      '  test:',
      '    steps:',
      '      - { name: Checkout, uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 }',
    ].join('\n');
    expect(findUnpinnedUses(flowPinnedWithoutComment)).toEqual([
      expect.objectContaining({ line: 4, reason: expect.stringMatching(/version comment/) }),
    ]);

    const pinnedAndLocal = [
      'jobs:',
      '  call:',
      '    uses: ./.github/workflows/ci.yml',
      '  test:',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '      - { name: "Flow #1", uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 } # v7.0.1',
      '      - uses: ./.github/actions/setup-server',
    ].join('\n');
    expect(findUnpinnedUses(pinnedAndLocal)).toEqual([]);

    const malformedYaml = 'jobs:\n  test:\n    steps: [unclosed';
    expect(findUnpinnedUses(malformedYaml)).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/YAML parse error:/) }),
    ]);

    expect(findUnpinnedUses('- uses: actions/checkout@v7\n')).toEqual([
      expect.objectContaining({ line: 1, reason: expect.stringMatching(/must be a mapping/) }),
    ]);
  });

  it('grants release write scopes only to the release publishing job', () => {
    const releasePath = join(WORKFLOWS_DIR, 'release.yml');
    const release = readText(releasePath);
    expect(
      findReleaseWriteScopeViolations(release, { isReleaseWorkflow: true, file: relative(REPO_ROOT, releasePath) }),
    ).toEqual([]);

    for (const filename of WORKFLOW_FILES.filter((path) => path !== releasePath)) {
      const yaml = readText(filename);
      const relPath = relative(REPO_ROOT, filename);
      expect(findReleaseWriteScopeViolations(yaml, { isReleaseWorkflow: false, file: relPath }), relPath).toEqual([]);
    }
  });

  it('rejects flow-style release write permissions, write-all shorthand, and malformed YAML', () => {
    const flowWriteInOtherWorkflow = [
      'name: Sneaky',
      'permissions: { contents: write }',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
    ].join('\n');
    expect(findReleaseWriteScopeViolations(flowWriteInOtherWorkflow, { file: '.github/workflows/sneaky.yml' })).toEqual([
      expect.objectContaining({
        file: '.github/workflows/sneaky.yml',
        line: 2,
        reason: expect.stringMatching(/must not grant contents: write/),
      }),
    ]);

    const writeAllTopLevel = [
      'name: Broad',
      'permissions: write-all',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
    ].join('\n');
    expect(findReleaseWriteScopeViolations(writeAllTopLevel)).toEqual([
      expect.objectContaining({
        line: 2,
        reason: expect.stringMatching(/must not grant permissions: write-all/),
      }),
    ]);

    const writeAllInReleaseNonPublishJob = [
      'name: Release',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  version:',
      '    permissions: write-all',
      '    runs-on: ubuntu-latest',
      '  release:',
      '    permissions: { contents: write, id-token: write, attestations: write }',
      '    runs-on: ubuntu-latest',
    ].join('\n');
    expect(findReleaseWriteScopeViolations(writeAllInReleaseNonPublishJob, { isReleaseWorkflow: true })).toEqual([
      expect.objectContaining({
        line: 6,
        reason: expect.stringMatching(/job "version" must not grant permissions: write-all/),
      }),
    ]);

    const malformedPermissions = 'permissions: { contents: write\njobs: {}\n';
    expect(findReleaseWriteScopeViolations(malformedPermissions)).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/YAML parse error:/) }),
    ]);
  });
});
