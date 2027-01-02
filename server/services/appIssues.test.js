import { describe, it, expect, vi, beforeEach } from 'vitest';

const ensureForgeReachableMock = vi.fn(async () => ({ ok: true, status: 'ok', detail: null, remedy: null }));
const resolveForgeForRepoMock = vi.fn(async () => ({ cli: 'gh', env: process.env, account: null }));
vi.mock('./github/github.js', () => ({
  execGh: vi.fn(async () => '[]'),
  ensureForgeReachable: (...args) => ensureForgeReachableMock(...args),
}));
vi.mock('./forgeAuth.js', () => ({
  resolveForgeForRepo: (...args) => resolveForgeForRepoMock(...args),
}));
vi.mock('./gitlab.js', () => ({ execGlab: vi.fn(), execGlabJson: vi.fn(async () => ({ rows: [], reason: 'ok' })) }));
// gitRemote is the only effectful dependency of the real forge classifier, so
// mock IT and let `resolveRepoForgeTarget` run for real — the github-vs-gitlab
// routing under test is exactly that mapping.
vi.mock('../lib/gitRemote.js', () => ({
  getOriginInfo: vi.fn(async () => ({ isGithub: true, host: 'github.com', fullName: 'acme/widget' })),
  readOriginRemoteUrl: vi.fn(async () => 'git@github.com:acme/widget.git'),
}));
vi.mock('../lib/fileUtils.js', () => ({
  PATHS: { root: '/repo' },
  safeJSONParse: (raw, fallback) => { try { return JSON.parse(raw); } catch { return fallback; } },
}));

const resolveContribution = vi.hoisted(() => vi.fn());
vi.mock('./managedAppRepositories.js', () => ({ resolveAppContributionTarget: resolveContribution }));
const claimScreen = vi.hoisted(() => vi.fn());
const issueScreen = vi.hoisted(() => vi.fn());
const othersScreen = vi.hoisted(() => vi.fn(async () => null));
vi.mock('./upstreamScreening.js', () => ({ assertUpstreamClaimClear: claimScreen }));
vi.mock('./issueScreening.js', () => ({ assertIssueClear: issueScreen, assertOthersIssueClear: othersScreen }));

import { homedir } from 'node:os';
import { fileForgeIssue, listAppIssues, markAppIssueClaimed, prepareAppIssueClaim, probeForgeReachability, releaseAppIssueClaim, scrubForgeIssueText } from './appIssues.js';
import { execGh } from './github/github.js';
import { resolveAppForgeTarget, resolveAppWorkTracker, resolveTrackerFilingBlock } from './managedAppWorkTracker.js';
import { execGlab, execGlabJson } from './gitlab.js';
import { getOriginInfo, readOriginRemoteUrl } from '../lib/gitRemote.js';

// `workTracker: 'auto'` resolves to whatever the origin host is — the common case.
const APP = { id: 'app-1', name: 'Widget', repoPath: '/repo', workTracker: 'auto' };

/** Point the origin at GitLab so the gitlab branch is exercised. */
function useGitlabOrigin() {
  getOriginInfo.mockResolvedValue({ isGithub: false, host: 'gitlab.com', fullName: 'group/proj' });
  readOriginRemoteUrl.mockResolvedValue('git@gitlab.com:group/proj.git');
}

beforeEach(() => {
  vi.clearAllMocks();
  ensureForgeReachableMock.mockResolvedValue({ ok: true, status: 'ok', detail: null, remedy: null });
  resolveForgeForRepoMock.mockResolvedValue({ cli: 'gh', env: process.env, account: null });
  getOriginInfo.mockResolvedValue({ isGithub: true, host: 'github.com', fullName: 'acme/widget' });
  readOriginRemoteUrl.mockResolvedValue('git@github.com:acme/widget.git');
  execGh.mockResolvedValue('[]');
  execGlabJson.mockResolvedValue({ rows: [], reason: 'ok' });
});

describe('listAppIssues — GitHub', () => {
  it('normalizes a gh row into the common issue shape, with a #-prefixed label color', async () => {
    execGh.mockResolvedValue(JSON.stringify([{
      number: 42,
      title: 'Crash on save',
      body: 'Steps to reproduce…',
      url: 'https://github.com/acme/widget/issues/42',
      labels: [{ name: 'bug', color: 'd73a4a', description: 'Something is broken' }],
      assignees: [{ login: 'alice' }, { login: 'bob' }],
      author: { login: 'carol' },
      milestone: { title: 'v2' },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
      comments: [{ body: 'me too' }, { body: 'on it' }],
    }]));

    const result = await listAppIssues(APP);

    expect(result.forge).toBe('github');
    expect(result.apiHost).toBe('github.com');
    expect(result.fullName).toBe('acme/widget');
    expect(result.reason).toBe('ok');
    expect(result.transient).toBe(false);
    expect(result.issues).toEqual([{
      number: 42,
      title: 'Crash on save',
      body: 'Steps to reproduce…',
      bodyTruncated: false,
      url: 'https://github.com/acme/widget/issues/42',
      labels: [{ name: 'bug', color: '#d73a4a', description: 'Something is broken' }],
      assignees: ['alice', 'bob'],
      author: 'carol',
      milestone: 'v2',
      updatedAt: '2026-01-02T00:00:00Z',
      commentCount: 2,
    }]);
  });

  it('does not re-read the origin remote inside the forge resolver', async () => {
    await listAppIssues(APP);
    // `resolveAppForgeTarget` shares a single `getOriginInfo` lookup across both
    // `resolveAppWorkTracker` and `resolveRepoForgeTarget`, so no separate
    // `readOriginRemoteUrl` (`git remote get-url`) call is spawned.
    expect(getOriginInfo).toHaveBeenCalledTimes(1);
    expect(readOriginRemoteUrl).not.toHaveBeenCalled();
  });

  it('targets the host-qualified repo selector and asks only for OPEN issues', async () => {
    await listAppIssues(APP);
    const argv = execGh.mock.calls[0][0];
    expect(argv).toContain('--repo');
    expect(argv[argv.indexOf('--repo') + 1]).toBe('github.com/acme/widget');
    expect(argv[argv.indexOf('--state') + 1]).toBe('open');
  });

  it('reserves interactive priority for callers that request it explicitly', async () => {
    await listAppIssues(APP);
    await listAppIssues(APP, { interactive: true });
    expect(execGh.mock.calls.map(([, , options]) => options.interactive)).toEqual([false, true]);
  });

  it('asks gh for comments and ships only the count — gh has no scalar count field', async () => {
    execGh.mockResolvedValue(JSON.stringify([
      { number: 1, title: 'discussed', labels: [], assignees: [], comments: [{ body: 'a novel-length reply' }] },
      { number: 2, title: 'quiet', labels: [], assignees: [], comments: [] },
      { number: 3, title: 'field absent', labels: [], assignees: [] },
    ]));
    const result = await listAppIssues(APP);
    const argv = execGh.mock.calls[0][0];
    expect(argv[argv.indexOf('--json') + 1].split(',')).toContain('comments');
    expect(result.issues.map(i => i.commentCount)).toEqual([1, 0, 0]);
    // The bodies stay on the server — the tab renders a number, not a thread.
    expect(result.issues[0].comments).toBeUndefined();
  });

  it('an ANSWERED empty list is a definitive "no open issues", not a transient', async () => {
    execGh.mockResolvedValue('[]');
    const result = await listAppIssues(APP);
    expect(result.reason).toBe('no-open-issues');
    expect(result.transient).toBe(false);
  });

  it('an unreachable gh is transient — never collapsed into "no open issues"', async () => {
    ensureForgeReachableMock.mockResolvedValue({ ok: false, status: 'unauthenticated', detail: 'x', remedy: 'run gh auth login' });
    const result = await listAppIssues(APP);
    expect(result.transient).toBe(true);
    expect(result.reason).toBe('gh-unauthenticated');
    expect(result.remedy).toBe('run gh auth login');
    expect(result.issues).toEqual([]);
    // The probe short-circuits — no point spending a list call on a dead CLI.
    expect(execGh).not.toHaveBeenCalled();
  });

  it('returns the quota retry time instead of the generic fetch failure', async () => {
    execGh.mockRejectedValue(Object.assign(new Error('private CLI details'), {
      code: 'GITHUB_QUOTA_WAIT', retryAt: Date.parse('2026-12-19T19:00:00Z'),
    }));
    const result = await listAppIssues(APP);
    expect(result).toMatchObject({
      reason: 'gh-rate-limited', transient: true, issues: [], retryAt: '2026-12-19T19:00:00.000Z',
      headline: 'GitHub rate limit reached', remedy: null,
    });
    expect(JSON.stringify(result)).not.toContain('private CLI details');
  });

  it.each([
    ['GITHUB_QUOTA_WAIT', 'gh-rate-limited'],
    ['GH_BACKOFF_ACTIVE', 'fetch-failed'],
  ])('a mid-flight %s is a handled wait: no stderr, reason %s (#24301)', async (code, reason) => {
    execGh.mockRejectedValue(Object.assign(new Error('gh is waiting'), { code }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await listAppIssues(APP);
    expect(result).toMatchObject({ reason, transient: true, issues: [] });
    if (code === 'GITHUB_QUOTA_WAIT') expect(result.remedy).toMatch(/quota/i);
    expect(err).not.toHaveBeenCalled();
    expect(out).toHaveBeenCalledWith(expect.stringContaining('app-issues'));
    err.mockRestore();
    out.mockRestore();
  });

  it('a cancelled gh call (shutdown AbortError) logs on stdout, not stderr (#24301)', async () => {
    execGh.mockRejectedValue(new DOMException('gh command cancelled', 'AbortError'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(listAppIssues(APP)).resolves.toMatchObject({ reason: 'fetch-failed', transient: true });
    expect(err).not.toHaveBeenCalled();
    expect(out).toHaveBeenCalledWith(expect.stringContaining('🛑'));
    err.mockRestore();
    out.mockRestore();
  });

  it('a failed / unparseable gh list is transient', async () => {
    execGh.mockRejectedValue(new Error('bad file descriptor'));
    const failed = await listAppIssues(APP);
    expect(failed).toMatchObject({ reason: 'fetch-failed', transient: true, issues: [] });

    execGh.mockResolvedValue('not json');
    const unparseable = await listAppIssues(APP);
    expect(unparseable).toMatchObject({ reason: 'fetch-failed', transient: true });
  });

  it('truncates a novel-length body instead of shipping it whole', async () => {
    execGh.mockResolvedValue(JSON.stringify([{ number: 1, title: 't', body: 'x'.repeat(9000), labels: [], assignees: [] }]));
    const result = await listAppIssues(APP);
    expect(result.issues[0].body.length).toBeLessThan(9000);
    expect(result.issues[0].body).toMatch(/truncated/);
    expect(result.issues[0].bodyTruncated).toBe(true);
  });

  it('flags a full capped page and clipped bodies so a lookup cannot certify a negative', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ number: i + 1, title: 't', body: i === 0 ? 'x'.repeat(9000) : '', labels: [], assignees: [] }));
    execGh.mockResolvedValue(JSON.stringify(rows));
    expect((await listAppIssues(APP)).enumeration).toEqual({ capped: true, bodiesClipped: true });
    execGh.mockResolvedValue(JSON.stringify(rows.slice(1, 5)));
    expect((await listAppIssues(APP)).enumeration).toEqual({ capped: false, bodiesClipped: false });
  });

  it('passes the app-pinned forge account token and repo cwd to gh and reachability check', async () => {
    resolveForgeForRepoMock.mockResolvedValue({
      cli: 'gh',
      env: { ...process.env, GH_TOKEN: 'other-user-token' },
      account: 'other-user',
    });
    execGh.mockResolvedValue('[]');
    await listAppIssues({ ...APP, forgeAccount: 'other-user' });

    expect(resolveForgeForRepoMock).toHaveBeenCalledWith('/repo', { forgeAccount: 'other-user' });
    expect(ensureForgeReachableMock).toHaveBeenCalledWith('app-issues', {
      hostname: 'github.com',
      env: expect.objectContaining({ GH_TOKEN: 'other-user-token' }),
    });
    expect(execGh).toHaveBeenCalledWith(
      expect.arrayContaining(['issue', 'list', '--repo', 'github.com/acme/widget']),
      undefined,
      expect.objectContaining({
        cwd: '/repo',
        env: expect.objectContaining({ GH_TOKEN: 'other-user-token' }),
      }),
    );
  });
});

