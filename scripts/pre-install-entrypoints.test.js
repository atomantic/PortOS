/**
 * Guard for the pre-install zone: the CI `Plan test impact` job checks out the
 * repo and immediately runs `node scripts/ci-base-sha.js` and
 * `node scripts/ci-test-plan.js` — with no `npm ci` before them. Those two
 * scripts, and everything they transitively import, therefore have to load
 * from a bare checkout, using Node builtins only.
 *
 * Nothing enforces that today, and the failure is invisible until it isn't:
 * `server/lib/` is one `import { z } from 'zod'` away from unloadable (its
 * barrel already is), so "just move the shared helper somewhere tidier" would
 * take out the first job in CI — the one that decides what every other job
 * runs. That makes it latent rather than live, which is exactly why it needs a
 * guard rather than a comment.
 *
 * This is also why scripts/lib/directInvocation.js stays in scripts/lib/
 * rather than moving to server/lib/ alongside the other pure helpers: it is
 * imported by both pre-install entrypoints.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  getDocumentSteps,
  isPlainObject,
  listYamlFiles,
  parseWorkflowYaml,
} from './lib/githubActionsYaml.js';
import { moduleSpecifiers } from './lib/moduleGraph.js';

const REPO_ROOT = join(import.meta.dirname, '..');
const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows');
const ACTIONS_DIR = join(REPO_ROOT, '.github/actions');
const CHECKOUT_ACTION_RE = /^actions\/checkout(?:@|$)/;

// `relative()` yields backslashes on Windows, where every repo-relative
// comparison ("does this start with scripts/?", workflow path equality) would
// fail on win32 CI alone.
const toPosixPath = (path) => path.split(sep).join('/');

/** Run by the CI `impact` job before any dependency install. */
const PRE_INSTALL_ENTRYPOINTS = [
  'scripts/ci-dependabot-admission.js',
  'scripts/ci-base-sha.js',
  'scripts/ci-test-plan.js',
  'scripts/check-import-case.js',
  'scripts/scan-diff-hidden-content.js',
  'scripts/lib/dbImage.js',
];

/**
 * Scripts that must ALSO load from a bare checkout, but for their own reason
 * rather than because CI runs them first — so they get the builtin-only
 * assertion without the CI-wiring one.
 *
 * `doctor.js` is here because a missing `node_modules` is precisely the
 * failure it exists to explain (#5304): if it needed `npm install` to have
 * succeeded, the one install state that most needs a diagnostic would get a
 * module-resolution stack trace instead. Its `pg` import is a dynamic
 * `import()` inside the database probe for the same reason, which is why it
 * does not show up in this static walk.
 *
 * `ci-gate-report.js` runs on the two gate jobs, which check out the repo for
 * this one script and deliberately install nothing.
 * It would otherwise be one careless import away from making the required
 * check unloadable.
 *
 * `portos-acp.js` is launched directly by an ACP editor (docs/ACP.md), often
 * from a checkout whose dependencies were never installed for that user.
 *
 * `setup.js` and the helpers it calls (`setup-hooks.js`, `ensure-ffmpeg.js`,
 * `install-slashdo.js`) are the first-run install pipeline (#16820): they run
 * on a fresh clone before `npm install` has created any node_modules, so one
 * non-builtin import would strand a new user on a module-resolution error.
 */
