import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';
import { loadYamlWithLocations } from '../../../lib/yamlLoad.js';

const RELEASE_WORKFLOW = '.github/workflows/release.yml';
const CI_WORKFLOW = '.github/workflows/ci.yml';

const PERMISSION_LEVELS = new Map([
  ['none', 0],
  ['read', 1],
  ['write', 2],
]);

const SHORTHAND_LEVELS = new Map([
  ['read-all', 1],
  ['write-all', 2],
]);

const isPlainObject = (value) => Object.prototype.toString.call(value) === '[object Object]';

function getKeyLine(locations, mapping, key, fallbackLine) {
  const entryMeta = locations.get(mapping)?.keys.get(key);
  return entryMeta?.valueLine ?? entryMeta?.keyLine ?? fallbackLine;
}

function parseWorkflowYaml(yamlText, file) {
  let doc;
  let locations;
  try {
    ({ value: doc, locations } = loadYamlWithLocations(String(yamlText ?? '')));
  } catch (error) {
    return {
      doc: null,
      locations: null,
      violations: [{
        file,
        line: error.line ?? 1,
        reason: `YAML parse error: ${error.message}`,
      }],
    };
  }

  if (!isPlainObject(doc)) {
    return {
      doc: null,
      locations: null,
      violations: [{
        file,
        line: 1,
        reason: 'workflow YAML must be a mapping',
      }],
    };
  }

  return { doc, locations, violations: [] };
}

function parsePermissionsBlock(rawPermissions, permsLine, locations, contextLabel, file) {
  if (typeof rawPermissions === 'string') {
    const allLevel = SHORTHAND_LEVELS.get(rawPermissions);
    if (allLevel !== undefined) {
      return {
        parsed: { allLevel, allLabel: rawPermissions, scopes: new Map(), line: permsLine },
        violations: [],
      };
    }
    return {
      parsed: null,
      violations: [{
        file,
        line: permsLine,
        reason: `${contextLabel} permissions: unknown shorthand "${rawPermissions}" (expected "read-all", "write-all", or a mapping)`,
      }],
    };
  }

  if (!isPlainObject(rawPermissions)) {
    return {
      parsed: null,
      violations: [{
        file,
        line: permsLine,
        reason: `${contextLabel} permissions: must be "read-all", "write-all", or a mapping`,
      }],
    };
  }

  const scopes = new Map();
  const violations = [];
  for (const [scope, level] of Object.entries(rawPermissions)) {
    const scopeLine = getKeyLine(locations, rawPermissions, scope, permsLine);
    const rank = typeof level === 'string' ? PERMISSION_LEVELS.get(level) : undefined;
    if (rank === undefined) {
      violations.push({
        file,
        line: scopeLine,
        reason: `${contextLabel} permissions.${scope}: invalid level ${JSON.stringify(level)} (expected "none", "read", or "write")`,
      });
      continue;
    }
    scopes.set(scope, { level, rank, line: scopeLine });
  }

  return {
    parsed: { allLevel: 0, allLabel: null, scopes, line: permsLine },
    violations,
  };
}

function resolveReleaseFullCiGrant(releaseDoc, locations) {
  if (!Object.hasOwn(releaseDoc, 'jobs') || !isPlainObject(releaseDoc.jobs)) {
    return {
      granted: null,
      violations: [{
        file: RELEASE_WORKFLOW,
        line: getKeyLine(locations, releaseDoc, 'jobs', 1),
        reason: 'release.yml jobs must be a mapping',
      }],
    };
  }

  const jobsLine = getKeyLine(locations, releaseDoc, 'jobs', 1);
  if (!Object.hasOwn(releaseDoc.jobs, 'full-ci') || !isPlainObject(releaseDoc.jobs['full-ci'])) {
    return {
      granted: null,
      violations: [{
        file: RELEASE_WORKFLOW,
        line: getKeyLine(locations, releaseDoc.jobs, 'full-ci', jobsLine),
        reason: 'release.yml must define jobs["full-ci"] as a mapping',
      }],
    };
  }

  const fullCiJob = releaseDoc.jobs['full-ci'];
  const fullCiLine = getKeyLine(locations, releaseDoc.jobs, 'full-ci', jobsLine);

  if (Object.hasOwn(fullCiJob, 'permissions')) {
    const permsLine = getKeyLine(locations, fullCiJob, 'permissions', fullCiLine);
    const { parsed, violations } = parsePermissionsBlock(
      fullCiJob.permissions,
      permsLine,
      locations,
      'release.yml jobs["full-ci"]',
      RELEASE_WORKFLOW,
    );
    return { granted: violations.length === 0 ? parsed : null, violations };
  }

  if (Object.hasOwn(releaseDoc, 'permissions')) {
    const permsLine = getKeyLine(locations, releaseDoc, 'permissions', 1);
    const { parsed, violations } = parsePermissionsBlock(
      releaseDoc.permissions,
      permsLine,
      locations,
      'release.yml top-level',
      RELEASE_WORKFLOW,
    );
    return { granted: violations.length === 0 ? parsed : null, violations };
  }

  return {
    granted: { allLevel: 0, allLabel: null, scopes: new Map(), line: fullCiLine },
    violations: [],
  };
}