describe('listAppIssues — GitLab', () => {
  it('normalizes iid / description / string labels / username assignees, joined to label-list colors', async () => {
    useGitlabOrigin();
    execGlabJson.mockImplementation(async (args) => {
      if (args[0] === 'label') {
        return { reason: 'ok', rows: [
          { name: 'feature', color: '#5843AD', description: 'New functionality' },
          { name: 'p2', color: 'D4C5F9', description: '' },
        ] };
      }
      return { reason: 'ok', rows: [{
        iid: 7,
        title: 'Add export',
        description: 'We need CSV',
        web_url: 'https://gitlab.com/group/proj/-/issues/7',
        state: 'opened',
        labels: ['feature', 'p2'],
        assignees: [{ username: 'dana' }],
        author: { username: 'erin' },
        milestone: { title: 'Sprint 3' },
        created_at: '2026-02-01T00:00:00Z',
        updated_at: '2026-02-02T00:00:00Z',
        user_notes_count: 4,
      }] };
    });

    const result = await listAppIssues(APP);

    expect(result.forge).toBe('gitlab');
    expect(result.issues[0]).toMatchObject({
      number: 7,
      title: 'Add export',
      body: 'We need CSV',
      bodyTruncated: false,
      assignees: ['dana'],
      author: 'erin',
      milestone: 'Sprint 3',
      commentCount: 4,
    });
    expect(result.issues[0].labels).toEqual([
      { name: 'feature', color: '#5843AD', description: 'New functionality' },
      // Bare-hex label colors get the same `#` prefixing the GitHub path applies.
      { name: 'p2', color: '#D4C5F9', description: '' },
    ]);
    // glab resolves the project from its cwd, so the repo path is load-bearing
    // on BOTH calls — issue list and label list alike.
    expect(execGlabJson.mock.calls[0][1]).toBe('/repo');
    // execGlabJson owns the output flag (lib/glabArgs.js); callers pass none.
    expect(execGlabJson.mock.calls[0][0]).toEqual(['issue', 'list', '--per-page', '100']);
    expect(execGlabJson.mock.calls[1][0]).toEqual(['label', 'list', '--per-page', '100']);
    expect(execGlabJson.mock.calls[1][1]).toBe('/repo');
  });

  it('marks a clipped GitLab description as incomplete', async () => {
    useGitlabOrigin();
    execGlabJson.mockImplementation(async (args) => args[0] === 'label'
      ? { reason: 'ok', rows: [] }
      : { reason: 'ok', rows: [{ iid: 7, title: 'Long', description: 'x'.repeat(8_001), labels: [] }] });
    const result = await listAppIssues(APP);
    expect(result.issues[0]).toMatchObject({ bodyTruncated: true });
    expect(result.enumeration.bodiesClipped).toBe(true);
  });

  it('a label absent from label list still renders neutral; the issue list is unaffected', async () => {
    useGitlabOrigin();
    execGlabJson.mockImplementation(async (args) => {
      if (args[0] === 'label') return { reason: 'ok', rows: [{ name: 'feature', color: '#5843AD', description: '' }] };
      return { reason: 'ok', rows: [{ iid: 7, title: 'Add export', labels: ['feature', 'unlisted'], assignees: [] }] };
    });
    const result = await listAppIssues(APP);
    expect(result).toMatchObject({ reason: 'ok', transient: false });
    expect(result.issues[0].labels).toEqual([
      { name: 'feature', color: '#5843AD', description: '' },
      { name: 'unlisted', color: null, description: '' },
    ]);
  });

  it('a failed label list is non-fatal — issues still return with neutral labels', async () => {
    useGitlabOrigin();
    execGlabJson.mockImplementation(async (args) => {
      if (args[0] === 'label') return { rows: null, reason: 'cli-failed' };
      return { reason: 'ok', rows: [{ iid: 7, title: 'Add export', labels: ['feature'], assignees: [] }] };
    });
    const result = await listAppIssues(APP);
    expect(result).toMatchObject({ reason: 'ok', transient: false });
    expect(result.issues[0].labels).toEqual([{ name: 'feature', color: null, description: '' }]);
  });

  it('a non-JSON label list is non-fatal — issues still return with neutral labels', async () => {
    useGitlabOrigin();
    execGlabJson.mockImplementation(async (args) => {
      if (args[0] === 'label') return { rows: null, reason: 'not-json' };
      return { reason: 'ok', rows: [{ iid: 7, title: 'Add export', labels: ['feature'], assignees: [] }] };
    });
    const result = await listAppIssues(APP);
    expect(result).toMatchObject({ reason: 'ok', transient: false });
    expect(result.issues[0].labels).toEqual([{ name: 'feature', color: null, description: '' }]);
  });

  it('tolerates the object label form, normalizing its color the same way', async () => {
    useGitlabOrigin();
    execGlabJson.mockImplementation(async (args) => {
      if (args[0] === 'label') return { reason: 'ok', rows: [] };
      return { reason: 'ok', rows: [{ iid: 7, title: 'Add export', labels: [{ name: 'bug', color: 'd73a4a', description: 'x' }], assignees: [] }] };
    });
    const result = await listAppIssues(APP);
    expect(result.issues[0].labels).toEqual([{ name: 'bug', color: '#d73a4a', description: 'x' }]);
  });

  it('an older glab that omits user_notes_count reports 0 comments, never NaN', async () => {
    useGitlabOrigin();
    execGlabJson.mockResolvedValue({ reason: 'ok', rows: [{ iid: 8, title: 'no count field', labels: [], assignees: [] }] });
    const result = await listAppIssues(APP);
    expect(result.issues[0].commentCount).toBe(0);
  });

  it('a failed glab call (CLI missing / unauthenticated / timed out) is transient', async () => {
    useGitlabOrigin();
    execGlabJson.mockResolvedValue({ rows: null, reason: 'cli-failed' });
    const result = await listAppIssues(APP);
    expect(result).toMatchObject({ forge: 'gitlab', reason: 'fetch-failed', transient: true });
    // Every transient answer carries its own sentence — the client has no
    // fallback advice to guess with.
    expect(result.headline).toMatch(/Couldn't reach GitLab/);
    expect(result.remedy).toMatch(/glab auth status/);
  });

  it('a glab that ANSWERED with non-JSON gets its own headline + remedy, not the re-auth advice', async () => {
    useGitlabOrigin();
    execGlabJson.mockResolvedValue({ rows: null, reason: 'not-json' });
    const result = await listAppIssues(APP);
    expect(result).toMatchObject({ forge: 'gitlab', reason: 'glab-output-not-json', transient: true });
    // The sentence ships WITH the reason so the client never re-derives it.
    expect(result.headline).toMatch(/Reached GitLab/);
    expect(result.remedy).toMatch(/update `glab`/);
  });

  it('an ANSWERED empty list is the definitive no-open-issues, not a failed read', async () => {
    useGitlabOrigin();
    execGlabJson.mockResolvedValue({ rows: [], reason: 'ok' });
    const result = await listAppIssues(APP);
    expect(result).toMatchObject({ forge: 'gitlab', reason: 'no-open-issues', transient: false, issues: [] });
  });
});

describe('listAppIssues — non-forge apps', () => {
  it('reports no-repo-path without touching any CLI', async () => {
    const result = await listAppIssues({ id: 'app-2', name: 'No Repo' });
    expect(result).toMatchObject({ forge: null, reason: 'no-repo-path', transient: false, issues: [] });
    expect(execGh).not.toHaveBeenCalled();
    expect(execGlabJson).not.toHaveBeenCalled();
  });

  it('an unrecognized origin falls back to PLAN.md, which has no forge issue list', async () => {
    getOriginInfo.mockResolvedValue({ isGithub: false, host: 'bitbucket.org', fullName: 'acme/widget' });
    readOriginRemoteUrl.mockResolvedValue('git@bitbucket.org:acme/widget.git');
    const result = await listAppIssues(APP);
    expect(result).toMatchObject({ forge: null, tracker: 'plan', reason: 'tracker-not-a-forge', transient: false });
  });

  it('reports unsupported-forge when a forge tracker is pinned but the origin has no owner/repo to build a spec from', async () => {
    getOriginInfo.mockResolvedValue({ isGithub: false, host: null, fullName: null });
    readOriginRemoteUrl.mockResolvedValue(null);
    const result = await listAppIssues({ ...APP, workTracker: 'github' });
    expect(result).toMatchObject({ forge: null, tracker: 'github', reason: 'unsupported-forge', transient: false });
    expect(execGh).not.toHaveBeenCalled();
  });

  it('attempts the pinned forge on a non-matching-hostname origin instead of refusing outright, since a self-hosted forge can live on any domain', async () => {
    // `bitbucket.org` matches neither the github.* nor gitlab.* hostname
    // pattern — same as a real self-hosted GHE/GitLab instance on a custom
    // domain would. The hostname alone can't tell them apart, so an explicit
    // pin is trusted and the CLI is actually asked, rather than PortOS
    // pre-emptively claiming "isn't GitHub or GitLab".
    getOriginInfo.mockResolvedValue({ isGithub: false, host: 'bitbucket.org', fullName: 'acme/widget' });
    readOriginRemoteUrl.mockResolvedValue('git@bitbucket.org:acme/widget.git');
    execGh.mockResolvedValue(JSON.stringify([{ number: 1, title: 't', labels: [], assignees: [] }]));
    const result = await listAppIssues({ ...APP, workTracker: 'github' });
    expect(result).toMatchObject({ forge: 'github', tracker: 'github', reason: 'ok' });
    expect(execGh.mock.calls[0][0][execGh.mock.calls[0][0].indexOf('--repo') + 1]).toBe('bitbucket.org/acme/widget');
  });

  it('lists issues for a github tracker explicitly pinned on a custom-hostname enterprise origin', async () => {
    getOriginInfo.mockResolvedValue({ isGithub: false, host: 'git.example-corp.com', fullName: 'acme/widget' });
    readOriginRemoteUrl.mockResolvedValue('git@git.example-corp.com:acme/widget.git');
    execGh.mockResolvedValue(JSON.stringify([{ number: 9, title: 'Custom host works', labels: [], assignees: [] }]));
    const result = await listAppIssues({ ...APP, workTracker: 'github' });
    expect(result).toMatchObject({ forge: 'github', tracker: 'github', fullName: 'acme/widget', reason: 'ok' });
    expect(ensureForgeReachableMock).toHaveBeenCalledWith('app-issues', { hostname: 'git.example-corp.com' });
  });

  it('lists issues for a gitlab tracker explicitly pinned on a custom-hostname self-hosted origin', async () => {
    getOriginInfo.mockResolvedValue({ isGithub: false, host: 'git.example-corp.com', fullName: 'acme/widget' });
    readOriginRemoteUrl.mockResolvedValue('git@git.example-corp.com:acme/widget.git');
    execGlabJson.mockImplementation(async (args) => {
      if (args[0] === 'label') return { reason: 'ok', rows: [{ name: 'bug', color: '#d73a4a', description: '' }] };
      return { reason: 'ok', rows: [{ iid: 3, title: 'Custom host works', labels: ['bug'], assignees: [] }] };
    });
    const result = await listAppIssues({ ...APP, workTracker: 'gitlab' });
    expect(result).toMatchObject({ forge: 'gitlab', tracker: 'gitlab', reason: 'ok' });
    expect(execGlabJson.mock.calls[0][1]).toBe('/repo');
    // The color enrichment runs in the same cwd with no hostname gate, so a
    // self-hosted repo gets forge colors through the identical path.
    expect(execGlabJson.mock.calls[1][0]).toEqual(['label', 'list', '--per-page', '100']);
    expect(execGlabJson.mock.calls[1][1]).toBe('/repo');
    expect(result.issues[0].labels).toEqual([{ name: 'bug', color: '#d73a4a', description: '' }]);
  });
});

// The tab's whole promise is "the Claim button claims the issue you are looking
// at". `buildClaimWorkTask` routes on the app's RESOLVED work tracker, so listing
// anything the resolved tracker doesn't own would offer a claim that runs against
// a different tracker entirely.
describe('listAppIssues — the list must match the tracker a claim would use', () => {
  it('lists nothing for a JIRA-tracked app even when the origin is GitHub', async () => {
    const result = await listAppIssues({ ...APP, workTracker: 'jira' });
    expect(result).toMatchObject({ forge: null, tracker: 'jira', reason: 'tracker-not-a-forge', issues: [] });
    // Otherwise the Claim button would queue claim-issue-jira against ticket "42".
    expect(execGh).not.toHaveBeenCalled();
  });

  it('lists nothing for a PLAN.md-tracked app even when the origin is GitHub', async () => {
    const result = await listAppIssues({ ...APP, workTracker: 'plan' });
    expect(result).toMatchObject({ forge: null, tracker: 'plan', reason: 'tracker-not-a-forge' });
    expect(execGh).not.toHaveBeenCalled();
  });

  it('refuses to list the OTHER forge when the tracker is pinned across remotes', async () => {
    // Pinned to GitLab, but the remote is GitHub: neither answer is honest, so
    // list neither rather than showing issues a claim would never touch.
    const result = await listAppIssues({ ...APP, workTracker: 'gitlab' });
    expect(result).toMatchObject({ forge: null, tracker: 'gitlab', reason: 'tracker-forge-mismatch' });
    expect(execGh).not.toHaveBeenCalled();
    expect(execGlabJson).not.toHaveBeenCalled();
  });

  it('honors an explicit github pin on a GitHub remote', async () => {
    execGh.mockResolvedValue(JSON.stringify([{ number: 1, title: 't', labels: [], assignees: [] }]));
    const result = await listAppIssues({ ...APP, workTracker: 'github' });
    expect(result).toMatchObject({ forge: 'github', tracker: 'github', reason: 'ok' });
  });
});

const prPages = rows => JSON.stringify([{ data: { repository: {
  defaultBranchRef: { name: 'main', target: { oid: 'a'.repeat(40) } }, pullRequests: {
  nodes: rows.map((pr, index) => ({ baseRefName: 'main', baseRefOid: 'c'.repeat(40), headRefOid: 'b'.repeat(40), ...pr, number: pr.number || index + 1, commits: {
    nodes: (pr.commits || []).map((commit, index) => ({ commit: {
      oid: commit.oid || (index + 1).toString(16).padStart(40, '0'), message: `${commit.messageHeadline || ''}\n${commit.messageBody || ''}`,
    } })),
    pageInfo: { hasNextPage: (pr.commits || []).length >= 100 },
  } })), pageInfo: { hasNextPage: false, endCursor: null },
} } } }]);

describe('prepareAppIssueClaim', () => {
  const issue = (labels = [], extra = {}) => JSON.stringify({ labels, assignees: [], state: 'OPEN', ...extra });
  const prs = (...rows) => prPages(rows);

  const inbox = { host: 'github.com', repo: 'acme/widget', login: 'operator', author: 'operator' };

  it.each([
    ['different repository', { ...inbox, repo: 'acme/other' }, [], 'CLAIM_TRACKER_MISMATCH'],
    ['different login', inbox, ['colleague'], 'CLAIM_ACCOUNT_MISMATCH'],
    ['different issue author', inbox, ['operator', issue(['help wanted'], { author: { login: 'outsider' } })], 'CLAIM_AUTHOR_CHANGED'],
    ['closed issue', inbox, ['operator', issue(['help wanted'], { author: { login: 'operator' }, state: 'CLOSED' })], 'ISSUE_IN_FLIGHT'],
  ])('rejects an inbox claim for a %s before any write', async (_label, expectedGithubIssue, answers, code) => {
    for (const answer of answers) execGh.mockResolvedValueOnce(answer);
    await expect(prepareAppIssueClaim(APP, '42', 'github', { includePreflight: true, expectedGithubIssue })).rejects.toMatchObject({ code });
    expect(execGh).toHaveBeenCalledTimes(answers.length);
    expect(execGh.mock.calls.every(([args]) => !args.includes('edit'))).toBe(true);
  });

  it.each([false, true])('keeps release promotion evidence distinct from active issue coverage for an inbox claim (live: %j)', async live => {
    const message = live ? 'fix: remaining scope (#42)' : 'chore: prepare release';
    const currentCommit = { oid: 'a'.repeat(40), messageHeadline: message };
    execGh.mockResolvedValueOnce('operator')
      .mockResolvedValueOnce(issue([], { author: { login: 'operator' } }))
      .mockResolvedValueOnce(prs({
        number: 23, baseRefName: 'release', headRefName: 'candidate/release', body: '',
        commits: [{ oid: 'b'.repeat(40), messageHeadline: 'test: already shipped slice (#42)' }, currentCommit],
      }))
      .mockResolvedValueOnce(JSON.stringify([{ total_commits: 1, commits: [{ sha: currentCommit.oid, commit: { message } }] }]));
    const claim = prepareAppIssueClaim(APP, '42', 'github', { readOnly: true, expectedGithubIssue: inbox, inboxEnv: { GH_TOKEN: 'bound-test-token' } });
    if (live) await expect(claim).rejects.toMatchObject({ code: 'ISSUE_IN_FLIGHT' });
    else await expect(claim).resolves.toEqual({ epic: false });
    expect(execGh.mock.calls.some(([args]) => args[1] === 'edit')).toBe(false);
  });

  it('removes only invitations present on GitHub after verifying eligibility', async () => {
    execGh.mockResolvedValueOnce(issue([{ name: 'Help Wanted' }, { name: 'good first issue' }, { name: 'bug' }]))
      .mockResolvedValueOnce(prs()).mockResolvedValueOnce('').mockResolvedValueOnce(issue([{ name: 'bug' }]));
    await prepareAppIssueClaim(APP, '42', 'github');
    expect(execGh.mock.calls.map(([args]) => args)).toEqual([
      ['issue', 'view', '42', '--repo', 'github.com/acme/widget', '--json', 'labels,assignees,state,title,body,url,author'],
      expect.arrayContaining(['api', 'graphql', '--paginate', '--slurp', '-F', 'owner=acme', 'repo=widget', '--hostname', 'github.com']),
      ['issue', 'edit', '42', '--repo', 'github.com/acme/widget', '--remove-label', 'Help Wanted', '--remove-label', 'good first issue'],
      ['issue', 'view', '42', '--repo', 'github.com/acme/widget', '--json', 'labels,assignees,state,title,body,url,author'],
    ]);
  });

  it.each([
    { labels: ['in-progress'] },
    { state: 'CLOSED' },
  ])('refuses an existing claim before changing invitations: %j', async extra => {
    execGh.mockResolvedValue(issue(['help wanted'], extra));
    await expect(prepareAppIssueClaim(APP, '42', 'github')).rejects.toMatchObject({ status: 409, code: 'ISSUE_IN_FLIGHT' });
    expect(execGh).toHaveBeenCalledTimes(1);
  });

  it('accepts assignment to the pinned GitHub account and rechecks it after retiring invitations', async () => {
    resolveForgeForRepoMock.mockResolvedValue({ cli: 'gh', env: { GH_TOKEN: 'worker-token' }, account: 'worker' });
    const assigned = { assignees: [{ login: 'Worker' }] };
    execGh.mockResolvedValueOnce(issue(['help wanted'], assigned)).mockResolvedValueOnce('worker\n')
      .mockResolvedValueOnce(prs()).mockResolvedValueOnce('').mockResolvedValueOnce(issue([], assigned));

    await expect(prepareAppIssueClaim({ ...APP, forgeAccount: 'worker' }, '42', 'github')).resolves.toEqual({ epic: false });
    expect(execGh).toHaveBeenCalledTimes(5);
    expect(execGh).toHaveBeenNthCalledWith(2, ['api', 'user', '--hostname', 'github.com', '--jq', '.login'],
      undefined, { cwd: '/repo', env: { GH_TOKEN: 'worker-token' } });
    expect(execGh).toHaveBeenNthCalledWith(4, expect.arrayContaining(['edit', '--remove-label', 'help wanted']),
      undefined, expect.anything());
  });

  it.each([
    ['worker', 409, 'ISSUE_IN_FLIGHT'],
    ['', 502, 'CLAIM_STATE_UNAVAILABLE'],
  ])('withholds a mixed assignment or an unverified account (%j)', async (login, status, code) => {
    execGh.mockResolvedValueOnce(issue(['help wanted'], { assignees: [{ login: 'worker' }, { login: 'other' }] }))
      .mockResolvedValueOnce(login);
    await expect(prepareAppIssueClaim(APP, '42', 'github')).rejects.toMatchObject({ status, code });
    expect(execGh).toHaveBeenCalledTimes(2);
  });

  it('accepts assignment to the authenticated GitLab account', async () => {
    useGitlabOrigin();
    execGlab.mockResolvedValueOnce(issue([], { state: 'opened', assignees: [{ username: 'worker' }] }))
      .mockResolvedValueOnce('{"username":"worker"}').mockResolvedValueOnce('[]');
    await expect(prepareAppIssueClaim(APP, '42', 'gitlab')).resolves.toEqual({ epic: false });
    expect(execGlab).toHaveBeenNthCalledWith(2, ['api', 'user'], '/repo', undefined, { rejectOnError: true });
  });

  it.each([
    { headRefName: 'interactive', body: 'Closes #42', commits: [] },
    { headRefName: 'interactive', body: 'Fixes #42', commits: [] },
    { headRefName: 'interactive', body: 'Fixes: #42', commits: [] },
    { headRefName: 'interactive', body: '', commits: [{ messageHeadline: 'fix: work [issue-42]' }] },
    { headRefName: 'interactive', body: '', commits: [{ messageHeadline: 'fix: work (#42)' }] },
    { headRefName: 'next/issue-42', body: '', commits: [] },
  ])('refuses PR-backed work without an assignee: %j', async pr => {
    execGh.mockResolvedValueOnce(issue(['help wanted'])).mockResolvedValueOnce(prs(pr));
    await expect(prepareAppIssueClaim(APP, '42', 'github')).rejects.toMatchObject({ status: 409, code: 'ISSUE_IN_FLIGHT' });
    expect(execGh.mock.calls.some(([args]) => args[1] === 'edit')).toBe(false);
  });

  it('does not mutate an eligible issue without contributor labels', async () => {
    execGh.mockResolvedValueOnce(issue()).mockResolvedValueOnce(prs({ headRefName: 'feature', body: 'Refs #42; Closes #420', commits: [] }));
    await expect(prepareAppIssueClaim(APP, '42', 'github')).resolves.toEqual({ epic: false });
    expect(execGh).toHaveBeenCalledTimes(2);
  });

  // An epic ships a child under the child's branch, so its claim must not get
  // a server-provisioned checkout for the epic's own number (#15517).
  it('reports an epic so its claim keeps the agent-cut checkout', async () => {
    execGh.mockResolvedValueOnce(issue([{ name: 'Epic' }, { name: 'help wanted' }])).mockResolvedValueOnce(prs())
      .mockResolvedValueOnce('').mockResolvedValueOnce(issue([{ name: 'Epic' }]));
    await expect(prepareAppIssueClaim(APP, '42', 'github')).resolves.toEqual({ epic: true });
  });

  it('uses GitLab and preserves unrelated labels', async () => {
    useGitlabOrigin();
    execGlab.mockResolvedValueOnce(issue(['help wanted', 'bug'], { state: 'opened' }))
      .mockResolvedValueOnce('[]').mockResolvedValueOnce('').mockResolvedValueOnce(issue(['bug'], { state: 'opened' }));
    await prepareAppIssueClaim(APP, '42', 'gitlab');
    expect(execGlab).toHaveBeenNthCalledWith(3, ['issue', 'update', '42', '--unlabel', 'help wanted'], '/repo', undefined, { rejectOnError: true });
    expect(execGh).not.toHaveBeenCalled();
  });

  it.each([
    { source_branch: 'claim/issue-42', description: '' },
    { source_branch: 'interactive', description: 'Closes: #42' },
  ])('refuses GitLab MR-backed work before mutation: %j', async mr => {
    useGitlabOrigin();
    execGlab.mockResolvedValueOnce(issue(['help wanted'], { state: 'opened' })).mockResolvedValueOnce(JSON.stringify([mr]));
    await expect(prepareAppIssueClaim(APP, '42', 'gitlab')).rejects.toMatchObject({ status: 409, code: 'ISSUE_IN_FLIGHT' });
    expect(execGlab.mock.calls.some(([args]) => args[1] === 'update')).toBe(false);
  });

  it('reads all commits on large PRs and finds issue references beyond the first page', async () => {
    const pr = { number: 23, headRefName: 'large-change', body: '', commits: Array.from({ length: 100 }, () => ({ messageHeadline: 'other work' })) };
    const firstPage = pr.commits.map((_, index) => ({ sha: (index + 1).toString(16).padStart(40, '0'), commit: { message: 'other work' } }));
    execGh.mockResolvedValueOnce(issue()).mockResolvedValueOnce(prs(pr))
      .mockResolvedValueOnce(JSON.stringify([
        { total_commits: 101, commits: firstPage },
        { total_commits: 101, commits: [{ sha: 'f'.repeat(40), commit: { message: 'fix: remaining work (#42)' } }] },
      ]));
    await expect(prepareAppIssueClaim(APP, '42', 'github')).rejects.toMatchObject({ code: 'ISSUE_IN_FLIGHT' });
    expect(execGh).toHaveBeenLastCalledWith(
      ['api', '--hostname', 'github.com', '--paginate', '--slurp', `repos/acme/widget/compare/${'c'.repeat(40)}...${'b'.repeat(40)}?per_page=100`],
      undefined, expect.any(Object),
    );
  });

  it.each([{ commits: [] }, { commits: [{ sha: '2'.repeat(40), commit: { message: 'chore: prepare release' } }] }])(
    'allows remaining issue scope while a release promotes commits already on the default branch: %j', async ({ commits }) => {
      execGh.mockResolvedValueOnce(issue()).mockResolvedValueOnce(prs({
        number: 23, baseRefName: 'release', headRefName: 'candidate/release', body: '',
        commits: [{ messageHeadline: 'test: shipped first slice (#42)' }],
      })).mockResolvedValueOnce(JSON.stringify([{ total_commits: commits.length, commits }]));
      await expect(prepareAppIssueClaim(APP, '42', 'github')).resolves.toEqual({ epic: false });
      expect(execGh).toHaveBeenLastCalledWith(
        ['api', '--hostname', 'github.com', '--paginate', '--slurp', `repos/acme/widget/compare/${'a'.repeat(40)}...${'b'.repeat(40)}?per_page=100`],
        undefined, expect.any(Object),
      );
    }
  );

  it('does not claim inherited target-branch fixes absent from the default branch', async () => {
    execGh.mockResolvedValueOnce(issue()).mockResolvedValueOnce(prs({
      number: 23, baseRefName: 'release', headRefName: 'feature/release-fix', body: '',
      commits: [{ oid: '2'.repeat(40), messageHeadline: 'fix: current change (#43)' }],
    })).mockResolvedValueOnce(JSON.stringify([{ total_commits: 2, commits: [
      { sha: '1'.repeat(40), commit: { message: 'fix: earlier target-branch change (#42)' } },
      { sha: '2'.repeat(40), commit: { message: 'fix: current change (#43)' } },
    ] }]));
    await expect(prepareAppIssueClaim(APP, '42', 'github')).resolves.toEqual({ epic: false });
  });

  it.each([42, 43])('filters a large promotion to its unpublished commits beyond commit 250 (issue %i)', async number => {
    const commits = Array.from({ length: 300 }, (_, index) => ({
      oid: (index + 1).toString(16).padStart(40, '0'), messageHeadline: 'test: shipped slice (#42)',
    }));
    const unpublished = { sha: 'f'.repeat(40), commit: { message: 'fix: outstanding work (#43)' } };
    execGh.mockResolvedValueOnce(issue()).mockResolvedValueOnce(prs({
      number: 23, baseRefName: 'release', headRefName: 'candidate/release', body: '', commits: commits.slice(0, 100),
    })).mockResolvedValueOnce(JSON.stringify([
      ...[0, 100, 200].map(start => ({ total_commits: 301, commits: commits.slice(start, start + 100)
        .map(commit => ({ sha: commit.oid, commit: { message: commit.messageHeadline } })) })),
      { total_commits: 301, commits: [unpublished] },
    ])).mockResolvedValueOnce(JSON.stringify([{ total_commits: 1, commits: [unpublished] }]));
    const claim = prepareAppIssueClaim(APP, String(number), 'github');
    if (number === 42) await expect(claim).resolves.toEqual({ epic: false });
    else await expect(claim).rejects.toMatchObject({ status: 409, code: 'ISSUE_IN_FLIGHT' });
    expect(execGh.mock.calls[2][0]).toContain(`repos/acme/widget/compare/${'c'.repeat(40)}...${'b'.repeat(40)}?per_page=100`);
    expect(execGh.mock.calls[3][0]).toContain(`repos/acme/widget/compare/${'a'.repeat(40)}...${'b'.repeat(40)}?per_page=100`);
  });

  it('withholds a claim when expanded PR evidence ends before its reported commit count', async () => {
    const commits = Array.from({ length: 250 }, (_, index) => ({
      sha: (index + 1).toString(16).padStart(40, '0'), commit: { message: 'other work' },
    }));
    execGh.mockResolvedValueOnce(issue()).mockResolvedValueOnce(prs({
      headRefName: 'large-change', body: '', commits: commits.slice(0, 100).map(commit => ({ messageHeadline: commit.commit.message })),
    })).mockResolvedValueOnce(JSON.stringify([{ total_commits: 301, commits }]));
    await expect(prepareAppIssueClaim(APP, '42', 'github')).rejects.toMatchObject({ status: 502, code: 'CLAIM_PRS_UNAVAILABLE' });
  });

  it.each([
    { headRefName: 'candidate/release', body: '', message: 'fix: outstanding work (#42)' },
    { headRefName: 'claim/issue-42', body: '', message: 'chore: prepare release' },
    { headRefName: 'candidate/release', body: 'Closes #42', message: 'chore: prepare release' },
  ])('preserves live non-default PR ownership: %j', async ({ message, ...pr }) => {
    execGh.mockResolvedValueOnce(issue(['help wanted'])).mockResolvedValueOnce(prs({
      number: 23, baseRefName: 'release', commits: [{ oid: '1'.repeat(40), messageHeadline: message }], ...pr,
    })).mockResolvedValueOnce(JSON.stringify([{ total_commits: 1, commits: [{ sha: '1'.repeat(40), commit: { message } }] }]));
    await expect(prepareAppIssueClaim(APP, '42', 'github')).rejects.toMatchObject({ status: 409, code: 'ISSUE_IN_FLIGHT' });
    expect(execGh.mock.calls.some(([args]) => args[1] === 'edit')).toBe(false);
  });

  it.each([
    null,
    [],
    [{ total_commits: 2, commits: [{ commit: { message: 'chore: prepare release' } }] }],
    [{ total_commits: 1, commits: [{}] }],
  ].map(pages => ({ pages })))('withholds claims when default-branch comparison is unavailable or incomplete: %j', async ({ pages }) => {
    execGh.mockResolvedValueOnce(issue(['help wanted'])).mockResolvedValueOnce(prs({
      number: 23, baseRefName: 'release', headRefName: 'candidate/release', body: '', commits: [],
    })).mockResolvedValueOnce(JSON.stringify(pages));
    await expect(prepareAppIssueClaim(APP, '42', 'github')).rejects.toMatchObject({ status: 502, code: 'CLAIM_PRS_UNAVAILABLE' });
    expect(execGh.mock.calls.some(([args]) => args[1] === 'edit')).toBe(false);
  });

  it('rejects unreadable state, failed edits, and labels that remain after an edit', async () => {
    execGh.mockResolvedValueOnce('{}');
    await expect(prepareAppIssueClaim(APP, '42', 'github')).rejects.toThrow('Could not read issue labels');
    execGh.mockResolvedValueOnce(issue()).mockResolvedValueOnce('{}');
    await expect(prepareAppIssueClaim(APP, '42', 'github')).rejects.toThrow('Could not read complete open PR');
    execGh.mockResolvedValueOnce(issue(['help wanted'])).mockResolvedValueOnce(prs()).mockRejectedValueOnce(new Error('offline'));
    await expect(prepareAppIssueClaim(APP, '42', 'github')).rejects.toThrow('offline');
    execGh.mockResolvedValueOnce(issue(['help wanted'])).mockResolvedValueOnce(prs()).mockResolvedValueOnce('').mockResolvedValueOnce(issue(['help wanted']));
    await expect(prepareAppIssueClaim(APP, '42', 'github')).rejects.toThrow('Contributor labels remain');
  });

  it('passes cwd and repo forge auth env when claiming on GitHub', async () => {
    resolveForgeForRepoMock.mockResolvedValue({ cli: 'gh', env: { ...process.env, GH_TOKEN: 'other-user-token' }, account: 'other-user' });
    execGh.mockResolvedValueOnce(issue()).mockResolvedValueOnce(prs());
    await prepareAppIssueClaim({ ...APP, forgeAccount: 'other-user' }, '42', 'github');
    expect(resolveForgeForRepoMock).toHaveBeenCalledWith('/repo', { forgeAccount: 'other-user' });
    expect(execGh).toHaveBeenCalledWith(
      ['issue', 'view', '42', '--repo', 'github.com/acme/widget', '--json', 'labels,assignees,state,title,body,url,author'], undefined,
      expect.objectContaining({ cwd: '/repo', env: expect.objectContaining({ GH_TOKEN: 'other-user-token' }) }),
    );
  });

  it('collects authoritative issue context, forge identity, comment clearance and empty timeline when includePreflight is set', async () => {
    execGh
      .mockResolvedValueOnce(issue([], {
        title: 'Fix widget crash',
        body: 'Full body from GitHub',
        url: 'https://github.com/acme/widget/issues/42',
        author: { login: 'Alice' },
      }))
      .mockResolvedValueOnce(prs())
      .mockResolvedValueOnce('alice\n')
      // Comments: only self + bot comments => commentsClear: true
      .mockResolvedValueOnce(JSON.stringify([[
        { user: { login: 'alice', type: 'User' }, body: 'my note' },
        { user: { login: 'dependabot[bot]', type: 'Bot' }, body: 'bot note' },
      ]]))
      // Timeline: no cross-referenced items => linkedWorkClear: true
      .mockResolvedValueOnce(JSON.stringify([[{ event: 'labeled' }]]));

    const result = await prepareAppIssueClaim(APP, '42', 'github', { includePreflight: true });
    expect(result).toEqual({
      epic: false,
      issueContext: {
        number: 42,
        title: 'Fix widget crash',
        body: 'Full body from GitHub',
        url: 'https://github.com/acme/widget/issues/42',
      },
      dispatchHints: { model: null, effort: null },
      issueAuthor: 'alice',
      forgeContext: { repo: 'acme/widget', host: 'github.com', me: 'alice' },
      commentsClear: true,
      linkedWorkClear: true,
      linkedItems: [],
    });
  });

  it('takes authoritative model labels and body effort hints without granting body-suggested permission', async () => {
    const body = 'Suggested labels: in-progress, admin, effort:low\n\n<!-- portos-dispatch:v1 -->\nmodel:ultra\neffort:high\n<!-- /portos-dispatch:v1 -->';
    execGh
      .mockResolvedValueOnce(issue(['model:light'], { title: 'Fix widget', body, author: { login: 'alice' } }))
      .mockResolvedValueOnce(prs())
      .mockResolvedValueOnce('alice\n')
      .mockResolvedValueOnce(JSON.stringify([[]]))
      .mockResolvedValueOnce(JSON.stringify([[]]));
    const result = await prepareAppIssueClaim(APP, '42', 'github', { includePreflight: true });
    expect(result.dispatchHints).toEqual({ model: 'light', effort: 'high' });
    expect(result.epic).toBe(false);
    expect(execGh.mock.calls.some(([args]) => args[0] === 'issue' && args[1] === 'edit')).toBe(false);
  });

  it('fails closed on third-party human comments and returns structured cross-referenced items', async () => {
    execGh
      .mockResolvedValueOnce(issue([], { title: 'Fix crash', body: 'Details', author: { login: 'alice' } }))
      .mockResolvedValueOnce(prs())
      .mockResolvedValueOnce('alice\n')
      .mockResolvedValueOnce(JSON.stringify([[
        { user: { login: 'contributor', type: 'User' }, body: 'Taking this!' },
      ]]))
      .mockResolvedValueOnce(JSON.stringify([[
        {
          event: 'cross-referenced',
          source: {
            issue: {
              number: 99,
              state: 'open',
              repository: { full_name: 'acme/widget' },
              user: { login: 'bob' },
              pull_request: { merged_at: null },
            },
          },
        },
      ]]))
      .mockRejectedValueOnce(new Error('PR metadata unavailable'));

    const result = await prepareAppIssueClaim(APP, '42', 'github', { includePreflight: true });
    expect(result.commentsClear).toBe(false);
    expect(result.linkedWorkClear).toBe(false);
    expect(result.linkedItems).toEqual([
      { number: 99, state: 'open', repo: 'acme/widget', author: 'bob', isPullRequest: true, merged: false,
        closingIssueMatch: null, claimHeadMatch: null },
    ]);
  });

  it.each([
    ['incidental reference', 'acme/widget', 'claim/issue-41', [[['acme/widget', 41]]], false, false],
    ['closing reference on a later page', 'acme/widget', 'fix/widget', [[['acme/widget', 41]], [['Acme/Widget', 42]]], true, false],
    ['claim head', 'acme/widget', 'cos/claim-issue/issue-42/agent-a', [[]], false, true],
    ['same number in another repository', 'acme/other', 'claim/issue-42', [[['acme/other', 42]]], false, false],
    ['cross-repository closing reference', 'acme/other', 'claim/issue-42', [[['acme/widget', 42]]], true, false],
    ['missing repository', null, 'claim/issue-42', [[]], null, null],
    ['missing closing refs', 'acme/widget', 'fix/widget', [null], null, false],
    ['unreadable PR', 'acme/widget', null, null, null, null],
    // The remote still says acme/widget; GitHub answers with the repository's new name.
    ['renamed repository', 'acme/gadget', 'claim/issue-42', [[['acme/gadget', 42]]], true, true, 'acme/gadget'],
    ['unnamed issue repository', 'acme/widget', 'claim/issue-42', [[['acme/widget', 42]]], null, null, null],
  ])('scopes linked PR intent in preflight: %s', async (_case, repo, headRefName, closingPages, closingIssueMatch, claimHeadMatch, issueNow = 'acme/widget') => {
    execGh
      .mockResolvedValueOnce(issue())
      .mockResolvedValueOnce(prs())
      .mockResolvedValueOnce('alice\n')
      .mockResolvedValueOnce('[[]]')
      .mockResolvedValueOnce(JSON.stringify([[{ event: 'cross-referenced', source: { issue: {
        number: 99, state: 'open', repository: repo ? { full_name: repo } : undefined,
        user: { login: 'alice' }, pull_request: {}, body: 'Untrusted text',
      } } }]]));
    if (repo && headRefName === null) {
      execGh.mockRejectedValueOnce(new Error('rate limited'));
    } else if (repo) {
      const pages = closingPages.map((closing, index) => {
        const closingIssuesReferences = closing && {
          nodes: closing.map(([nameWithOwner, number]) => ({ number, repository: { nameWithOwner } })),
          pageInfo: { hasNextPage: index < closingPages.length - 1 },
        };
        return { data: { issueRepository: { nameWithOwner: issueNow },
          repository: { nameWithOwner: repo, pullRequest: { headRefName, closingIssuesReferences } } } };
      });
      execGh.mockResolvedValueOnce(JSON.stringify(pages));
    }
    const result = await prepareAppIssueClaim(APP, '42', 'github', { includePreflight: true });
    expect(result.linkedWorkClear).toBe(false);
    expect(result.linkedItems).toEqual([{
      number: 99, state: 'open', repo, author: 'alice', isPullRequest: true, merged: false,
      closingIssueMatch, claimHeadMatch,
    }]);
    const detailCall = execGh.mock.calls[5]?.[0];
    if (repo) {
      expect(detailCall).toEqual(expect.arrayContaining(['--hostname', 'github.com', 'graphql', 'number=99', `repo=${repo.split('/')[1]}`]));
    } else {
      expect(detailCall).toBeUndefined();
    }
  });

  it('fails closed when comment or timeline preflight lookups fail', async () => {
    execGh
      .mockResolvedValueOnce(issue([], { title: 'Fix crash', body: 'Details' }))
      .mockResolvedValueOnce(prs())
      .mockResolvedValueOnce('alice\n')
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockRejectedValueOnce(new Error('timeout'));

    const result = await prepareAppIssueClaim(APP, '42', 'github', { includePreflight: true });
    expect(result.commentsClear).toBe(false);
    expect(result.linkedWorkClear).toBe(false);
    expect(result.linkedItems).toBeNull();
  });
});

describe('releaseAppIssueClaim', () => {
  const inbox = {
    inboxIssue: { host: 'github.com', repo: 'acme/widget', number: 42 },
    inboxLogin: 'operator',
    inboxEnv: { GH_TOKEN: 'bound-test-token' },
  };

  it('does not touch markers after the managed app changes origin', async () => {
    getOriginInfo.mockResolvedValue({ isGithub: true, host: 'github.com', fullName: 'acme/replacement' });
    readOriginRemoteUrl.mockResolvedValue('git@github.com:acme/replacement.git');
    await expect(releaseAppIssueClaim(APP, '42', inbox)).resolves.toMatchObject({ released: false });
    expect(execGh).not.toHaveBeenCalled();
  });

  it('does not release a different account’s markers', async () => {
    execGh.mockResolvedValueOnce(JSON.stringify({ state: 'OPEN', labels: ['in-progress'], assignees: [{ login: 'different' }] }))
      .mockResolvedValueOnce('different');
    await expect(releaseAppIssueClaim(APP, '42', inbox)).resolves.toEqual({ released: false, reason: 'inbox-account-mismatch' });
    expect(execGh).toHaveBeenCalledTimes(2);
    expect(execGh.mock.calls.every(([args, , { env }]) => args[1] !== 'edit' && env.GH_TOKEN === 'bound-test-token')).toBe(true);
  });

  it('removes @me and in-progress when self is the sole assignee on an open GitHub issue', async () => {
    execGh
      .mockResolvedValueOnce(JSON.stringify({ state: 'OPEN', assignees: [{ login: 'Alice' }], labels: [{ name: 'in-progress' }, { name: 'bug' }] }))
      .mockResolvedValueOnce('alice\n')
      .mockResolvedValueOnce('');
    await expect(releaseAppIssueClaim(APP, '42')).resolves.toEqual({ released: true });
    expect(execGh).toHaveBeenLastCalledWith(
      ['issue', 'edit', '42', '--repo', 'github.com/acme/widget', '--remove-assignee', '@me', '--remove-label', 'in-progress'],
      undefined,
      expect.any(Object),
    );
  });

  it('refuses to release markers when assigned to another user (volunteer handoff)', async () => {
    execGh
      .mockResolvedValueOnce(JSON.stringify({ state: 'OPEN', assignees: [{ login: 'volunteer' }], labels: [{ name: 'in-progress' }] }))
      .mockResolvedValueOnce('alice\n');
    await expect(releaseAppIssueClaim(APP, '42')).resolves.toEqual({ released: false, reason: 'assigned-to-other' });
    expect(execGh).toHaveBeenCalledTimes(2);
  });

  it('does not touch a closed issue', async () => {
    execGh
      .mockResolvedValueOnce(JSON.stringify({ state: 'CLOSED', assignees: [{ login: 'alice' }], labels: [{ name: 'in-progress' }] }))
      .mockResolvedValueOnce('alice\n');
    await expect(releaseAppIssueClaim(APP, '42')).resolves.toEqual({ released: false, reason: 'not-open' });
    expect(execGh).toHaveBeenCalledTimes(2);
  });
});

// #7687 — the exec half every forge filer needs: probe, create labels, create
// the issue, and scrub the title/body by construction so no caller can forget.
describe('fileForgeIssue', () => {
  const LABELS = [{ name: 'plan', color: '0E8A16', description: 'Claimable backlog item' }];

  it('creates every label before the issue, then returns its parsed number/url', async () => {
    execGh.mockResolvedValueOnce('').mockResolvedValueOnce('https://github.com/acme/widget/issues/9\n');
    const result = await fileForgeIssue({ cli: 'gh', repo: 'github.com/acme/widget', title: 'T', body: 'B', labels: LABELS });

    expect(result).toEqual({ ok: true, number: 9, url: 'https://github.com/acme/widget/issues/9' });
    expect(execGh.mock.calls[0][0]).toEqual(['label', 'create', 'plan', '--repo', 'github.com/acme/widget', '--color', '0E8A16', '--description', 'Claimable backlog item']);
    expect(execGh.mock.calls[1][0]).toEqual(['issue', 'create', '--repo', 'github.com/acme/widget', '--title', 'T', '--body', 'B', '--label', 'plan']);
  });

  it('tolerates a label that already exists', async () => {
    execGh.mockRejectedValueOnce(new Error('label with this name already exists'))
      .mockResolvedValueOnce('https://github.com/acme/widget/issues/9');
    const result = await fileForgeIssue({ cli: 'gh', title: 'T', body: 'B', labels: LABELS });
    expect(result.ok).toBe(true);
  });

  it('aborts on a real label-create failure without attempting the issue create', async () => {
    execGh.mockRejectedValueOnce(new Error('HTTP 403: Resource not accessible'));
    const result = await fileForgeIssue({ cli: 'gh', title: 'T', body: 'B', labels: LABELS });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('HTTP 403') });
    expect(execGh).toHaveBeenCalledTimes(1);
  });

  it('reports a bounded error on a failed create rather than claiming success', async () => {
    execGh.mockResolvedValueOnce('').mockRejectedValueOnce(new Error('GraphQL: Resource not accessible'));
    const result = await fileForgeIssue({ cli: 'gh', title: 'T', body: 'B', labels: LABELS });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Resource not accessible') });
  });

  it('probes reachability first when a hostname is given, before any label or issue call', async () => {
    ensureForgeReachableMock.mockResolvedValue({ ok: false, status: 'unauthenticated', remedy: 'run `gh auth login`' });
    const result = await fileForgeIssue({ cli: 'gh', hostname: 'github.com', title: 'T', body: 'B', labels: LABELS });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('gh auth login') });
    expect(execGh).not.toHaveBeenCalled();
  });

  it('skips the probe with no hostname — a caller that already probed', async () => {
    ensureForgeReachableMock.mockResolvedValue({ ok: false, status: 'unauthenticated' });
    execGh.mockResolvedValueOnce('').mockResolvedValueOnce('https://github.com/acme/widget/issues/1');
    const result = await fileForgeIssue({ cli: 'gh', title: 'T', body: 'B', labels: LABELS });
    expect(result.ok).toBe(true);
    expect(ensureForgeReachableMock).not.toHaveBeenCalled();
  });

  it('never probes a glab filer — ensureForgeReachable is gh-only', async () => {
    execGlab.mockResolvedValueOnce('').mockResolvedValueOnce('https://gitlab.com/group/proj/-/issues/1');
    const result = await fileForgeIssue({ cli: 'glab', hostname: 'gitlab.com', repoPath: '/repo', title: 'T', body: 'B', labels: LABELS });
    expect(result.ok).toBe(true);
    expect(ensureForgeReachableMock).not.toHaveBeenCalled();
  });

  it('creates through glab in the given repo checkout, joining labels with a comma', async () => {
    execGlab.mockResolvedValueOnce('').mockResolvedValueOnce('https://gitlab.com/group/proj/-/issues/4');
    await fileForgeIssue({ cli: 'glab', repoPath: '/repo', title: 'T', body: 'B', labels: LABELS });
    expect(execGlab).toHaveBeenNthCalledWith(2, ['issue', 'create', '--title', 'T', '--description', 'B', '--label', 'plan'], '/repo', undefined, { env: undefined, rejectOnError: true });
  });

  // #7687 — a filer that never called its own scrub is protected the same as one that did, since
  // the strip is enforced here rather than trusted to each caller's memory.
  it('strips the home-directory prefix and credential-shaped tokens from the title and body', async () => {
    const home = homedir();
    execGh.mockResolvedValueOnce('').mockResolvedValueOnce('https://github.com/acme/widget/issues/1');
    await fileForgeIssue({
      cli: 'gh', labels: LABELS,
      title: `Sync fails under ${home}/work/demo`,
      body: `Retries with ghp_${'A'.repeat(36)} and dies.\nSee ${home}/logs/sync.log.`,
    });
    const createArgs = execGh.mock.calls[1][0];
    const title = createArgs[createArgs.indexOf('--title') + 1];
    const body = createArgs[createArgs.indexOf('--body') + 1];
    expect(title).toBe('Sync fails under ~/work/demo');
    expect(title).not.toContain(home);
    expect(body).toContain('[REDACTED]');
    expect(body).not.toContain('ghp_');
    expect(body).not.toContain(home);
  });

  // #8460 — the machine-identity/PII redactor rides the same choke point, so
  // an email, IP, tailnet host or phone number a model copied from the user's
  // records never reaches a (often public) tracker, whichever filer called.
  it('redacts emails, IPs, tailnet hosts and phone numbers from the title and body', async () => {
    const leaks = ['alice@example.com', '192.0.2.10', 'host-1.example.ts.net', '+1 555 010 0000'];
    execGh.mockResolvedValueOnce('').mockResolvedValueOnce('https://github.com/acme/widget/issues/1');
    await fileForgeIssue({
      cli: 'gh', labels: LABELS,
      title: `Invite to alice@example.com bounces`,
      body: `Peer host-1.example.ts.net at 192.0.2.10 fails; call +1 555 010 0000.`,
    });
    const argv = execGh.mock.calls[1][0].join('\n');
    for (const leak of leaks) expect(argv).not.toContain(leak);
    expect(argv).toContain('Invite to <email> bounces');
  });

  it('appends a machine-generated trailer after scrubbing, so redaction cannot rewrite it', async () => {
    execGh.mockResolvedValueOnce('').mockResolvedValueOnce('https://github.com/acme/widget/issues/1');
    const trailer = '\n\n<!-- marker: release-2026-09-25 -->';
    await fileForgeIssue({ cli: 'gh', labels: LABELS, title: 'T', body: 'Due 2026-09-25.', trailer });
    const createArgs = execGh.mock.calls[1][0];
    expect(createArgs[createArgs.indexOf('--body') + 1]).toBe(`Due <phone>.${trailer}`);
  });
});