const BARE_CHECKOUT_SCRIPTS = [
  'scripts/ci-gate-report.js',
  'scripts/ci-nightly-report.js',
  'scripts/ci-capacity-retry.js',
  'scripts/doctor.js',
  'scripts/checkGitVersion.js',
  'scripts/setup.js',
  'scripts/setup-hooks.js',
  'scripts/update.mjs',
  'scripts/ensure-ffmpeg.js',
  'scripts/install-slashdo.js',
  // update.mjs runs these before it repairs a missing or damaged node_modules.
  'scripts/setup-browser.js',
  'scripts/setup-ghostty.js',
  'scripts/setup-cert.js',
  'scripts/setup-guide.js',
  'scripts/portos-acp.js',
  // The impact planner loads this only when it needs to count cold candidates.
  'scripts/lib/testMemoRunner.js',
  // Runs in the CI lint job before setup-client so hygiene-only runs skip npm ci.
  'scripts/repo-health-audit.js',
  // Non-JS linters run in the CI lint job without setup-client when js_lint is false.
  'scripts/install-actionlint.js',
  'scripts/run-actionlint.js',
  'scripts/run-shellcheck.js',
  'scripts/install-ruff.js',
  'scripts/run-ruff.js',
  // Runs in CI `node-minimum` before `npm ci` and at the front of root `dev`/`start`.
  'scripts/checkNodeVersion.js',
  // Runs in `.github/actions/setup-server/action.yml` before `npm ci --prefix server`;
  // transitively imports `server/lib/`, so it stays out of SPARSE_CHECKOUT_SCRIPTS.
  'scripts/trusted-rebuild-stamp.js',
  // Runs in `.github/workflows/runtime-image-security.yml` `plan` and `unavailable`
  // sparse-checkout jobs (uses a guarded dynamic import for `server/lib/superColliderRuntime.js`).
  'scripts/runtime-image-security.js',
  // Invoked by `.github/actions/publish-merged-memo/action.yml` from sparse-checkout jobs.
  'scripts/merge-test-memo.js',
  // Runs from a bare checkout before dependency installation.
  'scripts/eidoverse-acceptance.js',
  // Run in `.github/workflows/release.yml` with no `npm ci`.
  'scripts/release-version-change.js',
  'scripts/check-published-release.js',
  'scripts/verify-release-tag.js',
  'scripts/verify-ci-status.js',
  'scripts/release-title.js',
];

const BUILTINS = new Set(builtinModules);
const isBuiltin = (specifier) => BUILTINS.has(specifier.replace(/^node:/, ''));

/**
 * Static import/export specifiers. Uses the planner's own tokenizer, which
 * skips comments and string literals, so a keyword table such as
 * `['from', 'import']` cannot fake a specifier (#17700). Literal `import()`
 * calls stay excluded: a guarded dynamic import (doctor.js's `pg`) is lazy on
 * purpose.
 */
const importSpecifiers = (source) => moduleSpecifiers(source).statics;

/**
 * Every specifier reachable from `entry`, transitively, split into the bare
 * ones and the repo-relative FILES the walk visited (`entry` included).
 */
function specifiersReachableFrom(entry) {
  const files = new Set();
  const bare = new Set();
  const walk = (relativePath) => {
    if (files.has(relativePath)) return;
    files.add(relativePath);
    for (const specifier of importSpecifiers(readFileSync(join(REPO_ROOT, relativePath), 'utf8'))) {
      if (!specifier.startsWith('.')) {
        bare.add(specifier);
        continue;
      }
      walk(toPosixPath(relative(REPO_ROOT, resolve(dirname(join(REPO_ROOT, relativePath)), specifier))));
    }
  };
  walk(entry);
  return { bare: [...bare], files: [...files] };
}

/**
 * Parse a workflow YAML document and extract every `actions/checkout` step
 * with a non-empty `with['sparse-checkout']` value, failing closed on any YAML
 * parse, step-structure, or `with`/`sparse-checkout` type violation.
 */
function findSparseCheckoutSteps(yamlText, file) {
  const { doc, locations, violations: parseViolations } = parseWorkflowYaml(yamlText, file);
  if (parseViolations.length > 0) return { jobs: [], violations: parseViolations };

  const { steps, violations } = getDocumentSteps(doc, locations, { file });
  const jobs = [];

  for (const { step, jobId, line } of steps) {
    if (typeof step.uses !== 'string' || !CHECKOUT_ACTION_RE.test(step.uses)) continue;
    if (!Object.hasOwn(step, 'with') || step.with === null || step.with === undefined) continue;
    if (!isPlainObject(step.with)) {
      violations.push(file === undefined
        ? { line, reason: 'actions/checkout `with` must be a mapping' }
        : { file, line, reason: 'actions/checkout `with` must be a mapping' });
      continue;
    }
    if (!Object.hasOwn(step.with, 'sparse-checkout')) continue;
    const rawSparse = step.with['sparse-checkout'];
    if (rawSparse === null || rawSparse === undefined) continue;
    if (typeof rawSparse !== 'string') {
      violations.push(file === undefined
        ? { line, reason: 'actions/checkout `with.sparse-checkout` must be a string' }
        : { file, line, reason: 'actions/checkout `with.sparse-checkout` must be a string' });
      continue;
    }
    const paths = rawSparse
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (paths.length === 0) continue;
    jobs.push(file === undefined ? { jobId, paths } : { workflow: file, jobId, paths });
  }

  return { jobs, violations };
}

