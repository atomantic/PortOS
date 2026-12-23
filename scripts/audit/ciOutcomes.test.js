import { describe, expect, it } from 'vitest';
import { collectCiOutcomes } from './ciOutcomes.js';
import { buildCiOutcomesReport, findFailures, labelFailure, parseCiFailureTrailers, renderCiOutcomes } from './ciOutcomesCore.js';

const DAY_MS = 86_400_000;
const NOW = Date.parse('2030-01-08T00:00:00Z');
// Runs start 10 minutes apart and take 5.
const at = (number, minutes = 0) => new Date(NOW - DAY_MS + (number * 10 + minutes) * 60_000).toISOString();

const run = (number, sha, conclusion, { branch = 'main', event = branch === 'main' ? 'push' : 'pull_request', owner = 'acme', attempt = 1 } = {}) => ({
  id: number, run_number: number, run_attempt: attempt, head_sha: sha, conclusion, head_branch: branch, event,
  head_repository: { full_name: `${owner}/widgets`, owner: { login: owner } },
  created_at: at(number), updated_at: at(number, 5),
});
const commit = (sha, message, parents = 1) => ({ sha, commit: { message }, parents: Array.from({ length: parents }, () => ({})) });
/** A squash merge, which GitHub commits itself with only the pull request's text. */
const squash = (sha, message) => ({ sha, commit: { message, committer: { name: 'GitHub' } }, parents: [{}] });
const failedJob = (id, name, step = 'Run tests') => ({ id, name, conclusion: 'failure', steps: [{ name: step, conclusion: 'failure' }] });
const logOf = (...files) => files.map((file) => `2030-01-07T00:00:00.0000000Z \u001b[41m FAIL \u001b[49m parallel  ${file} > widget > adds`).join('\n');

/** A `gh api` stand-in over recorded shapes; a path nobody recorded rejects, like an expired log. */
function fakeGh({ runs, firstAttempts = {}, jobs, logs = {}, pulls = {}, changed = {}, merged = {} }) {
  return async ([command, path, ...flags]) => {
    expect(command).toBe('api');
    const route = path.replace('repos/{owner}/{repo}/', '');
    let match;
    let answer;
    if (route.startsWith('actions/workflows/ci.yml/runs?')) {
      const [from, to] = /created=([^&]+)/.exec(route)[1].split('..');
      answer = { workflow_runs: runs.filter((entry) => entry.created_at >= from && entry.created_at.slice(0, 19) <= to) };
    } else if ((match = /^actions\/runs\/(\d+)\/attempts\/1$/.exec(route))) answer = firstAttempts[match[1]];
    else if ((match = /^actions\/runs\/(\d+(?:\/attempts\/1)?)\/jobs/.exec(route))) answer = jobs[match[1]] && { jobs: jobs[match[1]] };
    else if ((match = /^actions\/jobs\/(\d+)\/logs$/.exec(route))) {
      const log = logs[match[1]] ?? Promise.reject(new Error('gone'));
      // Since 2.97.0 gh prints a coloured log only when told to.
      if (String(log).includes('\u001b') && !flags.includes('--allow-escape-sequences')) {
        throw new Error('the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway');
      }
      return log;
    }
    else if ((match = /^pulls\?state=all&head=([^&]+)/.exec(route))) {
      const branch = decodeURIComponent(match[1]).split(':')[1];
      answer = Object.entries(pulls).filter(([, pull]) => pull.branch === branch)
        .map(([number, { created_at = at(0), closed_at = null }]) => ({ number: Number(number), created_at, closed_at }));
    } else if ((match = /^pulls\/(\d+)\/commits/.exec(route))) answer = pulls[match[1]].commits;
    else if ((match = /^commits\/(\w+)\/pulls$/.exec(route))) {
      answer = Object.entries(pulls).filter(([, pull]) => pull.squash === match[1]).map(([number]) => ({ number: Number(number) }));
    } else if ((match = /^commits\/(\w+)$/.exec(route))) answer = { files: changed[match[1]].map((filename) => ({ filename })) };
    else if ((match = /^compare\/(\w+)\.\.\.(\w+)/.exec(route))) answer = { commits: merged[`${match[1]}...${match[2]}`] };
    return answer ? JSON.stringify(answer) : Promise.reject(new Error(`unrecorded ${route}`));
  };
}

const collect = (world) => collectCiOutcomes({ days: 1, since: NOW - DAY_MS, now: NOW, gh: fakeGh(world) });