describe('probeForgeReachability', () => {
  it('is a no-op for a non-github cli or a missing hostname', async () => {
    expect(await probeForgeReachability({ cli: 'glab', hostname: 'gitlab.com', label: 'x' })).toEqual({ ok: true });
    expect(await probeForgeReachability({ cli: 'gh', hostname: null, label: 'x' })).toEqual({ ok: true });
    expect(ensureForgeReachableMock).not.toHaveBeenCalled();
  });

  it('formats an unreachable github as a refusal naming the status and remedy', async () => {
    ensureForgeReachableMock.mockResolvedValue({ ok: false, status: 'offline', remedy: 'check the network' });
    expect(await probeForgeReachability({ cli: 'gh', hostname: 'github.com', label: 'x' }))
      .toEqual({ ok: false, error: 'GitHub is not reachable (offline); check the network' });
  });
});

describe('scrubForgeIssueText', () => {
  it('passes a non-string through untouched', () => {
    expect(scrubForgeIssueText(undefined)).toBeUndefined();
    expect(scrubForgeIssueText(null)).toBeNull();
  });

  it('leaves ordinary prose and repo-relative paths untouched', () => {
    const body = 'server/services/sync.js drops job 4f2a on retry.';
    expect(scrubForgeIssueText(body)).toBe(body);
  });
});

