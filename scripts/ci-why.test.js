import { describe, expect, it } from 'vitest';
import { explainRun, localCommand, main, OUTPUT_BUDGET, parseRemote, parseTarget } from './ci-why.js';

// Trimmed from the shapes of real Actions job logs; every name is made up.
const at = (line) => `2030-01-02T03:04:05.0000000Z ${line}`;
const testLog = (file, message = 'AssertionError: expected 1 to be 2') => [
  at(`\u001b[31m FAIL \u001b[39m parallel  ${file} > widget > adds`),
  at(message),
  at(''),
  at('  Test Files  1 failed (1)'),
  at('##[error]Process completed with exit code 1.'),
].join('\n');
const lintLog = [
  at('##[group]Run node scripts/run-ci-lint.js'),
  at('##[endgroup]'),
  at('client/src/Widget.jsx:3:1 lint/correctness/noUnusedVariables'),
  at('  × This variable unused is unused.'),
  at('Found 1 error.'),
  at('##[error]Process completed with exit code 1.'),
  at('Post job cleanup.'),
].join('\n');

const job = (id, name, step) => ({
  id, name, conclusion: 'failure', steps: [{ name: step, conclusion: 'failure' }],
});
const ciRun = (id, branch, event = 'pull_request') => ({
  id, run_number: id, head_branch: branch, head_sha: 'a'.repeat(40), event, conclusion: 'failure',
});

/** A recorded-fixture stand-in for the Actions REST API; `null` answers 500. */
function fakeGithub({ runs, jobs, logs, issues = [], broken = () => false }) {
  return async (url, init) => {
    expect(init.method ?? 'GET').toBe('GET');
    const path = url.replace('https://api.example/repos/acme/widgets', '');
    const answer = (() => {
      if (broken(path)) return null;
      let match;
      if ((match = /^\/actions\/jobs\/(\d+)\/logs$/.exec(path))) return logs[match[1]];
      if ((match = /^\/actions\/runs\/(\d+)\/jobs/.exec(path))) return { jobs: jobs[match[1]] };
      if ((match = /^\/actions\/runs\/(\d+)$/.exec(path))) return runs.find((run) => String(run.id) === match[1]);
      if (path.startsWith('/actions/workflows/ci.yml/runs?head_sha')) return { workflow_runs: runs };
      if (path.startsWith('/actions/workflows/ci.yml/runs?status=failure')) return { workflow_runs: runs };
      if (path.startsWith('/actions/workflows/ci.yml/runs?status=timed_out')) return { workflow_runs: [] };
      if (path.startsWith('/pulls/')) return { head: { sha: 'a'.repeat(40) } };
      if (path.startsWith('/issues?')) return issues;
      return null;
    })();
    if (answer == null) return { status: 500, ok: false };
    return { status: 200, ok: true, json: async () => answer, text: async () => answer };
  };
}

const serverJob = (id) => job(id, 'Server tests (2/4)', 'Run server tests');
const shared = () => {
  const runs = [ciRun(101, 'feat/a'), ciRun(102, 'feat/b'), ciRun(103, 'feat/c'), ciRun(104, 'main', 'push')];
  return {
    runs,
    jobs: Object.fromEntries(runs.map((run) => [run.id, [serverJob(run.id + 1000)]])),
    logs: Object.fromEntries(runs.map((run) => [run.id + 1000, testLog('services/widget.test.js')])),
  };
};
const explain = (fixture, target = { kind: 'run', id: '101' }) => explainRun({
  target, token: 't', repoPath: 'https://api.example/repos/acme/widgets', fetchImpl: fakeGithub(fixture),
});

