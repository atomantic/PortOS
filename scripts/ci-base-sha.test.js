import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { CI_WORKFLOW_FILE, pickGatedBaseSha, resolveBaseSha, resolveGatedBaseSha, resolvePredecessorGreenSha } from './ci-base-sha.js';
import { readCiJobs } from './lib/ciWorkflowJobs.js';
import { workflowJobs } from './lib/workflowJobs.js';

const WORKFLOW = readFileSync(
  join(import.meta.dirname, '..', '.github', 'workflows', 'ci.yml'),
  'utf8',
);

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

/** A merge-ref checkout: both parents resolve. */
const mergeRefRevParse = (rev) => ({ 'HEAD^1': BASE, 'HEAD^2': HEAD }[rev] ?? null);

describe('resolveBaseSha', () => {
  it('reads the base branch off the pull-request merge ref', () => {
    expect(resolveBaseSha({ eventName: 'pull_request', revParse: mergeRefRevParse })).toBe(BASE);
  });

  it('emits no base for a run that is not a pull request', () => {
    // Nightly, dispatch, and the release workflow_call all force the complete
    // suite, so there is nothing to diff against.
    expect(resolveBaseSha({ eventName: 'schedule', revParse: mergeRefRevParse })).toBeNull();
    expect(resolveBaseSha({ eventName: 'workflow_dispatch', revParse: mergeRefRevParse })).toBeNull();
    expect(resolveBaseSha({ eventName: undefined, revParse: mergeRefRevParse })).toBeNull();
  });

  it('refuses to treat a plain head-commit checkout as a merge ref', () => {
    // Without a second parent, HEAD^1 is the PR's own previous commit — using
    // it as the diff base would scope CI to the last commit of the branch.
    const headOnly = (rev) => (rev === 'HEAD^1' ? BASE : null);

    expect(resolveBaseSha({ eventName: 'pull_request', revParse: headOnly })).toBeNull();
  });

  it('emits nothing when git cannot resolve the parent at all', () => {
    expect(resolveBaseSha({ eventName: 'pull_request', revParse: () => null })).toBeNull();
  });
});