describe('markAppIssueClaimed', () => {
  it('assigns this account and applies in-progress on GitHub', async () => {
    await markAppIssueClaimed(APP, '42');
    const calls = execGh.mock.calls.map(([args]) => args);
    expect(calls[0].slice(0, 3)).toEqual(['label', 'create', 'in-progress']);
    expect(calls.slice(1)).toEqual([
      ['issue', 'edit', '42', '--repo', 'github.com/acme/widget', '--add-assignee', '@me'],
      ['issue', 'edit', '42', '--repo', 'github.com/acme/widget', '--add-label', 'in-progress'],
    ]);
  });

  it('still applies the label when the assignment fails, then reports what is missing', async () => {
    execGh.mockResolvedValueOnce('').mockRejectedValueOnce(new Error('not a collaborator')).mockResolvedValueOnce('');
    await expect(markAppIssueClaimed(APP, '42')).rejects.toThrow('could not set assignee');
    expect(execGh).toHaveBeenLastCalledWith(['issue', 'edit', '42', '--repo', 'github.com/acme/widget', '--add-label', 'in-progress'], undefined, expect.any(Object));
  });

  it('assigns the GitLab username rather than @me', async () => {
    useGitlabOrigin();
    execGlab.mockResolvedValueOnce(JSON.stringify({ username: 'alice' })).mockResolvedValue('');
    await markAppIssueClaimed(APP, '42');
    const calls = execGlab.mock.calls.map(([args]) => args);
    expect(calls).toContainEqual(['issue', 'update', '42', '--assignee', 'alice']);
    expect(calls).toContainEqual(['issue', 'update', '42', '--label', 'in-progress']);
    expect(execGh).not.toHaveBeenCalled();
  });
});