describe('audit:ci-outcomes', () => {
  it('reads what each failure was from the commits that fixed it', async () => {
    const report = await collect({
      runs: [
        run(1, 'a1', 'failure', { branch: 'feat/a' }), run(2, 'a2', 'success', { branch: 'feat/a' }),
        run(3, 'b1', 'failure', { branch: 'feat/b' }), run(4, 'b2', 'success', { branch: 'feat/b' }),
        run(5, 'c1', 'failure', { branch: 'feat/c' }), run(6, 'c2', 'success', { branch: 'feat/c' }),
        run(7, 'd1', 'failure', { branch: 'feat/d' }), run(8, 'd2', 'success', { branch: 'feat/d' }),
        run(9, 'm1', 'failure'), run(10, 'm2', 'success'),
      ],
      jobs: {
        1: [failedJob(11, 'Server tests (2/4)'), failedJob(12, 'CI Gate')],
        3: [failedJob(13, 'Client tests (1/2)')],
        5: [failedJob(15, 'Client tests (1/2)')],
        7: [failedJob(17, 'Server tests (1/4)')],
        9: [failedJob(19, 'Lint client', 'Lint client')],
      },
      logs: {
        11: logOf('services/widget.test.js'), 13: logOf('src/Page.test.jsx'), 15: logOf('src/Page.test.jsx'),
        17: logOf('services/other.test.js'), 19: 'Found 1 error.',
      },
      pulls: {
        21: { branch: 'feat/a', commits: [commit('a1', 'feat: add'), commit('a2', 'fix: count\n\nCI-Failure: bug-review server/services/widget.test.js')] },
        // The same branch name carried an earlier pull request that was closed before this run.
        20: { branch: 'feat/a', closed_at: at(0), commits: [] },
        22: { branch: 'feat/b', commits: [commit('b1', 'feat: rename'), commit('b2', 'test: follow the new label')] },
        23: { branch: 'feat/c', commits: [commit('c1', 'feat: move'), commit('c2', 'test: follow\n\nCI-Failure: stale-test client/src/Page.test.jsx')] },
        24: { branch: 'feat/d', commits: [commit('d1', 'feat: other'), commit('d2', 'fix: both sides')] },
        25: { branch: 'fix/main', squash: 'm2', commits: [commit('f1', 'fix: import\n\nCI-Failure: bug-code Lint client')] },
      },
      changed: {
        a2: ['server/services/widget.js'], b2: ['client/src/Page.test.jsx'], c2: ['client/src/Page.test.jsx'],
        d2: ['server/services/other.js', 'server/services/other.test.js'],
      },
      merged: {
        'm1...m2': [
          // Another pull request's own failure, merged in the same range.
          commit('x1', 'fix: x\n\nCI-Failure: bug-run client/src/Elsewhere.test.jsx'),
          squash('m2', 'fix: import (#25)'),
        ],
      },
    });

    expect(report).toMatchObject({ runs: 10, failures: 5, unreadable: 0, labelledByFixer: 3, pullRequestsStoppedPerDay: 4, lateBugsPerDay: 1 });
    expect(report.outcomes).toEqual({
      'bug-review': { pr: 1, main: 0, full: 0 },
      upkeep: { pr: 1, main: 0, full: 0 },
      'stale-test': { pr: 1, main: 0, full: 0 },
      unlabelled: { pr: 1, main: 0, full: 0 },
      'bug-code': { pr: 0, main: 1, full: 0 },
    });
    expect(report.unlabelled).toEqual([{ run: 7, pr: 24, stage: 'pr', targets: ['server/services/other.test.js'] }]);

    const text = renderCiOutcomes(report);
    expect(text).toContain('| #21 | Pull requests | bug-review | server/services/widget.test.js | Add the step to the review instructions |');
    expect(text).toContain('| - | Main | bug-code | Lint client | Add the coding rule or lint check |');
    expect(text).toContain('| client/src/Page.test.jsx | 2 | 0 |');
    expect(text).not.toContain('Over the limit');
  });

  it('finds the label on a rewritten branch by the file it names', async () => {
    const report = await collect({
      runs: [run(1, 'gone', 'failure', { branch: 'feat/a' }), run(2, 'a2', 'success', { branch: 'feat/a' })],
      jobs: { 1: [failedJob(11, 'Server tests (1/4)')] },
      logs: { 11: logOf('services/widget.test.js') },
      pulls: {
        21: { branch: 'feat/a', commits: [
          commit('a1', 'fix: another\n\nCI-Failure: rule server/services/other.test.js'),
          commit('a2', 'fix: count\n\nCI-Failure: bug-run server/services/widget.test.js'),
        ] },
      },
    });
    expect(report.outcomes).toEqual({ 'bug-run': { pr: 1, main: 0, full: 0 } });
  });

  it('takes only a named label from commits that may hold more than the fix', async () => {
    const report = await collect({
      runs: [
        run(1, 'm1', 'failure'), run(2, 'm2', 'success'),
        run(3, 'b1', 'failure', { branch: 'feat/b' }),
        run(4, 'c1', 'failure', { branch: 'feat/c' }), run(6, 'e1', 'success', { branch: 'feat/c' }),
      ],
      jobs: { 1: [failedJob(11, 'Server tests (1/4)')], 3: [failedJob(13, 'Client tests (1/2)')], 4: [failedJob(14, 'Client tests (1/2)')] },
      logs: { 11: logOf('services/widget.test.js', 'services/other.test.js'), 13: logOf('src/Page.test.jsx'), 14: logOf('src/Page.test.jsx') },
      pulls: {
        // Still red, with a test-only commit after the failure.
        22: { branch: 'feat/b', commits: [commit('b1', 'feat: rename'), commit('b2', 'test: follow the new label')] },
        // Closed while red. The branch passed later under another pull request.
        23: { branch: 'feat/c', closed_at: at(5), commits: [commit('c1', 'feat: move'), commit('c2', 'test: follow\n\nCI-Failure: bad-test client/src/Page.test.jsx')] },
        24: { branch: 'feat/c', created_at: at(5), commits: [commit('e1', 'feat: again')] },
      },
      changed: { b2: ['client/src/Page.test.jsx'] },
      merged: { 'm1...m2': [commit('m2', 'test: follow\n\nCI-Failure: stale-test server/services/widget.test.js')] },
    });
    expect(report.outcomes).toEqual({
      'stale-test': { pr: 0, main: 1, full: 0 }, 'bad-test': { pr: 1, main: 0, full: 0 }, unlabelled: { pr: 1, main: 1, full: 0 },
    });
    expect(report.lateUnlabelled).toBe(1);
    expect(report.unlabelled.map(({ pr }) => pr)).toEqual([null, 22]);
  });

  it('counts a first attempt that failed, whatever its re-run did', async () => {
    const report = await collect({
      runs: [
        run(1, 'a1', 'success', { branch: 'feat/a', attempt: 2 }),
        run(2, 'm1', 'success', { attempt: 2 }),
        run(3, 'm2', 'cancelled', { attempt: 2 }), run(4, 'm3', 'success'),
        run(5, 'b1', 'success', { branch: 'feat/b', attempt: 2 }),
        run(6, 'c1', 'success', { branch: 'feat/c', attempt: 2 }),
        run(7, 'd1', 'success', { branch: 'feat/d', attempt: 2 }),
        run(8, 'e1', 'success', { branch: 'feat/e', attempt: 2 }),
      ],
      firstAttempts: {
        1: { conclusion: 'failure', updated_at: at(1, 2) },
        2: { conclusion: 'failure', updated_at: at(2, 2) },
        3: { conclusion: 'failure', updated_at: at(3, 4) },
        5: { conclusion: 'action_required', updated_at: at(5, 1) },
        7: { conclusion: 'failure', updated_at: at(7, 2) },
        8: { conclusion: 'failure', updated_at: at(8, 2) },
      },
      jobs: {
        '1/attempts/1': [failedJob(11, 'Client tests (1/2)')],
        '2/attempts/1': [failedJob(12, 'Server tests (1/4)')],
        '3/attempts/1': [failedJob(13, 'Server tests (1/4)')],
        '7/attempts/1': [failedJob(17, 'Server tests (1/4)', 'Set up job')],
        '8/attempts/1': [failedJob(18, 'Server tests (1/4)')],
      },
      logs: { 11: 'EnvironmentTeardownError', 12: logOf('services/widget.test.js'), 13: logOf('services/widget.test.js'), 18: logOf('services/widget.test.js') },
      pulls: { 21: { branch: 'feat/a', commits: [] } },
      merged: { 'm2...m3': [commit('m3', 'feat: next')] },
    });
    // Run 6 could not be asked for its first attempt.
    expect(report).toMatchObject({ failures: 5, passedUnchanged: 4, unreadable: 1 });
    // Passing on a re-run does not say why it failed. Only a job that broke during setup is the runner's.
    expect(report.outcomes).toEqual({
      'rerun-passed': { pr: 2, main: 1, full: 0 }, runner: { pr: 1, main: 0, full: 0 }, unlabelled: { pr: 0, main: 1, full: 0 },
    });
    expect(report.upkeepTests).toEqual([]);
    expect(renderCiOutcomes(report)).toContain('| Test | Times |\n| --- | --- |\n| server/services/widget.test.js | 2 |');
    // Run 3 left main red for 11 minutes, from the end of its first attempt to the next green run.
    expect(report.mainRedShare * DAY_MS).toBeCloseTo(11 * 60_000);
  });

  it('counts a failure it could not read apart from one without a label', async () => {
    const report = await collect({
      runs: [run(1, 'a1', 'failure', { branch: 'feat/a' })],
      jobs: { 1: [failedJob(11, 'Server tests (1/4)')] },
      pulls: { 21: { branch: 'feat/a', commits: [commit('a1', 'feat: add')] } },
    });
    expect(report).toMatchObject({ failures: 0, unreadable: 1, outcomes: {} });
    const text = renderCiOutcomes(report);
    expect(text).toContain('Left out because GitHub could not be read: 1.');
    expect(text).toContain('Main was red at least 0.0% of the time');
  });

  it('calls a run only the runner broke a runner failure, and a release gate a full run', async () => {
    const report = await collect({
      runs: [
        run(1, 'm1', 'failure'), run(2, 'm2', 'success'),
        run(3, 'r1', 'failure', { branch: 'release/1' }), run(4, 'r2', 'success', { branch: 'release/1' }),
      ],
      jobs: {
        1: [failedJob(11, 'Server tests (1/4)', 'Set up job')],
        3: [failedJob(13, 'DB tests'), { id: 14, name: 'Full CI Gate', conclusion: 'failure', steps: [] }],
      },
      logs: { 13: logOf('lib/store.db.test.js') },
      pulls: { 21: { branch: 'release/1', commits: [commit('r1', 'build: release'), commit('r2', 'Merge main', 2)] } },
      merged: { 'm1...m2': [commit('m2', 'feat: next')] },
    });
    expect(report.outcomes).toEqual({ runner: { pr: 0, main: 1, full: 0 }, 'from-main': { pr: 0, main: 0, full: 1 } });
    expect(report.mainRedShare).toBe(0);
  });

  it('groups consecutive red runs of one branch and keeps forks with the same branch name apart', () => {
    const failures = findFailures([
      run(5, 'a4', 'failure', { branch: 'fix' }), run(4, 'a3', 'success', { branch: 'fix' }),
      run(3, 'a2', 'failure', { branch: 'fix' }), run(2, 'a1x', 'cancelled', { branch: 'fix' }),
      run(1, 'a1', 'failure', { branch: 'fix' }), run(6, 'f1', 'failure', { branch: 'fix', owner: 'fork' }),
      run(7, 'w1', 'failure', { event: 'workflow_dispatch' }),
      // Its own flaky first attempt is not part of the failure it closes.
      { ...run(8, 'f2', 'success', { branch: 'fix', owner: 'fork', attempt: 2 }), first: { conclusion: 'failure' } },
    ]);
    expect(failures.map(({ source, reds, green }) => [source, reds.map(({ id }) => id), green?.id ?? null]))
      .toEqual([['pr', [1, 3], 4], ['pr', [5], null], ['pr', [6], 8], ['pr', [8], 8]]);
  });

  it('reads only known labels, one per line', () => {
    expect(parseCiFailureTrailers([
      'fix: two causes', '',
      'CI-Failure: stale-test `client/src/A.test.jsx`',
      'ci-failure:  bad-test server/b.test.js  ',
      'CI-Failure: whatever server/c.test.js',
      'See CI-Failure: rule d',
    ].join('\r\n'))).toEqual([
      { label: 'stale-test', target: 'client/src/A.test.jsx' },
      { label: 'bad-test', target: 'server/b.test.js' },
    ]);
  });

  it('leaves an unnamed file open when a fix names two causes, and doubts a label its fix contradicts', () => {
    const labelled = (message, changed) => labelFailure({
      files: ['a.test.js', 'b.test.js', 'c.test.js'], jobs: [], commits: [{ message, merge: false }], changed, mixed: false,
    });
    const two = labelled('CI-Failure: bug-run a.test.js\nCI-Failure: rule b.test.js', ['a.js']);
    expect(two.outcomes.map(({ label }) => label)).toEqual(['bug-run', 'rule', 'unlabelled']);
    expect(two.labels).toEqual(['bug-run', 'rule', 'unlabelled']);
    expect(two.doubts).toEqual([]);
    expect(labelled('CI-Failure: bug-run a.test.js', ['a.test.js']).doubts).toEqual([{ label: 'bug-run', why: 'The fix changed only tests' }]);
    expect(labelled('CI-Failure: stale-test a.test.js', ['a.js']).doubts).toEqual([{ label: 'stale-test', why: 'The fix changed no test' }]);
  });

  it('says to move tests back when too many bugs or too much red time reach main', () => {
    const late = (id) => ({
      source: 'main', stage: 'main', pr: null, reds: [run(id, 'm', 'failure')], green: { updated_at: at(id, 125) },
      ...labelFailure({ files: ['a.test.js'], jobs: [], commits: [{ message: 'CI-Failure: bug-run a.test.js' }], changed: null, mixed: true }),
    });
    const text = renderCiOutcomes(buildCiOutcomesReport({ failures: [late(1), late(20)], runs: 2, unreadable: 0, days: 1, now: NOW }));
    expect(text).toContain('Main was red 16.7% of the time (limit 10.0%).');
    expect(text).toContain('Over the limit: real bugs past the pull request stage and the time main was red.');
  });
});
