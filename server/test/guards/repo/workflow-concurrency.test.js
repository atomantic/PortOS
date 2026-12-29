import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  getDocumentSteps,
  getKeyLine,
  getWorkflowJobs,
  isPlainObject,
  listYamlFiles,
  parseWorkflowYaml,
} from '../../../../scripts/lib/githubActionsYaml.js';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
const WORKFLOW_FILES = listYamlFiles(WORKFLOWS_DIR).map((path) => basename(path));

const PR_ONLY_TRIGGERS = new Set(['pull_request', 'pull_request_target']);

/** Extract top-level GitHub Actions trigger names from a parsed workflow document. */
function extractWorkflowTriggers(doc) {
  if (!Object.hasOwn(doc, 'on')) return [];
  const triggers = doc.on;
  if (typeof triggers === 'string') {
    const trimmed = triggers.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(triggers)) {
    return triggers
      .filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim());
  }
  if (isPlainObject(triggers)) {
    return Object.keys(triggers);
  }
  return [];
}

/** True when `cancel-in-progress` unconditionally cancels active runs. */
function isUnconditionalCancelInProgress(value) {
  if (value === true) return true;
  if (typeof value !== 'string') return false;
  return /^(?:true|\$\{\{\s*true\s*\}\})$/i.test(value.trim());
}

/**
 * Validate that a workflow declares a non-empty top-level `concurrency` string
 * or a mapping with a non-empty `group`, fails closed on malformed YAML, and
 * does not set unconditional `cancel-in-progress: true` when non-PR triggers
 * are present.
 */
function validateTopLevelConcurrency(yaml, file) {
  const { doc, locations, violations: parseViolations } = parseWorkflowYaml(yaml, file);
  if (parseViolations.length > 0) return parseViolations;

  const push = (line, reason) => [file === undefined ? { line, reason } : { file, line, reason }];
  if (!Object.hasOwn(doc, 'concurrency')) {
    return push(1, 'missing top-level concurrency block');
  }
  const concurrencyLine = getKeyLine(locations, doc, 'concurrency', 1);
  const concurrency = doc.concurrency;
  if (typeof concurrency === 'string') {
    return concurrency.trim().length > 0
      ? []
      : push(concurrencyLine, 'top-level concurrency string must be non-empty');
  }
  if (isPlainObject(concurrency)) {
    const violations = [];
    const group = concurrency.group;
    if (typeof group !== 'string' || group.trim().length === 0) {
      const groupLine = Object.hasOwn(concurrency, 'group')
        ? getKeyLine(locations, concurrency, 'group', concurrencyLine)
        : concurrencyLine;
      violations.push(...push(groupLine, 'top-level concurrency mapping must declare a non-empty group'));
    }

    const nonPrTriggers = extractWorkflowTriggers(doc).filter((trigger) => !PR_ONLY_TRIGGERS.has(trigger));
    if (nonPrTriggers.length > 0 && isUnconditionalCancelInProgress(concurrency['cancel-in-progress'])) {
      const cancelLine = getKeyLine(locations, concurrency, 'cancel-in-progress', concurrencyLine);
      violations.push(...push(
        cancelLine,
        `non-PR workflow (${nonPrTriggers.join(', ')}) must not set unconditional cancel-in-progress: true`,
      ));
    }

    return violations;
  }
  return push(concurrencyLine, 'top-level concurrency must be a non-empty string or a mapping with a non-empty group');
}

/** True when a workflow declares a valid non-empty top-level `concurrency` block. */
function hasTopLevelConcurrency(yaml) {
  return validateTopLevelConcurrency(yaml).length === 0;
}

/** Extract all step `run:` scripts from a parsed workflow YAML document. */
function extractRunScripts(yaml) {
  const { doc, locations, violations: parseViolations } = parseWorkflowYaml(yaml);
  if (parseViolations.length > 0) return null;
  const { steps, violations: stepViolations } = getDocumentSteps(doc, locations);
  if (stepViolations.length > 0) return null;
  return steps
    .filter(({ step }) => typeof step.run === 'string' && step.run.trim().length > 0)
    .map(({ step, line, jobId }) => ({
      jobId,
      name: Object.hasOwn(step, 'name') && step.name !== null && step.name !== undefined ? String(step.name) : '',
      line: getKeyLine(locations, step, 'run', line),
      script: step.run.trimEnd(),
    }));
}

