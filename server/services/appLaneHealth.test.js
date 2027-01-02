import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rm, readFile, writeFile } from 'node:fs/promises';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';


const { cleanup, makeProxy } = mockPathsDataRoot();
vi.mock('../lib/paths.js', async (original) => makeProxy(await original()));
const { resolveTaskDataInputs } = await import('./taskDataInputs.js');
const { collectLaneHealth, getAppLaneHealth, readLaneIssues } = await import('./appLaneHealth.js');
const { laneHealthFile } = await import('./appLaneHealthStore.js');
const { emitToOperators } = await import('./socketIo.js');
vi.mock('./socketIo.js', () => ({ emitToOperators: vi.fn() }));
afterAll(cleanup);

const NOW = Date.parse('2026-10-17T12:00:00.000Z');
const DAY = 86_400_000;
const APP = { id: 'app-1', name: 'Example App', repoPath: '/repo' };
const GH = { cli: 'gh', env: { PATH: '/bin' }, host: 'github.com' };
const GLAB = { cli: 'glab', env: {}, host: 'gitlab.example.com' };
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();

// One fake per spawn: the forge CLI answers by subcommand, git by its log call.
const forgeExec = ({ issues = [], pullRequests = [] } = {}) => vi.fn(async (_cli, args) => {
  if ((args[0] === 'pr' || args[0] === 'mr') && args[1] === 'view') {
    const found = pullRequests instanceof Array ? pullRequests.find((pr) => String(pr.number ?? pr.iid) === args[2]) : null;
    return found ? { code: 0, stdout: JSON.stringify(found) } : { code: 1, stdout: '', stderr: 'Could not resolve to a PullRequest' };
  }
  const rows = args[0] === 'issue' ? issues : pullRequests;
  return rows instanceof Error ? { code: -1, stdout: '', stderr: rows.message } : { code: 0, stdout: JSON.stringify(rows) };
});
const gitLog = (records) => vi.fn(async () => ({ exitCode: 0, stdout: records.map(({ sha, subject, body = '' }) => `${sha}\x1f${subject}\x1f${body}\x1e\n`).join('') }));