describe('resolveGatedBaseSha', () => {
  const GREEN = 'c'.repeat(40);
  const OLDER = 'd'.repeat(40);
  const run = (fields) => ({ event: 'push', conclusion: 'success', head_branch: 'main', head_sha: GREEN, ...fields });
  const ENV = { CI_GATED_BASE_LOOKUP: 'true', GITHUB_TOKEN: 'test-token', GITHUB_REPOSITORY: 'example/repo', GITHUB_API_URL: 'https://api.example.com' };
  const quiet = () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    return () => { warn.mockRestore(); log.mockRestore(); };
  };
  const respond = (body, { ok = true, status = 200 } = {}) => vi.fn(async () => ({ ok, status, json: async () => body }));

  it('takes the newest successful push or schedule run on main', () => {
    expect(pickGatedBaseSha({ workflow_runs: [run({}), run({ head_sha: OLDER })] })).toBe(GREEN);
    expect(pickGatedBaseSha({ workflow_runs: [run({ event: 'schedule' })] })).toBe(GREEN);
    // A pull request from a fork's `main`, a dispatch of any tree, a red run
    // and a malformed entry are never a green main tree.
    expect(pickGatedBaseSha({ workflow_runs: [
      run({ event: 'pull_request' }), run({ event: 'workflow_dispatch' }), run({ conclusion: 'failure' }),
      run({ head_branch: 'release' }), run({ head_sha: 'not-a-sha' }), null, run({ head_sha: OLDER }),
    ] })).toBe(OLDER);
    for (const listing of [{ workflow_runs: [] }, {}, null, { workflow_runs: 'x' }]) expect(pickGatedBaseSha(listing)).toBeNull();
  });

  it('lists green ci.yml runs on main, fetches the head at depth 1 and returns it', async () => {
    const restore = quiet();
    try {
      const fetchImpl = respond({ workflow_runs: [run({})] });
      const git = vi.fn(() => true);
      expect(await resolveGatedBaseSha({ env: ENV, fetchImpl, git })).toBe(GREEN);
      const [url, init] = fetchImpl.mock.calls[0];
      expect(url).toBe(`https://api.example.com/repos/example/repo/actions/workflows/${CI_WORKFLOW_FILE}/runs?branch=main&status=success&per_page=20`);
      expect(init.headers.Authorization).toBe('Bearer test-token');
      expect(git.mock.calls).toEqual([[['fetch', '--no-tags', '--depth=1', 'origin', GREEN]], [['cat-file', '-e', `${GREEN}^{commit}`]]]);
    } finally {
      restore();
    }
  });

  it('fails open to every native job on any lookup or fetch failure', async () => {
    const restore = quiet();
    try {
      const git = vi.fn(() => true);
      const failures = [
        { fetchImpl: vi.fn(async () => { throw new Error('network down'); }), git },
        { fetchImpl: respond({}, { ok: false, status: 403 }), git },
        { fetchImpl: vi.fn(async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } })), git },
        { fetchImpl: respond({ workflow_runs: [] }), git },
        { fetchImpl: respond({ workflow_runs: [run({})] }), git: vi.fn(() => false) },
        { fetchImpl: respond({ workflow_runs: [run({})] }), git: vi.fn((args) => args[0] === 'fetch') },
      ];
      for (const [index, deps] of failures.entries()) {
        expect(await resolveGatedBaseSha({ env: ENV, ...deps }), `failure ${index}`).toBeNull();
      }
      const fetchImpl = respond({ workflow_runs: [run({})] });
      expect(await resolveGatedBaseSha({ env: { ...ENV, GITHUB_TOKEN: '' }, fetchImpl, git })).toBeNull();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('never calls the API unless the run opted in', async () => {
    const fetchImpl = respond({ workflow_runs: [run({})] });
    const git = vi.fn(() => true);
    for (const flag of [undefined, '', 'false']) {
      expect(await resolveGatedBaseSha({ env: { ...ENV, CI_GATED_BASE_LOOKUP: flag }, fetchImpl, git })).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(git).not.toHaveBeenCalled();
  });

  it('opts in only the impact job of a push to main, never a schedule, dispatch, pull request or release call', () => {
    const jobs = readCiJobs();
    const lookup = '${{ github.event_name == \'push\' && github.ref == \'refs/heads/main\' && inputs.full != true }}';
    expect(jobs.impact).toContain(`CI_GATED_BASE_LOOKUP: ${lookup}`);
    expect(jobs.impact).toMatch(/permissions:\n {6}contents: read\n {6}actions: read\n/);
    for (const [id, body] of Object.entries(jobs)) {
      if (id !== 'impact') expect(body, id).not.toContain('CI_GATED_BASE_LOOKUP');
    }
    // The planner reads the exported sha, and a forced-full run stays forced.
    expect(jobs.impact).toContain("CI_FORCE_FULL: ${{ github.event_name != 'pull_request' || inputs.full == true }}");
    expect(WORKFLOW).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]\n/m);
  });
});