/** Extract the `Request picodot` (or `gh api`) `run:` script body from auto-reviewer.yml. */
function extractRunScript(yaml) {
  const scripts = extractRunScripts(yaml);
  if (!scripts || scripts.length === 0) return null;
  const target = scripts.find((entry) => entry.name === 'Request picodot')
    ?? scripts.find((entry) => /\bgh\s+api\b/.test(entry.script))
    ?? scripts[0];
  return target.script;
}

/**
 * Verify auto-reviewer.yml retains its PR-scoped serialization, draft filter,
 * checkout-free boundary, pipefail, and standalone-jq paginated review lookup.
 */
function findAutoReviewerGuardViolations(yaml) {
  const { doc, locations, violations: parseViolations } = parseWorkflowYaml(yaml);
  if (parseViolations.length > 0) return parseViolations.map((v) => v.reason);

  const violations = [];
  if (!Object.hasOwn(doc, 'concurrency') || !isPlainObject(doc.concurrency)) {
    violations.push('missing top-level concurrency block');
  } else {
    const group = typeof doc.concurrency.group === 'string' ? doc.concurrency.group.trim() : '';
    if (!/^auto-reviewer-\$\{\{\s*github\.event\.pull_request\.number\s*\}\}$/.test(group)) {
      violations.push('concurrency.group must be scoped to auto-reviewer-${{ github.event.pull_request.number }}');
    }
    if (doc.concurrency['cancel-in-progress'] !== false) {
      violations.push('concurrency.cancel-in-progress must be false');
    }
  }

  const { jobsMap, violations: jobViolations } = getWorkflowJobs(doc, locations);
  violations.push(...jobViolations.map((v) => v.reason));

  const requestJob = jobsMap.get('request')?.job;
  const excludesDrafts = typeof requestJob?.if === 'string' && /!github\.event\.pull_request\.draft\b/.test(requestJob.if);
  if (!excludesDrafts) {
    violations.push('request job condition must exclude draft PRs with !github.event.pull_request.draft');
  }

  const { steps, violations: stepViolations } = getDocumentSteps(doc, locations);
  if (jobViolations.length === 0) {
    violations.push(...stepViolations.map((v) => v.reason));
  }

  const usesCheckout = steps.some(({ step }) => typeof step.uses === 'string' && /\bactions\/checkout\b/.test(step.uses));
  if (usesCheckout) {
    violations.push('auto-reviewer.yml must remain checkout-free (no actions/checkout)');
  }

  const runScripts = steps
    .filter(({ step }) => typeof step.run === 'string' && step.run.trim().length > 0)
    .map(({ step }) => step.run);

  const ghApiScripts = runScripts.filter((script) => /\bgh\s+api\b/.test(script));
  const scriptsNeedingPipefail = ghApiScripts.length > 0 ? ghApiScripts : runScripts;
  const hasPipefail = scriptsNeedingPipefail.length > 0 && scriptsNeedingPipefail.every((script) =>
    /(?:^|\n)\s*set\s+(?:-[a-zA-Z]*o\s+pipefail|-[a-zA-Z]*\s+-o\s+pipefail)/.test(script),
  );
  if (!hasPipefail) {
    violations.push('run script must enable pipefail so gh api failures propagate');
  }

  const ghApiLines = runScripts.flatMap((script) =>
    script.replace(/\\\n\s*/g, ' ').split('\n').filter((line) => /\bgh\s+api\b/.test(line)),
  );
  const slurpCalls = ghApiLines.filter((line) => /--paginate\b/.test(line) && /--slurp\b/.test(line));
  if (slurpCalls.length === 0) {
    violations.push('synchronize review lookup must pass both --paginate and --slurp to gh api');
  }
  const combinesSlurpWithGhJq = slurpCalls.some((line) => {
    const beforePipe = line.split('|')[0];
    return /(?:^|\s)(?:--jq|-q|--template|-t)(?:\s|=|$)/.test(beforePipe);
  });
  if (combinesSlurpWithGhJq) {
    violations.push('gh api --slurp cannot be combined with --jq/-q; pipe to standalone jq instead');
  }
  const pipesSlurpToJq = slurpCalls.some((line) => /\|\s*jq\b/.test(line));
  if (slurpCalls.length > 0 && !pipesSlurpToJq) {
    violations.push('synchronize review lookup must pipe gh api --paginate --slurp to standalone jq');
  }

  return violations;
}