function compareRequiredPermissions(required, granted, contextLabel) {
  const violations = [];
  if (required.allLevel > 0) {
    if (granted.allLevel < required.allLevel) {
      const grantedLabel = granted.allLabel ?? 'explicit scopes only';
      violations.push({
        file: CI_WORKFLOW,
        line: required.line,
        reason: `${contextLabel} requires permissions: ${required.allLabel}, but release.yml jobs["full-ci"] grants ${grantedLabel}`,
      });
    }
    return violations;
  }

  for (const [scope, req] of required.scopes) {
    if (req.rank === 0) continue;
    const grantedEntry = granted.scopes.get(scope);
    const grantedRank = Math.max(granted.allLevel, grantedEntry?.rank ?? 0);
    if (grantedRank < req.rank) {
      const grantedLabel = granted.allLevel > (grantedEntry?.rank ?? 0)
        ? granted.allLabel
        : (grantedEntry?.level ?? 'none');
      violations.push({
        file: CI_WORKFLOW,
        line: req.line,
        reason: `${contextLabel} requires ${scope}: ${req.level}, but release.yml jobs["full-ci"] grants ${grantedLabel}`,
      });
    }
  }
  return violations;
}

/**
 * Validate that `.github/workflows/release.yml`'s `full-ci` job grants every
 * permission scope and privilege level (`none < read < write`) declared at the
 * top level or in any job of `.github/workflows/ci.yml`.
 */
function validateReleaseCiPermissions(releaseYaml, ciYaml) {
  const release = parseWorkflowYaml(releaseYaml, RELEASE_WORKFLOW);
  if (release.violations.length > 0) return release.violations;

  const ci = parseWorkflowYaml(ciYaml, CI_WORKFLOW);
  if (ci.violations.length > 0) return ci.violations;

  const { granted, violations: grantViolations } = resolveReleaseFullCiGrant(release.doc, release.locations);
  if (grantViolations.length > 0) return grantViolations;

  const violations = [];

  if (Object.hasOwn(ci.doc, 'permissions')) {
    const permsLine = getKeyLine(ci.locations, ci.doc, 'permissions', 1);
    const { parsed, violations: parseViolations } = parsePermissionsBlock(
      ci.doc.permissions,
      permsLine,
      ci.locations,
      'ci.yml top-level',
      CI_WORKFLOW,
    );
    violations.push(...parseViolations);
    if (parsed) {
      violations.push(...compareRequiredPermissions(parsed, granted, 'ci.yml top-level'));
    }
  }

  if (!Object.hasOwn(ci.doc, 'jobs') || ci.doc.jobs === null || ci.doc.jobs === undefined) {
    return violations;
  }

  const jobsLine = getKeyLine(ci.locations, ci.doc, 'jobs', 1);
  if (!isPlainObject(ci.doc.jobs)) {
    violations.push({
      file: CI_WORKFLOW,
      line: jobsLine,
      reason: 'ci.yml jobs must be a mapping',
    });
    return violations;
  }

  for (const [jobId, job] of Object.entries(ci.doc.jobs)) {
    const jobLine = getKeyLine(ci.locations, ci.doc.jobs, jobId, jobsLine);
    if (!isPlainObject(job)) {
      violations.push({
        file: CI_WORKFLOW,
        line: jobLine,
        reason: `ci.yml job "${jobId}" must be a mapping`,
      });
      continue;
    }

    if (!Object.hasOwn(job, 'permissions')) continue;

    const permsLine = getKeyLine(ci.locations, job, 'permissions', jobLine);
    const { parsed, violations: parseViolations } = parsePermissionsBlock(
      job.permissions,
      permsLine,
      ci.locations,
      `ci.yml job "${jobId}"`,
      CI_WORKFLOW,
    );
    violations.push(...parseViolations);
    if (parsed) {
      violations.push(...compareRequiredPermissions(parsed, granted, `ci.yml job "${jobId}"`));
    }
  }

  return violations;
}

