/**
 * Zero-dependency GitHub Actions workflow and composite action YAML parser and
 * traversal helpers for repository guards.
 *
 * Wraps `loadYamlWithLocations` (`server/lib/yamlLoad.js`) so every guard fails
 * closed on malformed YAML, unsupported YAML constructs (anchors, aliases,
 * tags, directives, explicit keys, multi-document streams), or non-mapping
 * roots, with 1-based source line numbers.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadYamlWithLocations } from '../../server/lib/yamlLoad.js';

export const YAML_FILE_RE = /\.ya?ml$/i;

export const PERMISSION_LEVELS = new Map([
  ['none', 0],
  ['read', 1],
  ['write', 2],
]);

export const SHORTHAND_LEVELS = new Map([
  ['read-all', 1],
  ['write-all', 2],
]);

export const isPlainObject = (value) => Object.prototype.toString.call(value) === '[object Object]';

function makeViolation(line, reason, file) {
  return file === undefined ? { line, reason } : { file, line, reason };
}

/** Recursively list `.yml`/`.yaml` files under `directory` in deterministic sorted order. */
export function listYamlFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return listYamlFiles(path);
    return entry.isFile() && YAML_FILE_RE.test(entry.name) ? [path] : [];
  }).sort();
}

/** Return 1-based location metadata for `key` in a parsed YAML mapping, or `null`. */
export function getKeyMeta(locations, mapping, key) {
  return locations?.get(mapping)?.keys?.get(key) ?? null;
}

/** Return the 1-based source line for `key` in a parsed YAML mapping, or `fallbackLine`. */
export function getKeyLine(locations, mapping, key, fallbackLine = 1) {
  const entryMeta = getKeyMeta(locations, mapping, key);
  return entryMeta?.valueLine ?? entryMeta?.keyLine ?? fallbackLine;
}

/**
 * Parse a GitHub Actions workflow or composite action YAML document with
 * `loadYamlWithLocations`, failing closed on syntax errors, unsupported YAML
 * constructs, or non-mapping roots.
 */
export function parseGitHubActionsYaml(yamlText, { file, kind = 'workflow' } = {}) {
  let doc;
  let locations;
  try {
    ({ value: doc, locations } = loadYamlWithLocations(String(yamlText ?? '')));
  } catch (error) {
    return {
      doc: null,
      locations: null,
      violations: [makeViolation(error.line ?? 1, `YAML parse error: ${error.message}`, file)],
    };
  }

  if (!isPlainObject(doc)) {
    return {
      doc: null,
      locations: null,
      violations: [makeViolation(1, `${kind} YAML must be a mapping`, file)],
    };
  }

  return { doc, locations, violations: [] };
}

/** Convenience wrapper for parsing workflow YAML documents. */
export function parseWorkflowYaml(yamlText, file) {
  return parseGitHubActionsYaml(yamlText, { file, kind: 'workflow' });
}

/**
 * Parse a GitHub Actions `permissions:` value (either `'read-all'`, `'write-all'`,
 * or a scope-to-level mapping) and return structured privilege ranks and any
 * fail-closed validation violations with 1-based source lines.
 */
export function parsePermissionsBlock(rawPermissions, permsLine, locations, contextLabel, file) {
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
      violations: [makeViolation(
        permsLine,
        `${contextLabel} permissions: unknown shorthand "${rawPermissions}" (expected "read-all", "write-all", or a mapping)`,
        file,
      )],
    };
  }

  if (!isPlainObject(rawPermissions)) {
    return {
      parsed: null,
      violations: [makeViolation(
        permsLine,
        `${contextLabel} permissions: must be "read-all", "write-all", or a mapping`,
        file,
      )],
    };
  }

  const scopes = new Map();
  const violations = [];
  for (const [scope, level] of Object.entries(rawPermissions)) {
    const scopeLine = getKeyLine(locations, rawPermissions, scope, permsLine);
    const rank = typeof level === 'string' ? PERMISSION_LEVELS.get(level) : undefined;
    if (rank === undefined) {
      violations.push(makeViolation(
        scopeLine,
        `${contextLabel} permissions.${scope}: invalid level ${JSON.stringify(level)} (expected "none", "read", or "write")`,
        file,
      ));
      continue;
    }
    scopes.set(scope, { level, rank, line: scopeLine });
  }

  return {
    parsed: { allLevel: 0, allLabel: null, scopes, line: permsLine },
    violations,
  };
}

/**
 * Extract parsed workflow jobs from `doc.jobs`, failing closed when `jobs` or
 * any job entry is not a mapping.
 */
