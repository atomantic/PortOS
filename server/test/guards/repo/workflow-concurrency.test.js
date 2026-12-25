import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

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

/** Extract the literal `run: |` script body from a workflow step. */
function extractRunScript(yaml) {
  const lines = yaml.split('\n');
  const start = lines.findIndex((line) => /^\s+run:\s*\|-?\s*$/.test(line));
  if (start === -1) return null;
  const runIndent = lines[start].match(/^(\s*)/)[1].length;
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) {
      body.push('');
      continue;
    }
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= runIndent) break;
    body.push(line);
  }
  const nonEmpty = body.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return null;
  const minIndent = Math.min(...nonEmpty.map((line) => line.match(/^(\s*)/)[1].length));
  return body.map((line) => line.slice(minIndent)).join('\n').trimEnd();
}

/**
 * Verify auto-reviewer.yml retains its PR-scoped serialization, draft filter,
 * checkout-free boundary, pipefail, and standalone-jq paginated review lookup.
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

  const usesCheckout = activeLines.some((line) => /\bactions\/checkout\b/.test(line));
  if (usesCheckout) {
    violations.push('auto-reviewer.yml must remain checkout-free (no actions/checkout)');
  }

  const script = extractRunScript(yaml) ?? '';
  const joinedScript = script.replace(/\\\n\s*/g, ' ');

  const hasPipefail = /(?:^|\n)\s*set\s+(?:-[a-zA-Z]*o\s+pipefail|-[a-zA-Z]*\s+-o\s+pipefail)/.test(script);
  if (!hasPipefail) {
    violations.push('run script must enable pipefail so gh api failures propagate');
  }

  const ghApiLines = joinedScript.split('\n').filter((line) => /\bgh\s+api\b/.test(line));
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

    const withoutPipefail = autoReviewerYaml.replace('set -euo pipefail\n', '');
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