describe('release.yml full-ci permissions', () => {
  it('grants the release caller every scope and level ci.yml declares at top level or per job', () => {
    // A called workflow cannot hold a scope or privilege level its calling job lacks;
    // a missing grant is a startup_failure that publishes nothing (v2.97.0, statuses: read).
    const releaseYaml = readText(join(REPO_ROOT, RELEASE_WORKFLOW));
    const ciYaml = readText(join(REPO_ROOT, CI_WORKFLOW));
    expect(validateReleaseCiPermissions(releaseYaml, ciYaml)).toEqual([]);
  });

  it('validates hyphenated scopes and scopes appearing after a hyphenated entry', () => {
    const releaseYaml = [
      'name: Release',
      'jobs:',
      '  full-ci:',
      '    permissions:',
      '      contents: read',
      '      pull-requests: read',
      '    uses: ./.github/workflows/ci.yml',
    ].join('\n');

    const ciAllowed = [
      'name: CI',
      'jobs:',
      '  lint:',
      '    permissions:',
      '      pull-requests: read',
      '      contents: read',
    ].join('\n');
    expect(validateReleaseCiPermissions(releaseYaml, ciAllowed)).toEqual([]);

    const ciMissing = [
      'name: CI',
      'jobs:',
      '  lint:',
      '    permissions:',
      '      pull-requests: read',
      '      id-token: write',
      '      checks: read',
    ].join('\n');
    expect(validateReleaseCiPermissions(releaseYaml, ciMissing)).toEqual([
      expect.objectContaining({
        file: CI_WORKFLOW,
        line: 6,
        reason: expect.stringMatching(/job "lint" requires id-token: write.*grants none/),
      }),
      expect.objectContaining({
        file: CI_WORKFLOW,
        line: 7,
        reason: expect.stringMatching(/job "lint" requires checks: read.*grants none/),
      }),
    ]);
  });

  it('enforces read versus write privilege dominance', () => {
    const releaseReadOnly = [
      'name: Release',
      'jobs:',
      '  full-ci:',
      '    permissions:',
      '      contents: read',
      '      actions: write',
      '    uses: ./.github/workflows/ci.yml',
    ].join('\n');

    const ciYaml = [
      'name: CI',
      'jobs:',
      '  publish:',
      '    permissions:',
      '      contents: write',
      '      actions: read',
    ].join('\n');

    expect(validateReleaseCiPermissions(releaseReadOnly, ciYaml)).toEqual([
      expect.objectContaining({
        file: CI_WORKFLOW,
        line: 5,
        reason: expect.stringMatching(/job "publish" requires contents: write.*grants read/),
      }),
    ]);
  });

  it('checks top-level ci.yml permissions and release.yml top-level fallback vs empty override', () => {
    const releaseFallback = [
      'name: Release',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  full-ci:',
      '    uses: ./.github/workflows/ci.yml',
    ].join('\n');

    const ciTopLevelOk = [
      'name: CI',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
    ].join('\n');
    expect(validateReleaseCiPermissions(releaseFallback, ciTopLevelOk)).toEqual([]);

    const ciTopLevelEscalation = [
      'name: CI',
      'permissions:',
      '  contents: read',
      '  pull-requests: write',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
    ].join('\n');
    expect(validateReleaseCiPermissions(releaseFallback, ciTopLevelEscalation)).toEqual([
      expect.objectContaining({
        file: CI_WORKFLOW,
        line: 4,
        reason: expect.stringMatching(/ci\.yml top-level requires pull-requests: write.*grants none/),
      }),
    ]);

    const releaseEmptyOverride = [
      'name: Release',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  full-ci:',
      '    permissions: {}',
      '    uses: ./.github/workflows/ci.yml',
    ].join('\n');
    expect(validateReleaseCiPermissions(releaseEmptyOverride, ciTopLevelOk)).toEqual([
      expect.objectContaining({
        file: CI_WORKFLOW,
        line: 3,
        reason: expect.stringMatching(/ci\.yml top-level requires contents: read.*grants none/),
      }),
    ]);
  });

  it('handles explicit none scopes, empty mappings, and read-all/write-all shorthands', () => {
    const releaseEmpty = [
      'name: Release',
      'jobs:',
      '  full-ci:',
      '    permissions: {}',
      '    uses: ./.github/workflows/ci.yml',
    ].join('\n');

    const ciNoneAndEmpty = [
      'name: CI',
      'permissions: {}',
      'jobs:',
      '  safe:',
      '    permissions:',
      '      contents: none',
      '      id-token: none',
    ].join('\n');
    expect(validateReleaseCiPermissions(releaseEmpty, ciNoneAndEmpty)).toEqual([]);

    const releaseReadAll = [
      'name: Release',
      'jobs:',
      '  full-ci:',
      '    permissions: read-all',
      '    uses: ./.github/workflows/ci.yml',
    ].join('\n');

    const ciReadAllAndScopes = [
      'name: CI',
      'permissions: read-all',
      'jobs:',
      '  check:',
      '    permissions:',
      '      pull-requests: read',
    ].join('\n');
    expect(validateReleaseCiPermissions(releaseReadAll, ciReadAllAndScopes)).toEqual([]);

    const ciWriteUnderReadAll = [
      'name: CI',
      'permissions: write-all',
      'jobs:',
      '  deploy:',
      '    permissions:',
      '      id-token: write',
    ].join('\n');
    expect(validateReleaseCiPermissions(releaseReadAll, ciWriteUnderReadAll)).toEqual([
      expect.objectContaining({
        file: CI_WORKFLOW,
        line: 2,
        reason: expect.stringMatching(/ci\.yml top-level requires permissions: write-all.*grants read-all/),
      }),
      expect.objectContaining({
        file: CI_WORKFLOW,
        line: 6,
        reason: expect.stringMatching(/job "deploy" requires id-token: write.*grants read-all/),
      }),
    ]);

    const releaseWriteAll = [
      'name: Release',
      'jobs:',
      '  full-ci:',
      '    permissions: write-all',
      '    uses: ./.github/workflows/ci.yml',
    ].join('\n');
    expect(validateReleaseCiPermissions(releaseWriteAll, ciWriteUnderReadAll)).toEqual([]);
  });

  it('fails closed on malformed YAML, missing full-ci job, unknown levels, and invalid permission types', () => {
    const validRelease = [
      'name: Release',
      'jobs:',
      '  full-ci:',
      '    permissions:',
      '      contents: read',
    ].join('\n');

    const validCi = [
      'name: CI',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
    ].join('\n');

    const malformedRelease = 'jobs:\n  full-ci:\n    permissions: [unclosed';
    expect(validateReleaseCiPermissions(malformedRelease, validCi)).toEqual([
      expect.objectContaining({
        file: RELEASE_WORKFLOW,
        reason: expect.stringMatching(/YAML parse error:/),
      }),
    ]);

    const malformedCi = 'jobs:\n  build:\n    permissions: { contents: read';
    expect(validateReleaseCiPermissions(validRelease, malformedCi)).toEqual([
      expect.objectContaining({
        file: CI_WORKFLOW,
        reason: expect.stringMatching(/YAML parse error:/),
      }),
    ]);

    const missingFullCi = 'name: Release\njobs:\n  version:\n    runs-on: ubuntu-latest';
    expect(validateReleaseCiPermissions(missingFullCi, validCi)).toEqual([
      expect.objectContaining({
        file: RELEASE_WORKFLOW,
        reason: expect.stringMatching(/jobs\["full-ci"\]/),
      }),
    ]);

    const unknownLevelCi = [
      'name: CI',
      'jobs:',
      '  build:',
      '    permissions:',
      '      contents: admin',
    ].join('\n');
    expect(validateReleaseCiPermissions(validRelease, unknownLevelCi)).toEqual([
      expect.objectContaining({
        file: CI_WORKFLOW,
        line: 5,
        reason: expect.stringMatching(/permissions\.contents: invalid level "admin"/),
      }),
    ]);

    const invalidTypeRelease = [
      'name: Release',
      'jobs:',
      '  full-ci:',
      '    permissions: [contents]',
    ].join('\n');
    expect(validateReleaseCiPermissions(invalidTypeRelease, validCi)).toEqual([
      expect.objectContaining({
        file: RELEASE_WORKFLOW,
        line: 4,
        reason: expect.stringMatching(/permissions: must be "read-all", "write-all", or a mapping/),
      }),
    ]);

    const unknownShorthandCi = [
      'name: CI',
      'permissions: admin-all',
      'jobs: {}',
    ].join('\n');
    expect(validateReleaseCiPermissions(validRelease, unknownShorthandCi)).toEqual([
      expect.objectContaining({
        file: CI_WORKFLOW,
        line: 2,
        reason: expect.stringMatching(/unknown shorthand "admin-all"/),
      }),
    ]);
  });
});