export function getWorkflowJobs(doc, locations, { file, contextPrefix = '', required = false } = {}) {
  const prefix = contextPrefix ? `${contextPrefix} ` : '';
  const hasJobs = Object.hasOwn(doc, 'jobs') && doc.jobs !== null && doc.jobs !== undefined;
  const jobsLine = getKeyLine(locations, doc, 'jobs', 1);

  if (!hasJobs) {
    if (!required) return { jobs: [], jobsMap: new Map(), violations: [] };
    return {
      jobs: [],
      jobsMap: new Map(),
      violations: [makeViolation(jobsLine, `${prefix}jobs must be a mapping`, file)],
    };
  }

  if (!isPlainObject(doc.jobs)) {
    return {
      jobs: [],
      jobsMap: new Map(),
      violations: [makeViolation(jobsLine, `${prefix}jobs must be a mapping`, file)],
    };
  }

  const jobs = [];
  const jobsMap = new Map();
  const violations = [];

  for (const [id, job] of Object.entries(doc.jobs)) {
    const jobEntryMeta = getKeyMeta(locations, doc.jobs, id);
    const jobLine = jobEntryMeta?.keyLine ?? jobEntryMeta?.valueLine ?? jobsLine;
    if (!isPlainObject(job)) {
      violations.push(makeViolation(jobLine, `${prefix}job "${id}" must be a mapping`, file));
      continue;
    }
    const entry = { id, job, line: jobLine };
    jobs.push(entry);
    jobsMap.set(id, entry);
  }

  return { jobs, jobsMap, violations };
}

function collectStepsFromSequence(rawSteps, stepsLine, locations, { scope, jobId, file }, steps, violations) {
  if (!Array.isArray(rawSteps)) {
    violations.push(makeViolation(stepsLine, `${scope} steps must be a sequence`, file));
    return;
  }

  const stepsMeta = locations?.get(rawSteps);
  for (let index = 0; index < rawSteps.length; index += 1) {
    const step = rawSteps[index];
    const stepLine = stepsMeta?.items?.[index]?.line ?? stepsLine;
    if (!isPlainObject(step)) {
      violations.push(makeViolation(stepLine, `${scope} step #${index + 1} must be a mapping`, file));
      continue;
    }
    steps.push({ step, index, line: stepLine, scope, jobId });
  }
}

/**
 * Extract all parsed steps from a GitHub Actions workflow (`jobs.<id>.steps`),
 * composite action (`runs.steps`), or standalone `steps:` mapping, failing
 * closed when `jobs`, `runs`, `steps`, or any step item has an invalid type.
 */
export function getDocumentSteps(doc, locations, { file } = {}) {
  const steps = [];
  const violations = [];

  if (Object.hasOwn(doc, 'jobs') && doc.jobs !== null && doc.jobs !== undefined) {
    const { jobs, violations: jobViolations } = getWorkflowJobs(doc, locations, { file });
    violations.push(...jobViolations);
    for (const { id, job, line: jobLine } of jobs) {
      if (!Object.hasOwn(job, 'steps') || job.steps === null || job.steps === undefined) continue;
      const stepsLine = getKeyLine(locations, job, 'steps', jobLine);
      collectStepsFromSequence(
        job.steps,
        stepsLine,
        locations,
        { scope: `job "${id}"`, jobId: id, file },
        steps,
        violations,
      );
    }
  }

  if (Object.hasOwn(doc, 'runs') && doc.runs !== null && doc.runs !== undefined) {
    const runsLine = getKeyLine(locations, doc, 'runs', 1);
    if (!isPlainObject(doc.runs)) {
      violations.push(makeViolation(runsLine, 'runs must be a mapping', file));
    } else if (Object.hasOwn(doc.runs, 'steps') && doc.runs.steps !== null && doc.runs.steps !== undefined) {
      const stepsLine = getKeyLine(locations, doc.runs, 'steps', runsLine);
      collectStepsFromSequence(
        doc.runs.steps,
        stepsLine,
        locations,
        { scope: 'runs', jobId: null, file },
        steps,
        violations,
      );
    }
  }

  if (Object.hasOwn(doc, 'steps') && doc.steps !== null && doc.steps !== undefined) {
    const stepsLine = getKeyLine(locations, doc, 'steps', 1);
    collectStepsFromSequence(
      doc.steps,
      stepsLine,
      locations,
      { scope: 'top-level', jobId: null, file },
      steps,
      violations,
    );
  }

  return { steps, violations };
}