/**
 * Stub `gh` CLI enforcing upstream `gh api` flag validation
 * (cli/cli pkg/cmd/api/api.go: --slurp cannot be combined with --jq/--template
 * and requires --paginate) and recording every invocation for assertions.
 */
const GH_SHIM_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$GH_STUB_LOG"

if [ "\${1:-}" != "api" ]; then
  echo "unexpected gh subcommand: \${1:-}" >&2
  exit 1
fi
shift

method="GET"
has_paginate=0
has_slurp=0
has_jq=0
has_template=0
endpoint=""
fields=()

while [ $# -gt 0 ]; do
  case "$1" in
    --paginate) has_paginate=1; shift ;;
    --slurp) has_slurp=1; shift ;;
    --jq|-q) has_jq=1; shift 2 ;;
    --jq=*|-q=*) has_jq=1; shift ;;
    --template|-t) has_template=1; shift 2 ;;
    --template=*|-t=*) has_template=1; shift ;;
    -X|--method) method="$2"; shift 2 ;;
    -f|--raw-field) fields+=("$2"); shift 2 ;;
    -*) echo "unexpected flag: $1" >&2; exit 1 ;;
    *) endpoint="$1"; shift ;;
  esac
done

if [ "$has_slurp" -eq 1 ] && [ "$has_paginate" -eq 0 ]; then
  echo "the --slurp flag requires --paginate" >&2
  exit 1
fi
if [ "$has_slurp" -eq 1 ] && { [ "$has_jq" -eq 1 ] || [ "$has_template" -eq 1 ]; }; then
  echo "the --slurp flag cannot be used with --jq or --template" >&2
  exit 1
fi

case "$method $endpoint" in
  "GET repos/atomantic/PortOS/pulls/42/reviews?per_page=100")
    if [ "\${GH_STUB_REVIEWS_EXIT:-0}" -ne 0 ]; then
      echo "simulated reviews API failure" >&2
      exit "\${GH_STUB_REVIEWS_EXIT}"
    fi
    printf '%s\\n' "\${GH_STUB_REVIEWS_JSON:-[]}"
    ;;
  "GET repos/atomantic/PortOS/pulls/42/requested_reviewers")
    if [ "\${GH_STUB_REQUESTED_EXIT:-0}" -ne 0 ]; then
      echo "simulated requested_reviewers API failure" >&2
      exit "\${GH_STUB_REQUESTED_EXIT}"
    fi
    printf '%s\\n' "\${GH_STUB_REQUESTED_JSON}"
    ;;
  "POST repos/atomantic/PortOS/pulls/42/requested_reviewers")
    if [ "\${fields[0]:-}" != "reviewers[]=picodot" ]; then
      echo "unexpected POST fields: \${fields[*]:-}" >&2
      exit 1
    fi
    printf '{}\\n'
    ;;
  *)
    echo "unexpected gh api call: $method $endpoint" >&2
    exit 1
    ;;