const bareSpecifiersReachableFrom = (entry) => specifiersReachableFrom(entry).bare;

describe('scripts that must load from a bare checkout', () => {
  // The walker decides whether the assertions below mean anything, so it is
  // verified against this file's own known imports rather than trusted.
  it('bareSpecifiersReachableFrom follows relative imports and collects bare ones', () => {
    const found = bareSpecifiersReachableFrom('scripts/ci-base-sha.js');
    expect(found).toContain('node:child_process');
    // Reached only through ./lib/directInvocation.js — proves it recursed.
    expect(found).toContain('node:fs');
    expect(found.every(isBuiltin)).toBe(true);
    expect(isBuiltin('zod')).toBe(false);
  });

  it('importSpecifiers ignores string literals that merely contain from/import', () => {
    expect(importSpecifiers("const WORDS = ['from', 'import'];")).toEqual([]);
  });

  it('importSpecifiers still collects real import, export-from and bare imports', () => {
    const source = [
      "import x from 'zod';",
      "export { y } from './z.js';",
      "import 'side-effect';",
      "const WORDS = ['from', 'import'];",
    ].join('\n');
    expect(importSpecifiers(source)).toEqual(['zod', './z.js', 'side-effect']);
  });

  it.each(PRE_INSTALL_ENTRYPOINTS)('%s is still wired into the CI impact job', (entry) => {
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(workflow).toContain(`node ${entry}`);
  });

  it.each([...PRE_INSTALL_ENTRYPOINTS, ...BARE_CHECKOUT_SCRIPTS])(
    '%s imports only Node builtins, transitively',
    (entry) => {
      const nonBuiltins = bareSpecifiersReachableFrom(entry).filter((s) => !isBuiltin(s));
      expect(nonBuiltins).toEqual([]);
    },
  );
});

/**
 * Builtin-only is NOT the same contract as fits-in-a-sparse-checkout, and the
 * difference is invisible until CI breaks: `scripts/run-ci-tests.js` reaches
 * `../server/lib/bufferedSpawn.js` today, which is builtin-only and would be
 * ABSENT under `sparse-checkout: scripts`. One such import added to a gate
 * script blocks every pull request with a module-not-found error.
 */