describe('ci.yml checkout depth', () => {
  // The diff-base step lives in a composite action; read the expanded jobs.
  const jobs = readCiJobs();

  it('keeps every CI job on a shallow checkout', () => {
    expect(Object.keys(jobs).length).toBeGreaterThan(0);
    for (const [id, body] of Object.entries(jobs)) {
      expect(body, id).not.toMatch(/fetch-depth:\s*0\b/);
    }
  });

  it('resolves the diff base in every job that consumes it', () => {
    // The `database` and `browser` jobs run CI_TEST_MODE=files with the
    // planner's explicit suite list (#10312): neither diffs anything, so
    // neither needs the base nor a depth-2 clone.
    const consumers = Object.entries(jobs)
      .filter(([id, body]) => id !== 'database' && id !== 'browser' && /(?:run|watch)-ci-tests\.js|ci-test-plan\.js/.test(body));

    expect(consumers.map(([id]) => id).sort())
      .toEqual(['client', 'impact', 'server', 'windows-server']);

    for (const [id, body] of consumers) {
      expect(body, id).toMatch(/node scripts\/ci-base-sha\.js/);
      // Depth 2 is the merge commit plus both parents — the minimum that keeps
      // `<base>...HEAD` resolvable.
      expect(body, id).toMatch(/fetch-depth:\s*2\b/);
      // The event payload's base.sha can disagree with the merge ref's parent,
      // and needs history the shallow clone no longer has.
      expect(body, id).not.toMatch(/CI_BASE_SHA:\s*\$\{\{/);
    }
  });

  it('keeps the impact job at the depth-2 merge-ref checkout the planner diffs against', () => {
    expect(jobs.impact).toMatch(/fetch-depth:\s*2\b/);
    expect(jobs.impact).not.toMatch(/fetch-depth:\s*0\b/);
  });
});

describe('ci.yml required checks', () => {
  const jobs = workflowJobs(WORKFLOW);

  it('publishes the gate the branch ruleset actually requires', () => {
    expect(jobs.gate).toMatch(/name: CI Gate/);
    expect(jobs['full-gate']).toMatch(/name: Full CI Gate/);
  });

  it('lets a cancelled run release its concurrency group without waiting for a gate runner (#25502)', () => {
    // An `always()` job survives cancellation and holds the group until a
    // runner picks it up, so the superseding push queues twice. A status
    // function is still needed: the default `success()` would skip the gate
    // after a failed job, and a skipped required check passes.
    expect(jobs.gate).toMatch(/^ {4}if: \$\{\{ !cancelled\(\) \}\}$/m);
    expect(jobs['full-gate']).toMatch(/^ {4}if: \$\{\{ !cancelled\(\) && /m);
    for (const id of ['gate', 'full-gate']) {
      expect(jobs[id]).not.toMatch(/^ {4}if:.*always\(\)/m);
    }
  });

  it('requires full primary coverage and the supported Windows native contract set for the full gate', () => {
    // Release reuse needs both full primary suites and the native Windows
    // job; primary-only full plans skip the Windows job.
    // The impact result comes first: fromJSON of a failed or skipped impact
    // job's empty output is an expression error, not a skip.
    expect(jobs['full-gate']).toMatch(/if: \$\{\{ !cancelled\(\) && needs\.impact\.result == 'success' && /);
    expect(jobs['full-gate']).toMatch(/fromJSON\(needs\.impact\.outputs\.plan\)\.full && /);
    expect(jobs['full-gate']).toMatch(/fromJSON\(needs\.impact\.outputs\.plan\)\.windows && /);
    // A push whose native jobs were gated on its diff ran a partial native set,
    // and verify-ci-status.js would reuse its marker for an identical tree.
    expect(jobs['full-gate']).toMatch(/!fromJSON\(needs\.impact\.outputs\.plan\)\.native_gated && /);
  });

});

describe('ci.yml server node_modules cache', () => {
  const jobs = readCiJobs();

  /** Every job that installs the server workspace — each one this cache serves. */
  const installers = Object.entries(jobs)
    .filter(([, body]) => body.includes('npm ci --prefix server'));

  /** The `Restore server node_modules` step of one job, up to the next step. */
  function cacheEntry(body) {
    const rest = body.slice(body.indexOf('- name: Restore server node_modules'));
    const end = rest.indexOf('      - name:', 1);
    return end > 0 ? rest.slice(0, end) : rest;
  }

  it('caches the installed tree on every job that installs it', () => {
    expect(installers.map(([id]) => id).sort()).toEqual([
      'browser', 'database', 'docker-containment-live', 'linux-containment', 'macos-native',
      'server', 'supercollider-live', 'windows-server',
    ]);
    // One definition: each job installs through the setup-server action.
    for (const [id, body] of installers) expect(body, id).toContain('uses: ./.github/actions/setup-server');

    for (const [, body] of installers) expect(cacheEntry(body)).toMatch(/id: server-modules\b/);
  });

  it('installs and rebuilds together, on any tree this job will cache', () => {
    // server/.npmrc pins ignore-scripts=true, so a tree saved before the
    // trusted rebuild is un-built — and the job that saved it still reports
    // success. Whenever a job builds the tree it will cache, it must build a
    // rebuilt one, so a condition on the rebuild NARROWER than the one on the
    // install (the `server` job used to gate on the planner's server_native
    // flag) reintroduces the hole.
    for (const [id, body] of installers) {
      const install = body.match(
        /- name: Install server dependencies\n {8}if: (?<cond>.*)\n {8}shell: bash\n {8}run: npm ci --prefix server/,
      );
      const rebuild = body.match(
        /- name: Rebuild trusted native dependencies\n {8}if: (?<cond>.*)\n/,
      );
      expect(install, id).not.toBeNull();
      expect(rebuild, id).not.toBeNull();
      expect(rebuild.groups.cond, id).toBe(install.groups.cond);
      expect(install.groups.cond, id).toBe("steps.server-modules-usable.outcome != 'success'");
    }
  });

  it('marks the tree in the same step that rebuilds it, under a fail-fast shell', () => {
    // Two steps could drift, and a failed rebuild in step one would still let
    // step two mark the tree as good. One `run:` block cannot — but only if
    // the shell stops on the first non-zero exit, and windows-server defaults
    // to pwsh, where a native command's failure neither throws nor stops the
    // block and only the LAST command's code becomes the step result. Without
    // the pin, a failed Windows rebuild would mark the tree anyway, exit 0, and
    // publish a green, marked, un-rebuilt cache entry.
    for (const [id, body] of installers) {
      const rebuild = body.slice(body.indexOf('- name: Rebuild trusted native dependencies'));
      expect(rebuild, id).toMatch(
        /run: \|\n {10}node scripts\/trusted-rebuilds\.js server\n {10}node scripts\/trusted-rebuild-stamp\.js write server/,
      );
      expect(rebuild.slice(0, rebuild.indexOf('run: |')), id).toMatch(/\n {8}shell: bash\n/);
    }
  });

  it('checks a restored tree without letting a bad entry wedge the repo', () => {
    for (const [id, body] of installers) {
      const check = body.match(
        /- name: Check the restored node_modules was rebuilt\n {8}id: server-modules-usable\n {8}if: (?<cond>.*)\n {8}continue-on-error: true\n {8}shell: bash\n {8}run: node scripts\/trusted-rebuild-stamp\.js check server/,
      );
      // Without continue-on-error the same broken entry fails every run
      // forever: nothing a pull request touches feeds the key, so the next run
      // restores it and dies identically until a human clears the cache.
      expect(check, id).not.toBeNull();
      expect(check.groups.cond, id).toBe("steps.server-modules.outputs.cache-hit == 'true'");
      // And it must come before the steps whose condition reads its outcome.
      expect(body.indexOf('id: server-modules-usable'), id)
        .toBeLessThan(body.indexOf('run: npm ci --prefix server'));
    }
  });

  it('never restores a near-miss dependency tree', () => {
    // `npm ci` is skipped on a hit, so a restore-keys fallback would hand the
    // job a node_modules built from a DIFFERENT lockfile and run the suite
    // against it. Exact key or nothing — unlike the transform cache below,
    // where a near miss is revalidated rather than trusted.
    for (const [id, body] of installers) {
      expect(cacheEntry(body), id).not.toMatch(/restore-keys/);
      // Containment jobs run a handful of suites and cache no transforms.
      if (body.includes('Cache Vitest transform artifacts')) {
        expect(body, id).toMatch(/key: vitest-server-[^\n]*\n {10}restore-keys:/);
      }
    }
  });

  it('keys on everything that changes what a correct tree contains', () => {
    const inputs = [
      // Dependency identity. package.json rides along so that skipping `npm ci`
      // does not also skip its manifest-vs-lockfile agreement check.
      'server/package-lock.json', 'server/package.json',
      // Whether install scripts ran at all, and which packages get rebuilt.
      'server/.npmrc', 'scripts/trusted-rebuilds.js',
    ];
    for (const [id, body] of installers) {
      const entry = cacheEntry(body);
      for (const input of inputs) expect(entry, `${id}: ${input}`).toContain(`'${input}'`);
      // Compiled addons do not load across a different OS, arch, or ABI.
      expect(entry, id).toMatch(/runner\.os \}\}-\$\{\{ runner\.arch \}\}-node/);
    }
  });

  it('pins the key to the Node major the jobs actually install', () => {
    // The major, not the resolved patch: NODE_MODULE_VERSION is stable across
    // patch releases, so keying on the patch would discard a ~570 MB entry on
    // every Node 26.x release for no ABI benefit. The tradeoff is that the
    // literal has to be kept honest, which is what this asserts.
    for (const [id, body] of installers) {
      const pinned = body.match(/node-version: (?<major>\d+)\.x/);
      expect(pinned, id).not.toBeNull();
      expect(cacheEntry(body), id).toContain(`-node${pinned.groups.major}-`);
    }
  });
});

describe('ci.yml node_modules restore/save separation', () => {
  const expanded = readCiJobs();
  const raw = workflowJobs(WORKFLOW);

  it.each([
    ['server', 'Rebuild trusted native dependencies'],
    ['client', 'Install client dependencies'],
  ])('separates restore and save for %s node_modules and never uploads on pull requests', (workspace, lastBuildStep) => {
    const installers = Object.entries(expanded).filter(([, body]) => body.includes(`npm ci --prefix ${workspace}`));
    expect(installers.length).toBeGreaterThan(0);

    for (const [id, body] of installers) {
      const steps = body.split(/^ {6}- /m);
      const restoreIndex = steps.findIndex((step) => step.startsWith(`name: Restore ${workspace} node_modules\n`));
      const buildIndex = steps.findIndex((step) => step.startsWith(`name: ${lastBuildStep}\n`));
      const saveIndex = steps.findIndex((step) => step.startsWith(`name: Save ${workspace} node_modules\n`));

      expect(restoreIndex, id).toBeGreaterThanOrEqual(0);
      expect(buildIndex, id).toBeGreaterThan(restoreIndex);
      expect(saveIndex, id).toBeGreaterThan(buildIndex);

      const restoreStep = steps[restoreIndex];
      expect(restoreStep, id).toContain('\n        uses: actions/cache/restore@');
      expect(restoreStep, id).not.toContain('\n        uses: actions/cache@');
      expect(restoreStep, id).toContain(`\n          path: ${workspace}/node_modules\n`);

      const saveStep = steps[saveIndex];
      expect(saveStep, id).toContain(
        `\n        if: inputs.save-cache == 'true' && github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && steps.${workspace}-modules.outputs.cache-hit != 'true'\n`,
      );
      expect(saveStep, id).toContain('\n        uses: actions/cache/save@');
      expect(saveStep, id).toContain(`\n          path: ${workspace}/node_modules\n`);
      expect(saveStep, id).toContain(`\n          key: \${{ steps.${workspace}-modules.outputs.cache-primary-key }}\n`);
    }
  });

  it('designates exactly one writer per (workspace, OS, arch) cache key', () => {
    const saveCacheSetting = (jobBody, action) => {
      const step = jobBody
        .split(/(?=^ {6}- )/m)
        .find((s) => s.includes(`uses: ./.github/actions/${action}`));
      expect(step, action).toBeDefined();
      return step.match(/^ {10}save-cache:\s*(.+)$/m)?.[1] ?? null;
    };

    // Linux x64 server: only server shard 1 writes; every other x64 job restores.
    expect(saveCacheSetting(raw.server, 'setup-server')).toBe('${{ matrix.shard == 1 }}');
    expect(saveCacheSetting(raw.database, 'setup-server')).toBeNull();
    expect(saveCacheSetting(raw.browser, 'setup-server')).toBeNull();
    expect(saveCacheSetting(raw['linux-containment'], 'setup-server')).toBeNull();
    expect(saveCacheSetting(raw['docker-containment-live'], 'setup-server')).toBeNull();
    // Linux arm64 has one installer, the SuperCollider arm64 leg.
    expect(saveCacheSetting(raw['supercollider-live'], 'setup-server')).toBe("${{ matrix.arch == 'arm64' }}");

    // Linux client: only client shard 1 writes; lint (combined Lint & build) and browser only restore.
    expect(saveCacheSetting(raw.client, 'setup-client')).toBe('${{ matrix.shard == 1 }}');
    expect(raw['client-build']).toBeUndefined();
    expect(saveCacheSetting(raw.lint, 'setup-client')).toBeNull();
    expect(saveCacheSetting(raw.browser, 'setup-client')).toBeNull();

    // Windows and macOS each have a single job per workspace.
    expect(saveCacheSetting(raw['windows-server'], 'setup-server')).toBe("'true'");
    expect(saveCacheSetting(raw['windows-server'], 'setup-client')).toBe("'true'");
    expect(saveCacheSetting(raw['macos-native'], 'setup-server')).toBe("'true'");
  });
});

describe('setup-node cache discipline', () => {
  const github = join(import.meta.dirname, '..', '.github');
  const files = [
    ...readdirSync(join(github, 'workflows')).filter(name => /\.ya?ml$/.test(name)).map(name => join('workflows', name)),
    ...readdirSync(join(github, 'actions')).map(name => join('actions', name, 'action.yml'))
      .filter(file => existsSync(join(github, file))),
  ];

  // setup-node v7 defaults package-manager-cache to true, so silence means an
  // implicit npm cache restore and post-job save.
  it('makes every setup-node step choose its npm caching explicitly', () => {
    const steps = files.flatMap(file => readFileSync(join(github, file), 'utf8')
      .split(/^(?= *- )/m)
      .filter(step => /^ *(?:- )?uses: actions\/setup-node@/m.test(step))
      .map(step => ({ file, step })));
    expect(steps.length).toBeGreaterThan(0);
    const implicit = steps.filter(({ step }) => !/^ +(?:cache: *\S|package-manager-cache: false\s*$)/m.test(step));
    expect(implicit.map(({ file }) => file)).toEqual([]);
  });
});

describe('ci.yml npm download caches', () => {
  const jobs = readCiJobs();

  it.each([
    ['server', 'Check the restored node_modules was rebuilt', "steps.server-modules-usable.outcome != 'success'"],
    ['client', 'Restore client node_modules', "steps.client-modules.outputs.cache-hit != 'true'"],
  ])('caches %s downloads only when the job installs dependencies', (workspace, treeCheck, installCondition) => {
    const installers = Object.entries(jobs).filter(([, body]) => body.includes(`npm ci --prefix ${workspace}`));
    expect(installers.length).toBeGreaterThan(0);
    const prefix = `npm-cache-${workspace}-\${{ runner.os }}-\${{ runner.arch }}-`;
    const key = prefix + `\${{ hashFiles('${workspace}/package-lock.json') }}`;

    for (const [id, body] of installers) {
      const steps = body.split(/^ {6}- /m);
      const installIndex = steps.findIndex(step => step.startsWith(`name: Install ${workspace} dependencies\n`));
      const treeCheckIndex = steps.findIndex(step => step.startsWith(`name: ${treeCheck}\n`));
      expect(treeCheckIndex, id).toBeGreaterThanOrEqual(0);
      expect(steps[installIndex], id).toContain(`\n        if: ${installCondition}\n`);

      const setupNodeSteps = steps.filter(step => step.startsWith('name: Use Node.js 26.x\n'));
      expect(setupNodeSteps.length, id).toBeGreaterThan(0);
      for (const step of setupNodeSteps) {
        expect(step, id).toContain('\n          package-manager-cache: false\n');
        expect(step, id).not.toMatch(/\n {10}(?:cache|cache-dependency-path):/);
      }

      const lookupIndex = steps.findIndex(step => step.startsWith(`name: Locate the ${workspace} npm cache\n`));
      expect(lookupIndex, id).toBeGreaterThan(treeCheckIndex);
      expect(steps[lookupIndex], id).toContain(`\n        if: ${installCondition}\n`);
      expect(steps[lookupIndex], id).toContain(`\n        working-directory: ${workspace}\n`);
      expect(steps[lookupIndex], id).toContain('npm config get cache');

      // Every event restores the downloads before install; only save-cache jobs
      // save them after a successful install, and only when the restore missed.
      const restore = steps.find(step => step.includes(`\n          key: npm-cache-${workspace}-`));
      const save = steps.find(step => step.includes(`\n          key: \${{ steps.${workspace}-npm-downloads.outputs.cache-primary-key }}`));
      expect(restore, id).toBeDefined();
      expect(save, id).toBeDefined();
      expect(restore, id).toContain(`\n        if: ${installCondition}\n`);
      expect(restore, id).toContain('\n        uses: actions/cache/restore@');
      expect(restore, id).toContain(`\n          key: ${key}\n`);
      expect(restore, id).toContain(`\n          restore-keys: ${prefix}\n`);
      expect(steps.indexOf(restore), id).toBeGreaterThan(lookupIndex);
      expect(steps.indexOf(restore), id).toBeLessThan(installIndex);
      expect(save, id).toContain(`if: ${installCondition} && inputs.save-cache == 'true' && github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)`);
      expect(save, id).toContain('\n        uses: actions/cache/save@');
      expect(steps.indexOf(save), id).toBeGreaterThan(installIndex);
      for (const step of [restore, save]) {
        expect(step, id).toContain(`\n          path: \${{ steps.${workspace}-npm-cache.outputs.path }}\n`);
      }
    }
  });
});

describe('ci.yml seeded checkout (#25504)', () => {
  const stepsOf = (body) => body.split(/^ {6}- /m).slice(1);
  const jobs = Object.entries(readCiJobs()).map(([id, body]) => [id, stepsOf(body)]);
  const isRepositoryCache = (step) => /uses: actions\/cache(\/\w+)?@/.test(step) && /^ {10}path: \.git$/m.test(step);
  const writes = (step) => /uses: actions\/cache(\/save)?@/.test(step) && !step.includes('lookup-only: true');
  const writers = jobs.filter(([, steps]) => steps.some((step) => isRepositoryCache(step) && writes(step)));

  it('has exactly one writer, gated to default-branch non-PR runs', () => {
    expect(writers.map(([id]) => id)).toEqual(['lint']);
    const [, steps] = writers[0];
    const day = steps.find((step) => step.includes('id: git-seed-day'));
    expect(day).toContain("if: github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)\n");
    // The other two steps inherit the gate through the day output; the guard
    // suite requires a save step to spell it out.
    for (const step of steps.filter(isRepositoryCache)) expect(step).toContain("steps.git-seed-day.outputs.day != ''");
  });

  it('saves a checkout that holds no credential, before anything else can change .git', () => {
    const [, steps] = writers[0];
    expect(steps[0]).toContain('uses: actions/checkout@');
    expect(steps[0]).toContain('persist-credentials: false');
    const save = steps.findIndex((step) => isRepositoryCache(step) && writes(step));
    expect(steps.slice(1, save + 1).map((step) => step.split('\n')[0])).toEqual([
      "name: Name today's cached repository",
      "name: Look for today's cached repository",
      "name: Save today's cached repository",
    ]);
  });

  it('only restores directly before the checkout of the planning and Linux test jobs, and never fails them', () => {
    const readers = jobs.filter(([, steps]) => steps.some((step) => isRepositoryCache(step) && step.includes('restore-keys:')));
    expect(readers.map(([id]) => id)).toEqual(['impact', 'server', 'client', 'database']);
    const [restore] = readers[0][1];
    expect(isRepositoryCache(restore)).toBe(true);
    expect(restore).toContain('uses: actions/cache/restore@');
    expect(restore).toContain('continue-on-error: true');
    expect(restore).toContain('timeout-minutes: 2\n');
    // A dispatched branch would keep the entry's stale origin/main, which the
    // hidden-content scan takes as its base and cannot diff against.
    expect(restore).toContain("if: github.event_name == 'pull_request' || github.ref == format('refs/heads/{0}', github.event.repository.default_branch)\n");
    expect(restore).toContain('restore-keys: git-seed-v1-${{ runner.os }}-\n');
    for (const [id, [first, checkout]] of readers) {
      expect(first.trimEnd(), id).toBe(restore.trimEnd());
      expect(checkout, id).toContain('uses: actions/checkout@');
    }
  });
});

describe('ci.yml sidecar dependencies', () => {
  it('uses server dependencies for Autofixer tests and checks server syntax in the impact job', () => {
    const jobs = workflowJobs(WORKFLOW);
    expect(jobs.impact).toContain('run: node --check server/index.js');
    expect(jobs.server).toContain('uses: ./.github/actions/setup-server');
    expect(WORKFLOW).not.toMatch(/npm ci[^\n]*--prefix autofixer/);
  });
});

describe('resolvePredecessorGreenSha', () => {
  const GREEN_SHA = 'c'.repeat(40);
  it('names the gated base only when it is exactly the first parent', () => {
    expect(resolvePredecessorGreenSha({ gatedBaseSha: GREEN_SHA, revParse: (rev) => (rev === 'HEAD^1' ? GREEN_SHA : null) })).toBe(GREEN_SHA);
    expect(resolvePredecessorGreenSha({ gatedBaseSha: GREEN_SHA, revParse: () => 'd'.repeat(40) })).toBeNull();
    expect(resolvePredecessorGreenSha({ gatedBaseSha: GREEN_SHA, revParse: () => null })).toBeNull();
    expect(resolvePredecessorGreenSha({ gatedBaseSha: null, revParse: () => GREEN_SHA })).toBeNull();
  });
});