describe('ci:why', () => {
  it('names the other branches and main runs that fail the same file', async () => {
    const fixture = shared();
    fixture.issues = [{ number: 9, title: 'main is red' }];
    const { text, ok } = await explain(fixture);
    expect(ok).toBe(true);
    expect(text).toContain('server/services/widget.test.js');
    expect(text).toContain('AssertionError: expected 1 to be 2');
    expect(text).toContain('also failing on 2 other branches: runs 103 (feat/c), 102 (feat/b); and on main: runs 104');
    expect(text).toContain('run: npm test --prefix server -- services/widget.test.js');
    expect(text).toContain('main is red: open issue #9');
    expect(text).toContain('End the fixing commit with "CI-Failure: <label> <test file or job>". Labels: bug-run, bug-review,');
  });

  it('says only this branch for an unrelated failure, resolved from a pull request number', async () => {
    const fixture = shared();
    for (const id of [1102, 1103, 1104]) fixture.logs[id] = testLog('services/other.test.js');
    fixture.runs.reverse();
    fixture.jobs[104] = [serverJob(1101)];
    const { text } = await explain(fixture, { kind: 'pr', id: '7' });
    expect(text).toContain('CI run 104');
    const alone = await explain({ ...shared(), runs: [ciRun(101, 'feat/a')] });
    expect(alone.text).toContain('only this branch');
    expect(alone.text).toContain('main is red: no open issue');
  });

  it('prints the failed step and its last lines for a lint failure', async () => {
    const { text } = await explain({
      runs: [ciRun(101, 'feat/a')],
      jobs: { 101: [job(5, 'Lint client', 'Lint client'), job(6, 'CI Gate', 'Require every selected job to pass')] },
      logs: { 5: lintLog },
    });
    expect(text).toContain('Lint client > Lint client');
    expect(text).toContain('noUnusedVariables');
    expect(text).toContain('Found 1 error.');
    expect(text).not.toContain('Post job cleanup');
    expect(text).not.toContain('CI Gate');
  });

  it('compares a Windows failure with Linux jobs, and the reverse', async () => {
    for (const [targetName, otherName] of [['Windows native contracts', 'Server tests (1/4)'], ['Server tests (1/4)', 'Windows native contracts']]) {
      const printed = (name) => (name.startsWith('Windows') ? 'D:/a/widgets/widgets/server/services/widget.test.js' : 'services/widget.test.js');
      const { text } = await explain({
        runs: [ciRun(101, 'feat/a'), ciRun(102, 'feat/b')],
        jobs: { 101: [job(5, targetName, 'Run tests')], 102: [job(6, otherName, 'Run tests')] },
        logs: { 5: testLog(printed(targetName)), 6: testLog(printed(otherName)) },
      });
      expect(text).toContain('also failing on 1 other branch: runs 102');
    }
  });

  it('reports a gate-only failure, and not the jobs a superseded run cancelled', async () => {
    const gate = await explain({
      runs: [ciRun(101, 'feat/a')],
      jobs: { 101: [job(6, 'CI Gate', 'Require every selected job to pass')] },
      logs: { 6: lintLog },
    });
    expect(gate.text).toContain('CI Gate > Require every selected job to pass');
    const superseded = await explain({
      runs: [{ ...ciRun(101, 'feat/a'), conclusion: 'cancelled' }],
      jobs: { 101: [{ id: 7, name: 'Lint client', conclusion: 'cancelled', runner_id: 1, steps: [{ name: 'Lint client', conclusion: 'cancelled' }] }] },
      logs: {},
    });
    expect(superseded.text).toContain('No failed job in this run.');
    expect(superseded.text).not.toContain('CI-Failure:');
  });

  it('never reports a failed read as an absence', async () => {
    await expect(explain({ ...shared(), broken: (path) => path === '/actions/runs/101' }))
      .rejects.toThrow('Could not fetch CI run 101');
    await expect(explain({ ...shared(), broken: (path) => path.startsWith('/actions/runs/101/jobs') }))
      .rejects.toThrow('Could not fetch the jobs');
    const partial = await explain({
      ...shared(),
      runs: [ciRun(101, 'feat/a'), ciRun(102, 'feat/b')],
      broken: (path) => path === '/actions/jobs/1102/logs' || path.startsWith('/issues?'),
    });
    expect(partial.ok).toBe(false);
    expect(partial.text).not.toContain('only this branch');
    expect(partial.text).toContain('Could not fully read 1 of 1');
    expect(partial.text).toContain('main is red: could not check');
  });

  it('stays within the output budget', async () => {
    const log = Array.from({ length: 80 }, (_, index) => testLog(`services/widget${index}.test.js`, 'x'.repeat(400))).join('\n');
    const { text } = await explain({ runs: [ciRun(101, 'feat/a')], jobs: { 101: [serverJob(5)] }, logs: { 5: log } });
    expect(text.length).toBeLessThanOrEqual(OUTPUT_BUDGET);
    expect(text).toContain('more failure(s) not shown');
  });

  it('reads targets and remotes, and picks the workspace command', () => {
    expect(parseTarget('42')).toEqual({ kind: 'pr', id: '42' });
    expect(parseTarget('123456789012')).toEqual({ kind: 'run', id: '123456789012' });
    expect(parseTarget('https://github.com/acme/widgets/actions/runs/55/job/1')).toEqual({ kind: 'run', id: '55' });
    expect(parseTarget('latest')).toBeNull();
    for (const remote of ['git@github.com:acme/widgets.git', 'https://github.com/acme/widgets', 'ssh://git@github.com/acme/widgets.git']) {
      expect(parseRemote(remote)).toEqual({ host: 'github.com', owner: 'acme', repo: 'widgets' });
    }
    expect(localCommand('client/src/a.test.jsx', 'Client tests (1/2)')).toBe('npm test --prefix client -- src/a.test.jsx');
    expect(localCommand('scripts/a.test.js', 'Server tests (1/4)')).toBe('npm test --prefix server -- ../scripts/a.test.js');
    expect(localCommand('server/a.db.test.js', 'DB tests')).toBe('npm run test:db --prefix server -- a.db.test.js');
    expect(localCommand('server/a.restore.live.test.js', 'DB tests')).toBe('npm test --prefix server -- a.restore.live.test.js');
    expect(localCommand('server/services/dockerContainment.live.test.js', 'Docker containment live'))
      .toBe('PORTOS_DOCKER_CONTAINMENT_LIVE=1 npm test --prefix server -- services/dockerContainment.live.test.js');
  });

  it('exits non-zero with one line, without the token, when GitHub is unreachable', async () => {
    const lines = [];
    const logger = { log: (line) => lines.push(line), error: (line) => lines.push(line) };
    const run = async (file) => (file === 'git' ? 'git@github.com:acme/widgets.git' : 'secret-token');
    const code = await main(['123456789012'], { logger, run, fetchImpl: async () => { throw new Error('blocked'); } });
    expect(code).toBe(1);
    expect(lines).toEqual(['Could not fetch CI run 123456789012 from GitHub.']);
  });
});