describe('appLaneHealth', () => {
  beforeEach(async () => { await rm(laneHealthFile(APP), { force: true }); vi.clearAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('reads one GitHub lane through gh and git, linking PRs either way and matching a rebase-merged revert', async () => {
    const exec = forgeExec({
      issues: [
        { number: 5, title: 'Hotspot', labels: [{ name: 'code-quality' }, { name: 'complexity' }], createdAt: iso(10), closedAt: iso(9), state: 'CLOSED', stateReason: 'COMPLETED', body: 'server/a.js:1', url: 'https://example.com/5', closedByPullRequestsReferences: [{ number: 50 }] },
        { number: 6, title: 'Linked from the PR side', labels: ['complexity'], createdAt: iso(8), closedAt: iso(7), state: 'CLOSED', stateReason: 'COMPLETED', body: '', closedByPullRequestsReferences: [] },
        { number: 4, title: 'Older than the re-file lookback', labels: ['complexity'], createdAt: iso(200), state: 'CLOSED' },
      ],
      pullRequests: [
        { number: 50, mergeCommit: null, commits: [{ oid: 'def1234567890', authors: [{ email: 'alice@example.com' }] }], closingIssuesReferences: [], body: '' },
        { number: 51, mergeCommit: { oid: 'abc9876543210' }, commits: [], closingIssuesReferences: [], body: 'Fixes #6' },
      ],
    });
    const runGit = gitLog([
      { sha: 'aaaa111', subject: 'Revert "fix: hotspot"', body: 'This reverts commit def1234567890.' },
      { sha: 'bbbb222', subject: 'Revert "fix: path (#51)"' },
    ]);
    const result = await collectLaneHealth(APP, { forge: GH, taskType: 'code-simplification', now: NOW, deps: { exec, runGit } });

    expect(exec).toHaveBeenCalledWith('gh', [
      'issue', 'list', '--state', 'all', '--limit', '1000', '--search', expect.stringContaining('"code-simplification","simplify","over-engineering","complexity","cognitive-load","source:code-simplification"'),
      '--json', 'number,title,labels,createdAt,closedAt,state,stateReason,body,url,closedByPullRequestsReferences',
    ], { cwd: '/repo', env: GH.env });
    // Only the PRs the revert commits name are read: #51 by number, PR 50 by the SHA its revert cites.
    const prCalls = exec.mock.calls.filter(([, args]) => args[0] === 'pr').map(([, args]) => args.slice(0, 5).join(' '));
    expect(prCalls).toEqual(expect.arrayContaining(['pr view 51 --json number,mergeCommit,commits,closingIssuesReferences,body', 'pr list --state merged --limit']));
    expect(exec.mock.calls.some(([, args]) => args.includes('def1234567890'))).toBe(true);
    expect(prCalls.some((call) => call.includes('merged:>='))).toBe(false);
    expect(runGit).toHaveBeenCalledWith(['log', '--since=2026-08-18T12:00:00.000Z', '-i', '--grep=^revert', '--format=%H%x1f%s%x1f%b%x1e', 'HEAD'], '/repo', expect.objectContaining({ ignoreExitCode: true }));
    expect(result).toMatchObject({ ok: true, truncated: false, partial: [], windowDays: 60, refileDays: 30 });
    expect(result.lanes).toHaveLength(1);
    expect(result.lanes[0]).toMatchObject({ id: 'code-simplification', filed: 2, completed: 2, reverted: 2 });
    expect(result.lanes[0].flagged.map(({ number, reasons }) => [number, reasons])).toEqual([
      [6, [{ kind: 'reverted', pullRequest: 51, commit: 'bbbb222' }]],
      [5, [{ kind: 'reverted', pullRequest: 50, commit: 'aaaa111' }]],
    ]);
    // The commit payload's author identities never leave the adapter.
    expect(JSON.stringify(result)).not.toContain('alice');
  });

  it('reads every lane through glab, treating closed GitLab issues as completed and closing keywords as links', async () => {
    const exec = forgeExec({
      issues: [
        { iid: 7, title: 'Drift', labels: ['simplify'], created_at: iso(10), closed_at: iso(9), state: 'closed', description: 'lib/x.js:3', web_url: 'https://gitlab.example.com/7' },
        { iid: 8, title: 'Open', labels: ['complexity'], created_at: iso(5), state: 'opened', description: '' },
      ],
      pullRequests: [{ iid: 70, merge_commit_sha: 'abc1234567', sha: 'def1234567', description: 'Closes #7' }],
    });
    const runGit = gitLog([{ sha: 'cccc333', subject: 'Revert "drift" (!70)', body: 'This reverts commit abc1234567.' }]);
    const result = await collectLaneHealth(APP, { forge: GLAB, now: NOW, deps: { exec, runGit } });
    expect(exec).toHaveBeenCalledWith('glab', ['issue', 'list', '--all', '-P', '100'], expect.any(Object));
    expect(exec).toHaveBeenCalledWith('glab', ['mr', 'view', '70', '--output', 'json'], expect.any(Object));
    expect(exec).not.toHaveBeenCalledWith('glab', expect.arrayContaining(['list', '--merged']), expect.anything());
    expect(result.lanes).toHaveLength(16);
    expect(result.lanes.find(({ id }) => id === 'code-simplification'))
      .toMatchObject({ filed: 2, completed: 1, open: 1, reverted: 1 });
    const grouped = await collectLaneHealth(APP, { forge: GLAB, taskType: 'code-simplification', now: NOW, deps: { exec, runGit } });
    expect(grouped.lanes).toEqual([expect.objectContaining({ id: 'code-simplification', filed: 2, open: 1, reverted: 1 })]);
    expect(exec.mock.calls.filter(([, args]) => args[0] === 'issue').at(-1)[1]).toEqual(['issue', 'list', '--all', '-P', '100']);
  });

  it('reads every page of a GitLab list, which never holds more than 100 issues', async () => {
    const rows = Array.from({ length: 130 }, (_, index) => ({ iid: 130 - index, title: `Finding ${130 - index}`, labels: ['complexity'],
      created_at: iso(1 + index / 100), state: index === 129 ? 'opened' : 'closed', closed_at: iso(0), description: '' }));
    const exec = vi.fn(async (_cli, args) => {
      const page = args.includes('-p') ? Number(args[args.indexOf('-p') + 1]) : 1;
      return { code: 0, stdout: JSON.stringify(rows.slice((page - 1) * 100, page * 100)) };
    });
    const result = await collectLaneHealth(APP, { forge: GLAB, taskType: 'code-simplification', now: NOW, deps: { exec, runGit: gitLog([]) } });
    expect(result).toMatchObject({ truncated: false, lanes: [{ filed: 130, open: 1 }] });
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('separates verified upstream issue history from the fork cache and refuses unverified targets', async () => {
    const app = { ...APP, contributionMode: 'upstream' };
    const pin = { originId: 1, upstreamId: 2, originRepo: 'github.com/fork/widget', upstreamRepo: 'github.com/canonical/widget', baseBranch: 'main' };
    const target = { ...GH, repoSpec: pin.upstreamRepo, contributionTarget: pin };
    const forkExec = forgeExec({ issues: [{ number: 42, title: 'Fork-only finding', labels: ['complexity'], createdAt: iso(1), state: 'OPEN' }] });
    await collectLaneHealth(APP, { forge: GH, now: NOW, deps: { exec: forkExec, runGit: gitLog([]) } });
    const upstreamExec = forgeExec({ issues: [
      { number: 42, title: 'Upstream rejected finding', labels: ['complexity'], createdAt: iso(2), state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: iso(1) },
    ] });
    const runGit = gitLog([{ sha: 'abcdef0', subject: 'Revert this (#42)' }]);
    const options = { forge: target, now: NOW, taskType: 'code-simplification', deps: { exec: upstreamExec, runGit } };
    const result = await collectLaneHealth(app, options);
    expect(result.lanes[0]).toMatchObject({ filed: 1, open: 0, notPlanned: 1, reverted: 0 });
    expect(result.lanes[0].flagged[0].title).toBe('Upstream rejected finding');
    expect(result.partial).toContain('commits');
    expect(runGit).not.toHaveBeenCalled();
    expect(upstreamExec.mock.calls[0][1]).toContain(pin.upstreamRepo);
    expect(laneHealthFile(app, pin)).not.toBe(laneHealthFile(APP));
    expect(await collectLaneHealth(app, { ...options, forge: null })).toEqual({ ok: false, reason: 'forge-unavailable' });
    const replacement = { ...pin, upstreamId: 3 };
    const empty = forgeExec();
    const changed = await collectLaneHealth(app, { ...options, forge: { ...target, contributionTarget: replacement }, deps: { exec: empty, runGit } });
    expect(changed.lanes[0]).toMatchObject({ filed: 0, notPlanned: 0 });
    expect(empty).toHaveBeenCalledTimes(1);
    expect(await collectLaneHealth(app, { ...options, forge: { ...target, repoSpec: 'github.com/other/widget' } })).toEqual({ ok: false, reason: 'forge-unavailable' });
  });

  it('shortens a truncated window and names a failed commit read instead of reading them as no reverts', async () => {
    const issues = [
      { number: 9, title: 'Newest', labels: ['complexity'], createdAt: iso(3), state: 'OPEN' },
      { number: 8, title: 'Oldest seen', labels: ['complexity'], createdAt: iso(20), state: 'OPEN' },
    ];
    const exec = forgeExec({ issues, pullRequests: new Error('gh: HTTP 500') });
    const result = await collectLaneHealth(APP, { forge: GH, taskType: 'code-simplification', now: NOW, deps: { exec, runGit: vi.fn().mockResolvedValue({ exitCode: 128, stdout: '' }) } });
    expect(result).toMatchObject({ ok: true, truncated: false, partial: ['commits'] });

    await rm(laneHealthFile(APP));
    // A full page whose continuation adds nothing new cannot advance: the window starts at the oldest seen.
    const full = Array.from({ length: 1000 }, (_, index) => ({ ...issues[0], number: 1000 + index, createdAt: iso(3 + index / 100) }));
    const truncated = await collectLaneHealth(APP, { forge: GH, taskType: 'code-simplification', now: NOW, deps: { exec: forgeExec({ issues: full }), runGit: vi.fn().mockRejectedValue(new Error('timeout')) } });
    expect(truncated).toMatchObject({ ok: true, truncated: true, partial: ['commits'], from: iso(3 + 999 / 100) });
    expect(truncated.lanes[0].filed).toBe(1000);
  });

  it('walks past the 1000-result search cap with pages bounded by the oldest issue seen', async () => {
    const issue = (number, daysAgo) => ({ number, title: `Finding ${number}`, labels: ['complexity'], createdAt: iso(daysAgo), state: 'OPEN' });
    // Page 1 is the newest 1000; page 2 repeats the boundary issue and reaches past the window.
    const first = Array.from({ length: 1000 }, (_, index) => issue(5000 - index, 1 + index / 100));
    const second = [issue(4001, 1 + 999 / 100), issue(3000, 30), issue(2999, 200)];
    const exec = vi.fn(async (_cli, args) => {
      if (args[0] !== 'issue') return { code: 0, stdout: '[]' };
      return { code: 0, stdout: JSON.stringify(args[args.indexOf('--search') + 1].includes('..') ? second : first) };
    });
    const result = await collectLaneHealth(APP, { forge: GH, now: NOW, deps: { exec, runGit: gitLog([]) } });
    const searches = exec.mock.calls.filter(([, args]) => args[0] === 'issue').map(([, args]) => args[args.indexOf('--search') + 1]);
    expect(searches).toHaveLength(2);
    expect(searches[0]).toMatch(/^created:>=2026-07-19 sort:created-desc label:"security",/);
    expect(searches[1]).toMatch(new RegExp(`^created:2026-07-19\\.\\.${iso(1 + 999 / 100).replace('.000Z', 'Z').replace(/\./g, '\\.')} `));
    expect(result).toMatchObject({ ok: true, truncated: false, from: iso(60) });
    expect(result.lanes.find(({ id }) => id === 'code-simplification').filed).toBe(1001);
  });

  it('separates a failed or unusable forge from an empty one', async () => {
    const empty = await collectLaneHealth(APP, { forge: GH, taskType: 'code-simplification', now: NOW, deps: { exec: forgeExec(), runGit: gitLog([]) } });
    expect(empty.lanes[0]).toMatchObject({ filed: 0, flagged: [] });
    await rm(laneHealthFile(APP));
    const blank = vi.fn().mockResolvedValue({ code: 0, stdout: '  ' });
    expect(await collectLaneHealth(APP, { forge: GH, now: NOW, deps: { exec: blank, runGit: gitLog([]) } })).toEqual({ ok: false, reason: 'issues', error: 'gh failed: gh returned no parseable list' });
    const failed = forgeExec({ issues: new Error('gh: HTTP 502') });
    expect(await collectLaneHealth(APP, { forge: GH, now: NOW, deps: { exec: failed, runGit: gitLog([]) } })).toEqual({ ok: false, reason: 'issues', error: 'gh failed: gh: HTTP 502' });
    expect(await collectLaneHealth(APP, { forge: null, now: NOW })).toEqual({ ok: false, reason: 'forge-unavailable' });
    expect(await collectLaneHealth(APP, { forge: GH, taskType: 'plan-feature', now: NOW })).toEqual({ ok: false, reason: 'not-an-audit-lane' });
  });

  it('resolves the forge for the page read and answers unavailable with the remedy instead of throwing', async () => {
    const exec = forgeExec();
    const deps = {
      now: NOW,
      resolveTracker: vi.fn().mockResolvedValue({ forge: 'gh', host: 'github.com' }),
      resolveTokenEnv: vi.fn().mockResolvedValue({ GH_TOKEN: 'test-token' }),
      environment: { PATH: '/bin' },
      exec,
      runGit: gitLog([]),
    };
    const available = await getAppLaneHealth(APP, deps);
    expect(available).toMatchObject({ available: true, truncated: false, partial: [], windowDays: 60 });
    expect(available.ok).toBeUndefined();
    expect(exec).toHaveBeenCalledWith('gh', expect.any(Array), { cwd: '/repo', env: { PATH: '/bin', GH_TOKEN: 'test-token' } });

    await rm(laneHealthFile(APP));
    deps.exec = forgeExec({ issues: new Error('To get started with GitHub CLI, please run:  gh auth login') });
    expect(await getAppLaneHealth(APP, { ...deps, refresh: true })).toMatchObject({ available: false, reason: 'issues', error: expect.stringContaining('Sign in to github.com') });

    deps.resolveTracker.mockResolvedValueOnce({ forge: 'jira' });
    expect(await getAppLaneHealth(APP, deps)).toEqual({ available: false, reason: 'forge-unavailable' });
  });

  const hole = { number: 5, title: 'Hole', labels: ['security'], createdAt: iso(1), state: 'OPEN' };
  const readDeps = (issues) => ({ now: NOW, resolveTracker: vi.fn().mockResolvedValue({ forge: 'gh' }), resolveTokenEnv: vi.fn().mockResolvedValue({}),
    exec: forgeExec({ issues }), runGit: gitLog([]) });
  const announced = (id) => vi.waitFor(() => expect(emitToOperators).toHaveBeenCalledWith('app:lane-health', expect.objectContaining({ appId: id })));

  it('serves the lane issues a score follows from the saved read, and renews one that predates the scan', async () => {
    const APP = { id: 'app-saved', repoPath: '/repo' };
    const issue = hole;
    const deps = readDeps([issue]);
    // A list of apps never reads the forge: nothing saved is an unknown, not an empty tracker.
    expect(await readLaneIssues(APP, { ...deps, saved: true })).toEqual({ ok: false, reason: 'not-read-yet', refreshing: false, failedAt: null });
    expect(deps.exec).not.toHaveBeenCalled();
    // The first read can take a minute. The page gets its answer now and the result by the event.
    let finish;
    const slow = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    expect(await readLaneIssues(APP, { ...deps, exec: slow })).toEqual({ ok: false, reason: 'not-read-yet', refreshing: true, failedAt: null });
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
    expect(emitToOperators).not.toHaveBeenCalled();
    finish({ code: 0, stdout: JSON.stringify([issue]) });
    await announced(APP.id);
    emitToOperators.mockClear();
    expect(await readLaneIssues(APP, deps)).toMatchObject({ ok: true, fetchedAt: iso(0), truncated: false, refreshing: false, issues: [{ number: 5, state: 'open' }] });
    expect(await readLaneIssues(APP, { ...deps, saved: true })).toMatchObject({ ok: true, issues: [{ number: 5 }] });
    expect(deps.exec).not.toHaveBeenCalled();

    // Ten minutes later the saved read is young enough, unless a scan started after it.
    deps.now += 10 * 60_000;
    await readLaneIssues(APP, { ...deps, after: NOW });
    expect(deps.exec).not.toHaveBeenCalled();
    deps.exec = forgeExec({ issues: [{ ...issue, state: 'CLOSED', closedAt: iso(0) }] });
    expect(await readLaneIssues(APP, { ...deps, after: NOW + 60_000 })).toMatchObject({ ok: true, fetchedAt: iso(0), refreshing: true, issues: [{ state: 'open' }] });
    await announced(APP.id);
    expect(await readLaneIssues(APP, { ...deps, after: NOW + 60_000 })).toMatchObject({ ok: true, issues: [{ state: 'closed' }] });

    // An upstream snapshot is bound to an identity that only a forge read confirms.
    expect(await readLaneIssues({ ...APP, contributionMode: 'upstream' }, { ...deps, saved: true })).toMatchObject({ ok: false, reason: 'not-read-yet' });
  });

  it('waits for a fresh read on request, and answers a failed one as not read instead of with the saved rows', async () => {
    const APP = { id: 'app-fresh', repoPath: '/repo' };
    const deps = readDeps([hole]);
    await readLaneIssues(APP, { ...deps, fresh: true });
    deps.exec = forgeExec({ issues: [{ ...hole, state: 'CLOSED', closedAt: iso(0) }] });
    expect(await readLaneIssues(APP, { ...deps, fresh: true })).toMatchObject({ ok: true, failedAt: null, issues: [{ state: 'closed' }] });
    deps.exec = forgeExec({ issues: new Error('gh: HTTP 502') });
    expect(await readLaneIssues(APP, { ...deps, fresh: true })).toEqual({ ok: false, reason: 'issues', refreshing: false, failedAt: iso(0) });
    // An app that has no tracker has not failed to read one.
    await rm(laneHealthFile(APP));
    expect(await readLaneIssues(APP, { ...deps, fresh: true, resolveTracker: async () => ({ forge: 'jira' }) })).toMatchObject({ ok: false, failedAt: null });
    expect(await readLaneIssues(APP, { ...deps, fresh: true, resolveTracker: async () => { throw new Error('no answer'); } })).toMatchObject({ ok: false, failedAt: iso(0) });
  });

  it('keeps the saved rows when a renewal fails, says when it failed, and does not repeat it for each page read', async () => {
    const APP = { id: 'app-failed', repoPath: '/repo' };
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const deps = readDeps([hole]);
    await readLaneIssues(APP, { ...deps, fresh: true });
    emitToOperators.mockClear();
    deps.now += DAY;
    deps.exec = forgeExec({ issues: new Error('gh: HTTP 502') });
    expect(await readLaneIssues(APP, deps)).toMatchObject({ ok: true, refreshing: true, failedAt: null });
    await announced(APP.id);
    const failed = { ok: true, fetchedAt: iso(0), refreshing: false, failedAt: iso(-1), issues: [{ number: 5 }] };
    deps.exec.mockClear();
    expect(await readLaneIssues(APP, deps)).toMatchObject(failed);
    expect(await readLaneIssues(APP, deps)).toMatchObject(failed);
    expect(deps.exec).not.toHaveBeenCalled();

    deps.now += 2 * 60_000;
    deps.exec = forgeExec({ issues: [hole] });
    emitToOperators.mockClear();
    expect(await readLaneIssues(APP, deps)).toMatchObject({ refreshing: true, failedAt: iso(-1) });
    await announced(APP.id);
    expect(await readLaneIssues(APP, deps)).toMatchObject({ refreshing: false, failedAt: null });
  });

  it('pauses after a read that took longer to fail than the pause itself', async () => {
    const APP = { id: 'app-slow', repoPath: '/repo' };
    let clock = NOW;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const exec = vi.fn(async () => { clock += 75_000; return { code: -1, stdout: '', stderr: 'gh: HTTP 504' }; });
    const deps = { ...readDeps([]), now: undefined, exec };
    expect(await readLaneIssues(APP, deps)).toMatchObject({ ok: false, refreshing: true, failedAt: null });
    await announced(APP.id);
    // The page reads again on the event, and again whenever it is opened.
    const failed = { ok: false, refreshing: false, failedAt: new Date(NOW + 75_000).toISOString() };
    expect(await readLaneIssues(APP, deps)).toMatchObject(failed);
    clock += 59_000;
    expect(await readLaneIssues(APP, deps)).toMatchObject(failed);
    expect(exec).toHaveBeenCalledTimes(1);

    clock += 2_000;
    emitToOperators.mockClear();
    expect(await readLaneIssues(APP, deps)).toMatchObject({ refreshing: true });
    await announced(APP.id);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('skips the pull request forge read entirely when no revert commit is in the window', async () => {
    const exec = forgeExec({ issues: [{ number: 5, title: 'Hotspot', labels: ['complexity'], createdAt: iso(10), state: 'OPEN' }] });
    // The grep prefilter matches a body line; only a Revert subject counts.
    const runGit = gitLog([{ sha: 'dddd444', subject: 'feat: add thing', body: 'Revert the flag default later' }]);
    const result = await collectLaneHealth(APP, { forge: GH, taskType: 'code-simplification', now: NOW, deps: { exec, runGit } });
    expect(result).toMatchObject({ ok: true, partial: [] });
    expect(exec.mock.calls.map(([, args]) => args[0])).toEqual(['issue']);
    await rm(laneHealthFile(APP));
    const unreadable = forgeExec();
    await collectLaneHealth(APP, { forge: GH, taskType: 'ux', now: NOW, deps: { exec: unreadable, runGit: vi.fn().mockResolvedValue({ exitCode: 128, stdout: '' }) } });
    expect(unreadable.mock.calls.map(([, args]) => args[0])).toEqual(['issue']);
  });

  it('detects a revert older than the newest merged PRs by resolving only the PRs it names, tolerating a #N that is an issue', async () => {
    const exec = forgeExec({
      issues: [{ number: 5, title: 'Old fix', labels: ['complexity'], createdAt: iso(55), closedAt: iso(54), state: 'CLOSED', stateReason: 'COMPLETED', closedByPullRequestsReferences: [{ number: 12 }] }],
      pullRequests: [{ number: 12, mergeCommit: { oid: 'abc9876543210' }, commits: [], closingIssuesReferences: [], body: '' }],
    });
    const runGit = gitLog([{ sha: 'eeee555', subject: 'Revert "fix (#12)"', body: 'Refs #999' }]);
    const result = await collectLaneHealth(APP, { forge: GH, taskType: 'code-simplification', now: NOW, deps: { exec, runGit } });
    expect(result.partial).toEqual([]);
    expect(result.lanes[0]).toMatchObject({ filed: 1, reverted: 1 });
    expect(exec.mock.calls.filter(([, args]) => args[0] === 'pr').map(([, args]) => args[2])).toEqual(expect.arrayContaining(['12', '999']));
  });

  it('names a failed targeted PR lookup as a partial read', async () => {
    const exec = vi.fn(async (_cli, args) => (args[0] === 'issue' ? { code: 0, stdout: '[]' } : { code: 1, stdout: '', stderr: 'gh: HTTP 502' }));
    const runGit = gitLog([{ sha: 'ffff666', subject: 'Revert "x (#3)"' }]);
    const result = await collectLaneHealth(APP, { forge: GH, taskType: 'code-simplification', now: NOW, deps: { exec, runGit } });
    expect(result).toMatchObject({ ok: true, partial: ['pull-requests'] });
  });

  it('filters a consolidated domain by its metric and member labels on GitHub, and reads glab unfiltered', async () => {
    const exec = forgeExec({
      issues: [
        { number: 1, title: 'Member finding', labels: ['typing'], createdAt: iso(5), state: 'OPEN' },
        { number: 2, title: 'Domain finding', labels: ['architecture-maintainability'], createdAt: iso(4), state: 'OPEN' },
      ],
    });
    const result = await collectLaneHealth(APP, { forge: GH, taskType: 'architecture-maintainability', now: NOW, deps: { exec, runGit: gitLog([]) } });
    const [, args] = exec.mock.calls.find(([, call]) => call[0] === 'issue');
    expect(args[args.indexOf('--limit') + 1]).toBe('1000');
    expect(args).not.toContain('--label');
    expect(args[args.indexOf('--search') + 1]).toContain('"architecture-maintainability","code-quality","structural-drift","module-hygiene","typing","source:architecture-maintainability"');
    expect(result.lanes).toEqual([expect.objectContaining({ id: 'architecture-maintainability', filed: 2 })]);

    await rm(laneHealthFile(APP));
    const glab = forgeExec();
    await collectLaneHealth(APP, { forge: GLAB, taskType: 'architecture-maintainability', now: NOW, deps: { exec: glab, runGit: gitLog([]) } });
    expect(glab).toHaveBeenCalledWith('glab', ['issue', 'list', '--all', '-P', '100'], expect.any(Object));
  });

  it('shares stored rows after restart, refreshes changed issues once and retains a good table on failure', async () => {
    const issue = (number, days, labels = ['complexity']) => ({
      number, title: `Finding ${number}`, labels, createdAt: iso(days), state: 'OPEN', body: 'private text in server/a.js',
    });
    const deps = {
      now: NOW, resolveTracker: vi.fn().mockResolvedValue({ forge: 'gh' }), resolveTokenEnv: vi.fn().mockResolvedValue({}),
      exec: forgeExec({ issues: [issue(1, 1), issue(2, 2), issue(3, 89)] }), runGit: gitLog([]),
    };
    const [first, concurrent] = await Promise.all([getAppLaneHealth(APP, deps), getAppLaneHealth(APP, deps)]);
    expect(first).toEqual(concurrent);
    expect(first).toMatchObject({ available: true, fetchedAt: iso(0), refreshing: false });
    expect(deps.exec).toHaveBeenCalledTimes(1);
    const file = laneHealthFile(APP);
    expect(await readFile(file, 'utf8')).not.toContain('private text');
    vi.resetModules();
    const restarted = await import('./appLaneHealth.js');
    await restarted.getAppLaneHealth(APP, deps);
    for (const taskType of ['ux', 'code-simplification']) {
      const [input] = await resolveTaskDataInputs(['lane-health'], { app: APP, taskType, dependencies: {
        ...deps, collectLaneHealth: (app, options) => restarted.collectLaneHealth(app, { ...options, now: NOW }),
      } });
      expect(input.content).toContain('over the last 60 days');
    }
    expect(deps.resolveTracker).toHaveBeenCalledTimes(1);
    // The Quality tab does not wait for the first read, so that one is announced too.
    expect(emitToOperators).toHaveBeenCalledTimes(1);
    emitToOperators.mockClear();
    let finish;
    deps.now += 2 * DAY;
    deps.exec = vi.fn((_cli, args) => args.includes('number,labels,createdAt')
      ? Promise.resolve({ code: 0, stdout: JSON.stringify([issue(2, 2, [])]) })
      : new Promise(resolve => { finish = resolve; }));
    const stale = await Promise.all([restarted.getAppLaneHealth(APP, deps), restarted.getAppLaneHealth(APP, deps)]);
    expect(stale.every(row => row.refreshing && row.fetchedAt === first.fetchedAt)).toBe(true);
    expect(deps.exec).toHaveBeenCalledTimes(2);
    expect(deps.exec.mock.calls[0][1].join(' ')).toContain(`updated:>=${first.fetchedAt.replace('.000Z', 'Z')}`);
    finish({ code: 0, stdout: JSON.stringify([{ ...issue(1, 1), state: 'CLOSED', closedAt: iso(0) }, issue(4, 0)]) });
    await vi.waitFor(() => expect(emitToOperators).toHaveBeenCalledTimes(1));
    const updated = emitToOperators.mock.calls[0][1].data;
    expect(updated.lanes.find(row => row.id === 'code-simplification')).toMatchObject({ filed: 2, completed: 1, open: 1 });
    expect(JSON.parse(await readFile(file, 'utf8')).issues.map(row => row.number)).toEqual([1, 4]);
    deps.exec = forgeExec({ issues: new Error('HTTP 504') });
    expect(await restarted.getAppLaneHealth(APP, { ...deps, refresh: true })).toMatchObject({ available: true, refreshing: true });
    await vi.waitFor(() => expect(emitToOperators).toHaveBeenLastCalledWith('app:lane-health', { appId: APP.id, data: { available: false, reason: 'issues', error: 'gh failed: HTTP 504' } }));
    expect(await restarted.getAppLaneHealth(APP, deps)).toEqual(updated);
    for (const invalid of ['broken', JSON.stringify({ fetchedAt: iso(0), issues: [{}] }), JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), fetchedAt: iso(91) })]) {
      await writeFile(file, invalid);
      deps.exec = forgeExec();
      expect(await restarted.getAppLaneHealth(APP, deps)).toMatchObject({ available: true, refreshing: false });
      expect(deps.exec.mock.calls[0][1].join(' ')).not.toContain('updated:');
    }
  });
});