describe('verified upstream contribution issues', () => {
  const fork = { ...APP, contributionMode: 'upstream' };
  const upstream = { role: 'upstream', forge: 'github', fullName: 'friend/widget', owner: 'friend', repo: 'widget', repoSpec: 'github.com/friend/widget', apiHost: 'github.com', host: 'github.com', webHost: 'github.com', branch: 'main' };
  beforeEach(() => resolveContribution.mockResolvedValue({ origin: { repoSpec: 'github.com/acme/widget', repositoryId: 1 }, upstream: { ...upstream, repositoryId: 2 } }));
  it('claims a pinned upstream issue using exactly one verified comment and settles it on submission', async () => {
    const listing = await listAppIssues(fork);
    expect(listing).toMatchObject({ fullName: 'friend/widget', repositoryScope: 'upstream' });
    expect(execGh.mock.calls[0][0]).toContain(upstream.repoSpec);
    execGh.mockClear();
    const issueUrl = 'https://api.github.com/repos/friend/widget/issues/42';
    const person = { id: 3, login: 'alice', type: 'User' };
    const comments = [];
    execGh.mockImplementation(async args => {
      const endpoint = args.at(-1);
      if (args[0] === 'issue' && args[1] === 'view') return JSON.stringify({ title: 'Fix', labels: [{ name: 'good first issue' }], state: 'OPEN', assignees: [] });
      if (args.includes('graphql')) return JSON.stringify([{ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'a'.repeat(40) } }, pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }]);
      if (endpoint === 'repos/friend/widget') return JSON.stringify({ full_name: 'friend/widget', id: 2, permissions: { push: false } });
      if (endpoint === 'user') return JSON.stringify(person);
      if (endpoint === 'repos/friend/widget/issues/42') return JSON.stringify({ id: 10, number: 42, html_url: 'https://github.com/friend/widget/issues/42', url: issueUrl, state: 'open', labels: [], assignees: [] });
      if (endpoint.endsWith('/comments?per_page=100')) return JSON.stringify([comments]);
      if (endpoint === 'repos/friend/widget/issues/42/comments' && args.includes('POST')) {
        const row = { id: 90, user: person, issue_url: issueUrl, body: args.find(arg => arg.startsWith('body=')).slice(5) };
        comments.push(row);
        return JSON.stringify(row);
      }
      if (endpoint === 'repos/friend/widget/issues/comments/90' && args.includes('PATCH')) {
        comments[0].body = args.find(arg => arg.startsWith('body=')).slice(5);
        return JSON.stringify(comments[0]);
      }
      throw new Error('Unexpected command');
    });
    const pin = { originRepo: 'github.com/acme/widget', upstreamRepo: upstream.repoSpec, originId: 1, upstreamId: 2, baseBranch: 'main' };
    expect(await prepareAppIssueClaim(fork, '42', 'github')).toEqual({ epic: false });
    expect(claimScreen).toHaveBeenCalledWith(expect.objectContaining({
      app: fork, target: expect.objectContaining({ fullName: 'friend/widget' }), issue: expect.objectContaining({ number: 42 }), comments: [],
    }));
    claimScreen.mockRejectedValueOnce(Object.assign(new Error('needs your review'), { status: 409, code: 'UPSTREAM_SCREEN_HELD' }));
    await expect(prepareAppIssueClaim(fork, '42', 'github')).rejects.toMatchObject({ code: 'UPSTREAM_SCREEN_HELD' });
    claimScreen.mockClear();
    await prepareAppIssueClaim(fork, '42', 'github', { readOnly: true });
    expect(claimScreen).not.toHaveBeenCalled();
    expect(issueScreen).toHaveBeenCalledWith(expect.objectContaining({ app: fork, issue: expect.objectContaining({ number: 42 }) }));
    let receipt;
    await markAppIssueClaimed(fork, '42', { expectedContributionTarget: pin, persistUpstreamReceipt: async value => { receipt = value; } });
    expect(receipt).toMatchObject({ commentId: 90, verified: true, actorId: 3, issueId: 10 });
    expect(comments[0].body).toContain('I am working on a pull request');
    await expect(prepareAppIssueClaim(fork, '42', 'github')).rejects.toMatchObject({ code: 'ISSUE_IN_FLIGHT' });
    expect(await releaseAppIssueClaim(fork, '42', { upstreamReceipt: receipt, prUrl: 'https://github.com/friend/widget/pull/55' })).toEqual({ released: true });
    expect(comments[0].body).toContain('I submitted a pull request for this issue: https://github.com/friend/widget/pull/55');
    expect(execGh.mock.calls.flatMap(([args]) => args)).not.toContain('github.com/acme/widget');
    expect(execGh.mock.calls.filter(([args]) => args.includes('POST'))).toHaveLength(1);
    expect(execGh.mock.calls.filter(([args]) => args.includes('PATCH'))).toHaveLength(1);
    expect(execGh.mock.calls.some(([args]) => args.includes('edit') || args.includes('label'))).toBe(false);
  });
  it('requires durable upstream ownership before any mutation', async () => {
    await expect(markAppIssueClaimed(fork, '42')).rejects.toThrow('durable ownership');
    expect(await releaseAppIssueClaim(fork, '42')).toEqual({ released: false, reason: 'upstream-claim-receipt-required' });
    expect(execGh).not.toHaveBeenCalled();
  });
  it('refuses a stale selected issue URL or a changed detector pin before reading the issue', async () => {
    await expect(prepareAppIssueClaim(fork, '42', 'github', {
      expectedIssueUrl: 'https://github.com/other/widget/issues/42',
    })).rejects.toMatchObject({ code: 'CONTRIBUTION_TARGET_CHANGED' });
    await expect(prepareAppIssueClaim(fork, '42', 'github', {
      expectedContributionTarget: { originRepo: 'github.com/acme/widget', upstreamRepo: 'github.com/friend/widget', originId: 1, upstreamId: 3, baseBranch: 'main' },
    })).rejects.toMatchObject({ code: 'CONTRIBUTION_TARGET_CHANGED' });
    expect(execGh).not.toHaveBeenCalled();
  });
  it('keeps origin operations separate from verified issue and filing operations through the service facade', async () => {
    expect(await resolveAppForgeTarget(fork)).toMatchObject({ target: { repoSpec: 'github.com/acme/widget' } });
    expect(resolveContribution).not.toHaveBeenCalled();
    expect(await resolveAppWorkTracker(fork)).toMatchObject({ resolved: 'github' });
    expect(await resolveTrackerFilingBlock(fork, 'repo-study')).toMatchObject({
      workTracker: 'github',
      contributionTargetAtQueue: { originId: 1, upstreamId: 2, baseBranch: 'main' },
      trackerInstructions: expect.stringContaining('--repo github.com/friend/widget'),
    });
    expect(resolveContribution).toHaveBeenCalledTimes(2);
    resolveContribution.mockRejectedValueOnce(new Error('No verified upstream'));
    await expect(resolveTrackerFilingBlock(fork, 'repo-study')).rejects.toThrow('No verified upstream');
  });
  it('does not fall back to origin if topology cannot be verified', async () => {
    resolveContribution.mockRejectedValueOnce(new Error('No verified upstream'));
    await expect(listAppIssues(fork)).rejects.toThrow('No verified upstream');
    expect(execGh).not.toHaveBeenCalled();
  });
});