esac
`;

/** True on GitHub Actions Ubuntu runners where bash and jq are expected to be present. */
function isHostedUbuntuRun(platform = process.platform, env = process.env) {
  return platform === 'linux' && env.GITHUB_ACTIONS === 'true';
}

/** True when a CLI tool is executable on PATH. */
function hasCommand(cmd, env = process.env) {
  const result = spawnSync(cmd, ['--version'], { encoding: 'utf8', env });
  return !result.error && result.status === 0;
}

/**
 * Determine whether the POSIX bash/jq shell integration harness can run on this host,
 * and whether missing tools should fail closed (hosted Ubuntu CI) or skip cleanly
 * (native Windows and local developer environments without optional jq).
 */
function evaluateShellIntegrationSupport({
  platform = process.platform,
  env = process.env,
  probe = hasCommand,
} = {}) {
  const requireTools = isHostedUbuntuRun(platform, env);
  if (platform === 'win32') {
    return {
      canRun: false,
      requireTools: false,
      missingTools: [],
      reason: 'POSIX shell/jq integration harness is skipped on native Windows',
    };
  }
  const missingTools = ['bash', 'jq'].filter((tool) => !probe(tool, env));
  if (missingTools.length > 0) {
    return {
      canRun: false,
      requireTools,
      missingTools,
      reason: `missing required tool(s) for auto-reviewer shell integration tests: ${missingTools.join(', ')}`,
    };
  }
  return {
    canRun: true,
    requireTools,
    missingTools: [],
    reason: '',
  };
}

const SHELL_INTEGRATION_SUPPORT = evaluateShellIntegrationSupport();

/** Execute the extracted auto-reviewer.yml run script against the validating `gh` shim and real `jq`. */
function runAutoReviewerScript(script, {
  action = 'synchronize',
  reviewsJson = '[]',
  reviewsExit = 0,
  requestedJson = '{"users":[]}',
  requestedExit = 0,
} = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), 'auto-reviewer-test-'));
  try {
    const ghPath = join(tempDir, 'gh');
    const logPath = join(tempDir, 'gh.log');
    writeFileSync(ghPath, GH_SHIM_SCRIPT, 'utf8');
    chmodSync(ghPath, 0o755);
    writeFileSync(logPath, '', 'utf8');

    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${tempDir}${delimiter}${process.env.PATH ?? ''}`,
        REPO: 'atomantic/PortOS',
        PR_NUMBER: '42',
        ACTION: action,
        GH_STUB_LOG: logPath,
        GH_STUB_REVIEWS_JSON: reviewsJson,
        GH_STUB_REVIEWS_EXIT: String(reviewsExit),
        GH_STUB_REQUESTED_JSON: requestedJson,
        GH_STUB_REQUESTED_EXIT: String(requestedExit),
      },
    });

    const calls = readFileSync(logPath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('GitHub Actions concurrency contract', () => {
  it('every workflow declares a valid top-level concurrency block without unconditional non-PR cancellation', () => {
    expect(WORKFLOW_FILES.length).toBeGreaterThan(0);
    const violations = WORKFLOW_FILES.flatMap((name) =>
      validateTopLevelConcurrency(readText(join(WORKFLOWS_DIR, name)), name),
    );
    expect(violations).toEqual([]);
  });

  it('rejects workflows that omit, comment out, empty, null, malform, or only job-scope concurrency', () => {
    expect(hasTopLevelConcurrency('name: Valid\nconcurrency:\n  group: pr-${{ github.ref }}\n')).toBe(true);
    expect(hasTopLevelConcurrency('name: ValidShorthand\nconcurrency: deploy-prod\n')).toBe(true);
    expect(hasTopLevelConcurrency('name: Missing\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: Commented\n# concurrency:\n#   group: test\njobs:\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: Empty\nconcurrency:\njobs:\n  build:\n    runs-on: ubuntu-latest\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: EmptyMapping\nconcurrency: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: NullConcurrency\nconcurrency: null\njobs:\n  build:\n    runs-on: ubuntu-latest\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: EmptyString\nconcurrency: "   "\njobs:\n  build:\n    runs-on: ubuntu-latest\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: JobScopedOnly\njobs:\n  build:\n    concurrency:\n      group: job-only\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: Malformed\nconcurrency: { group: [unclosed\n')).toBe(false);

    expect(validateTopLevelConcurrency('name: EmptyMapping\nconcurrency: {}\n', 'bad.yml')).toEqual([
      expect.objectContaining({ file: 'bad.yml', line: 2, reason: expect.stringMatching(/non-empty group/) }),
    ]);
    expect(validateTopLevelConcurrency('name: NullConcurrency\nconcurrency: null\n', 'bad.yml')).toEqual([
      expect.objectContaining({ file: 'bad.yml', line: 2, reason: expect.stringMatching(/non-empty string or a mapping/) }),
    ]);
    expect(validateTopLevelConcurrency('name: Malformed\nconcurrency: { group: [unclosed\n', 'bad.yml')).toEqual([
      expect.objectContaining({ file: 'bad.yml', reason: expect.stringMatching(/YAML parse error:/) }),
    ]);
  });

  it('rejects unconditional cancel-in-progress: true on workflows with non-PR triggers', () => {
    const nonPrWithCancelTrue = [
      'name: ScheduledCancel',
      'on:',
      '  schedule:',
      '    - cron: "23 5 * * 1"',
      '  workflow_dispatch:',
      '  pull_request:',
      'concurrency:',
      '  group: scan-${{ github.ref }}',
      '  cancel-in-progress: true',
      '',
    ].join('\n');
    expect(validateTopLevelConcurrency(nonPrWithCancelTrue, 'scan.yml')).toEqual([
      expect.objectContaining({
        file: 'scan.yml',
        line: 9,
        reason: expect.stringMatching(/non-PR workflow \(schedule, workflow_dispatch\) must not set unconditional cancel-in-progress: true/),
      }),
    ]);

    expect(hasTopLevelConcurrency('name: PushString\non: push\nconcurrency:\n  group: g\n  cancel-in-progress: true\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: PushArray\non: [push, pull_request]\nconcurrency:\n  group: g\n  cancel-in-progress: true\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: WorkflowRun\non:\n  workflow_run:\n    workflows: [CI]\nconcurrency:\n  group: g\n  cancel-in-progress: true\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: QuotedTrue\non: workflow_dispatch\nconcurrency:\n  group: g\n  cancel-in-progress: "true"\n')).toBe(false);
    expect(hasTopLevelConcurrency('name: ExprTrue\non: schedule\nconcurrency:\n  group: g\n  cancel-in-progress: ${{ true }}\n')).toBe(false);
  });

  it('allows cancel-in-progress: false, omitted, or PR-scoped expressions on non-PR workflows and true on PR-only workflows', () => {
    expect(validateTopLevelConcurrency([
      'name: NonPrFalse',
      'on:',
      '  schedule:',
      '    - cron: "0 0 * * *"',
      '  workflow_dispatch:',
      'concurrency:',
      '  group: nightly',
      '  cancel-in-progress: false',
      '',
    ].join('\n'))).toEqual([]);

    expect(validateTopLevelConcurrency([
      'name: NonPrOmitted',
      'on:',
      '  push:',
      '    branches: [main]',
      '  workflow_dispatch:',
      'concurrency:',
      '  group: release-${{ github.sha }}',
      '',
    ].join('\n'))).toEqual([]);

    expect(validateTopLevelConcurrency([
      'name: NonPrScopedExpr',
      'on:',
      '  schedule:',
      '    - cron: "23 5 * * 1"',
      '  workflow_dispatch:',
      '  pull_request:',
      'concurrency:',
      '  group: scan-${{ github.event.pull_request.number || (github.event_name == \'schedule\' && \'schedule\') || github.ref }}',
      '  cancel-in-progress: ${{ github.event_name == \'pull_request\' }}',
      '',
    ].join('\n'))).toEqual([]);

    expect(validateTopLevelConcurrency([
      'name: PrOnlyMapping',
      'on:',
      '  pull_request:',
      '    branches: [main]',
      'concurrency:',
      '  group: pr-${{ github.event.pull_request.number }}',
      '  cancel-in-progress: true',
      '',
    ].join('\n'))).toEqual([]);

    expect(hasTopLevelConcurrency('name: PrOnlyString\non: pull_request\nconcurrency:\n  group: pr\n  cancel-in-progress: true\n')).toBe(true);
    expect(hasTopLevelConcurrency('name: PrOnlyArray\non: [pull_request]\nconcurrency:\n  group: pr\n  cancel-in-progress: true\n')).toBe(true);
  });
});

describe('auto-reviewer.yml workflow guards', () => {
  const autoReviewerYaml = readText(join(WORKFLOWS_DIR, 'auto-reviewer.yml'));
  const runScript = extractRunScript(autoReviewerYaml);

  it('retains concurrency, draft exclusion, checkout-free boundary, pipefail, and standalone-jq slurp lookup', () => {
    expect(findAutoReviewerGuardViolations(autoReviewerYaml)).toEqual([]);
    expect(runScript).toBeTruthy();
  });

  it('fails when concurrency, draft filter, pagination, standalone jq, pipefail, or checkout-free guards are broken', () => {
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

    const withCheckout = `${autoReviewerYaml}\n      - uses: actions/checkout@v4\n`;
    expect(findAutoReviewerGuardViolations(withCheckout)).toContain(
      'auto-reviewer.yml must remain checkout-free (no actions/checkout)',
    );

    const withoutPipefail = autoReviewerYaml.replace(/^ *set -euo pipefail\n/m, '');
    expect(findAutoReviewerGuardViolations(withoutPipefail)).toContain(
      'run script must enable pipefail so gh api failures propagate',
    );

    const withoutPaginate = autoReviewerYaml.replace('--paginate ', '');
    expect(findAutoReviewerGuardViolations(withoutPaginate)).toContain(
      'synchronize review lookup must pass both --paginate and --slurp to gh api',
    );

    const withoutSlurp = autoReviewerYaml.replace(' --slurp', '');
    expect(findAutoReviewerGuardViolations(withoutSlurp)).toContain(
      'synchronize review lookup must pass both --paginate and --slurp to gh api',
    );

    const withSlurpAndGhJq = autoReviewerYaml.replace('| jq -r ', '--jq ');
    expect(findAutoReviewerGuardViolations(withSlurpAndGhJq)).toContain(
      'gh api --slurp cannot be combined with --jq/-q; pipe to standalone jq instead',
    );

    const withFlowCheckout = `${autoReviewerYaml}\n      - { name: Flow checkout, uses: actions/checkout@v7 }\n`;
    expect(findAutoReviewerGuardViolations(withFlowCheckout)).toContain(
      'auto-reviewer.yml must remain checkout-free (no actions/checkout)',
    );

    const withPrecedingRunBlock = autoReviewerYaml.replace(
      '    steps:\n',
      [
        '    steps:',
        '      - name: Log context',
        '        run: |',
        '          set -euo pipefail',
        '          echo "starting"',
        '',
      ].join('\n'),
    );
    expect(findAutoReviewerGuardViolations(withPrecedingRunBlock)).toEqual([]);
    expect(extractRunScript(withPrecedingRunBlock)).toContain('gh api --paginate --slurp');

    const withSecondBrokenRunBlock = withPrecedingRunBlock.replace('| jq -r ', '--jq ');
    expect(findAutoReviewerGuardViolations(withSecondBrokenRunBlock)).toContain(
      'gh api --slurp cannot be combined with --jq/-q; pipe to standalone jq instead',
    );

    expect(findAutoReviewerGuardViolations('concurrency: { group: [unclosed\n')).toEqual([
      expect.stringMatching(/YAML parse error:/),
    ]);
  });

  it('skips shell/jq integration on Windows or hosts without jq, but requires both tools on hosted Ubuntu', () => {
    const allTools = () => true;
    const bashOnly = (cmd) => cmd === 'bash';
    const noTools = () => false;

    expect(evaluateShellIntegrationSupport({
      platform: 'win32',
      env: { GITHUB_ACTIONS: 'true' },
      probe: allTools,
    })).toMatchObject({ canRun: false, requireTools: false, missingTools: [] });

    expect(evaluateShellIntegrationSupport({
      platform: 'darwin',
      env: {},
      probe: bashOnly,
    })).toMatchObject({ canRun: false, requireTools: false, missingTools: ['jq'] });

    expect(evaluateShellIntegrationSupport({
      platform: 'darwin',
      env: {},
      probe: allTools,
    })).toMatchObject({ canRun: true, requireTools: false, missingTools: [] });

    expect(evaluateShellIntegrationSupport({
      platform: 'linux',
      env: {},
      probe: bashOnly,
    })).toMatchObject({ canRun: false, requireTools: false, missingTools: ['jq'] });

    expect(evaluateShellIntegrationSupport({
      platform: 'linux',
      env: { GITHUB_ACTIONS: 'true' },
      probe: bashOnly,
    })).toMatchObject({ canRun: false, requireTools: true, missingTools: ['jq'] });

    expect(evaluateShellIntegrationSupport({
      platform: 'linux',
      env: { GITHUB_ACTIONS: 'true' },
      probe: noTools,
    })).toMatchObject({ canRun: false, requireTools: true, missingTools: ['bash', 'jq'] });

    expect(evaluateShellIntegrationSupport({
      platform: 'linux',
      env: { GITHUB_ACTIONS: 'true' },
      probe: allTools,
    })).toMatchObject({ canRun: true, requireTools: true, missingTools: [] });
  });

  if (SHELL_INTEGRATION_SUPPORT.requireTools) {
    it('has bash and jq available on hosted Ubuntu runners', () => {
      expect(
        SHELL_INTEGRATION_SUPPORT.missingTools,
        SHELL_INTEGRATION_SUPPORT.reason,
      ).toEqual([]);
    });
  }

  describe.skipIf(!SHELL_INTEGRATION_SUPPORT.canRun)('auto-reviewer.yml shell/jq runtime behavior', () => {
    it('requests picodot on synchronize when paginated reviews (>100) end in CHANGES_REQUESTED', () => {
      const page1 = [
        { user: { login: 'picodot' }, state: 'APPROVED' },
        { user: null, state: 'COMMENTED' },
        ...Array.from({ length: 98 }, () => ({ user: { login: 'other-reviewer' }, state: 'COMMENTED' })),
      ];
      const page2 = [{ user: { login: 'picodot' }, state: 'CHANGES_REQUESTED' }];
      const result = runAutoReviewerScript(runScript, {
        action: 'synchronize',
        reviewsJson: JSON.stringify([page1, page2]),
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([
        'api --paginate --slurp repos/atomantic/PortOS/pulls/42/reviews?per_page=100',
        'api -X POST repos/atomantic/PortOS/pulls/42/requested_reviewers -f reviewers[]=picodot',
      ]);
    });

    it('does not re-request picodot on synchronize after approval', () => {
      const page1 = [{ user: { login: 'picodot' }, state: 'CHANGES_REQUESTED' }];
      const page2 = [{ user: { login: 'picodot' }, state: 'APPROVED' }];
      const result = runAutoReviewerScript(runScript, {
        action: 'synchronize',
        reviewsJson: JSON.stringify([page1, page2]),
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([
        'api --paginate --slurp repos/atomantic/PortOS/pulls/42/reviews?per_page=100',
      ]);
    });

    it('requests picodot on synchronize when no review exists yet and picodot is not requested (concurrency coalescing)', () => {
      for (const reviewsJson of ['[]', '[[]]', JSON.stringify([[{ user: { login: 'other' }, state: 'COMMENTED' }]])]) {
        const result = runAutoReviewerScript(runScript, {
          action: 'synchronize',
          reviewsJson,
          requestedJson: JSON.stringify({ users: [{ login: 'someone-else' }], teams: [] }),
        });

        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toEqual([
          'api --paginate --slurp repos/atomantic/PortOS/pulls/42/reviews?per_page=100',
          'api repos/atomantic/PortOS/pulls/42/requested_reviewers',
          'api -X POST repos/atomantic/PortOS/pulls/42/requested_reviewers -f reviewers[]=picodot',
        ]);
      }
    });

    it('does not duplicate request on synchronize when no review exists yet and picodot is already requested', () => {
      const result = runAutoReviewerScript(runScript, {
        action: 'synchronize',
        reviewsJson: '[[]]',
        requestedJson: JSON.stringify({ users: [{ login: 'picodot' }], teams: [] }),
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([
        'api --paginate --slurp repos/atomantic/PortOS/pulls/42/reviews?per_page=100',
        'api repos/atomantic/PortOS/pulls/42/requested_reviewers',
      ]);
    });

    it('requests picodot directly on opened and ready_for_review', () => {
      for (const action of ['opened', 'ready_for_review']) {
        const result = runAutoReviewerScript(runScript, { action });
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toEqual([
          'api -X POST repos/atomantic/PortOS/pulls/42/requested_reviewers -f reviewers[]=picodot',
        ]);
      }
    });

    it('propagates gh api failures via pipefail without posting a review request', () => {
      const reviewsFailure = runAutoReviewerScript(runScript, {
        action: 'synchronize',
        reviewsExit: 1,
      });
      expect(reviewsFailure.status).not.toBe(0);
      expect(reviewsFailure.calls).toEqual([
        'api --paginate --slurp repos/atomantic/PortOS/pulls/42/reviews?per_page=100',
      ]);

      const requestedFailure = runAutoReviewerScript(runScript, {
        action: 'synchronize',
        reviewsJson: '[[]]',
        requestedExit: 1,
      });
      expect(requestedFailure.status).not.toBe(0);
      expect(requestedFailure.calls).toEqual([
        'api --paginate --slurp repos/atomantic/PortOS/pulls/42/reviews?per_page=100',
        'api repos/atomantic/PortOS/pulls/42/requested_reviewers',
      ]);
    });
  });
});