describe('scripts that run from a sparse checkout of scripts/', () => {
  /** Jobs that pass `sparse-checkout` → the scripts they run. */
  const SPARSE_CHECKOUT_SCRIPTS = [
    'scripts/ci-gate-report.js',
    'scripts/ci-nightly-report.js',
    'scripts/ci-capacity-retry.js',
    'scripts/runtime-image-security.js',
    'scripts/ci-dependabot-admission.js',
    'scripts/merge-test-memo.js',
  ];

  const EXPECTED_SPARSE_CHECKOUT_JOBS = [
    {
      workflow: '.github/workflows/ci-capacity-retry.yml',
      jobId: 'retry',
      paths: ['scripts'],
    },
    {
      workflow: '.github/workflows/ci.yml',
      jobId: 'gate',
      paths: ['scripts'],
    },
    {
      workflow: '.github/workflows/ci.yml',
      jobId: 'full-gate',
      paths: ['scripts'],
    },
    {
      workflow: '.github/workflows/ci.yml',
      jobId: 'publish-merged-memo-server',
      paths: [
        'scripts',
        '.github/actions/publish-merged-memo',
        '.github/actions/restore-memo-shard',
        '.github/actions/save-test-memo',
      ],
    },
    {
      workflow: '.github/workflows/ci.yml',
      jobId: 'publish-merged-memo-client',
      paths: [
        'scripts',
        '.github/actions/publish-merged-memo',
        '.github/actions/restore-memo-shard',
        '.github/actions/save-test-memo',
      ],
    },
    {
      workflow: '.github/workflows/main-health.yml',
      jobId: 'report',
      paths: ['scripts'],
    },
    {
      workflow: '.github/workflows/runtime-image-security.yml',
      jobId: 'plan',
      paths: ['scripts'],
    },
    {
      workflow: '.github/workflows/runtime-image-security.yml',
      jobId: 'unavailable',
      paths: ['scripts'],
    },
  ];

  it('the sparse jobs are exactly the ones claiming a sparse checkout', () => {
    // Discovery floor: parse every workflow YAML file so a new workflow or
    // multiline `sparse-checkout: |` block cannot bypass the cone contract.
    const workflowFiles = listYamlFiles(WORKFLOWS_DIR);
    const actionFiles = listYamlFiles(ACTIONS_DIR);
    expect(workflowFiles.length).toBeGreaterThan(0);
    expect(actionFiles.length).toBeGreaterThan(0);

    const discoveredJobs = [];
    const violations = [];
    const wiringTexts = [];

    for (const filePath of workflowFiles) {
      const rel = toPosixPath(relative(REPO_ROOT, filePath));
      const yamlText = readFileSync(filePath, 'utf8');
      wiringTexts.push(yamlText);
      const { jobs, violations: fileViolations } = findSparseCheckoutSteps(yamlText, rel);
      violations.push(...fileViolations);
      discoveredJobs.push(...jobs);
    }

    for (const filePath of actionFiles) {
      wiringTexts.push(readFileSync(filePath, 'utf8'));
    }

    expect(violations).toEqual([]);
    expect(discoveredJobs).toEqual(EXPECTED_SPARSE_CHECKOUT_JOBS);

    const allWiring = wiringTexts.join('\n');
    for (const entry of SPARSE_CHECKOUT_SCRIPTS) {
      expect(allWiring, entry).toContain(`node ${entry}`);
    }
  });

  it('discovers single-line and multiline sparse-checkout steps while ignoring comments', () => {
    const yaml = [
      'jobs:',
      '  single:',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      '        with:',
      '          persist-credentials: false',
      '          sparse-checkout: scripts',
      '  multiline:',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      '        with:',
      '          persist-credentials: false',
      '          sparse-checkout: |',
      '            scripts',
      '            .github/actions/publish-merged-memo',
      '  commented:',
      '    steps:',
      '      # sparse-checkout: scripts',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      '        with:',
      '          # sparse-checkout: scripts',
      '          persist-credentials: false',
      '      - name: Mention in run block',
      '        run: |',
      '          echo "sparse-checkout: scripts"',
    ].join('\n');

    expect(findSparseCheckoutSteps(yaml)).toEqual({
      jobs: [
        { jobId: 'single', paths: ['scripts'] },
        { jobId: 'multiline', paths: ['scripts', '.github/actions/publish-merged-memo'] },
      ],
      violations: [],
    });
  });

  it('fails closed on malformed workflow YAML and invalid sparse-checkout shapes', () => {
    const malformed = 'jobs:\n  broken:\n    steps: [unclosed';
    const malformedResult = findSparseCheckoutSteps(malformed, '.github/workflows/broken.yml');
    expect(malformedResult.jobs).toEqual([]);
    expect(malformedResult.violations).toEqual([
      expect.objectContaining({
        file: '.github/workflows/broken.yml',
        reason: expect.stringMatching(/YAML parse error:/),
      }),
    ]);

    const invalidSparseType = [
      'jobs:',
      '  bad-type:',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      '        with:',
      '          sparse-checkout:',
      '            - scripts',
    ].join('\n');
    const invalidTypeResult = findSparseCheckoutSteps(invalidSparseType, '.github/workflows/bad.yml');
    expect(invalidTypeResult.jobs).toEqual([]);
    expect(invalidTypeResult.violations).toEqual([
      expect.objectContaining({
        file: '.github/workflows/bad.yml',
        reason: expect.stringMatching(/sparse-checkout.*must be a string/),
      }),
    ]);
  });

  it.each(SPARSE_CHECKOUT_SCRIPTS)('%s reaches no file outside scripts/', (entry) => {
    const outside = specifiersReachableFrom(entry).files
      .filter((file) => !file.startsWith('scripts/'));

    expect(outside).toEqual([]);
  });

  it('the cone assertion can fail', () => {
    // Negative control against the exact escape it exists to catch.
    expect(specifiersReachableFrom('scripts/run-ci-tests.js').files)
      .toContain('server/lib/bufferedSpawn.js');
  });

  it('reports posix paths, so the cone check holds on Windows', () => {
    // `relative()` returns backslashes on win32. Without normalising, EVERY
    // reached file reads as outside scripts/ and the suite fails on Windows
    // CI alone — which is exactly how this was found.
    const { files } = specifiersReachableFrom('scripts/ci-gate-report.js');
    expect(files.length).toBeGreaterThan(1);
    expect(files.filter((file) => file.includes('\\'))).toEqual([]);
    expect(files).toContain('scripts/lib/directInvocation.js');
  });
});
