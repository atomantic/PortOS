import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

// `github.js` reaches for the data dir at module load; keep it off the real one.
vi.mock('../../lib/fileUtils.js', () => ({
  PATHS: { root: '/mock', data: '/mock/data' },
  readJSONFile: vi.fn().mockResolvedValue({ repos: {}, secrets: {} }),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  ensureDir: vi.fn().mockResolvedValue(undefined),
  // github.js builds its repository cache with createCachedStore at module load; an inert store keeps this suite off real IO.
  createCachedStore: () => ({
    load: async () => ({ repos: {}, secrets: {} }),
    save: async (data) => data,
    mutate: async (fn) => { const data = { repos: {}, secrets: {} }; return (await fn(data)) ?? data; },
    invalidateCache: () => {},
  }),
  safeJSONParse: (raw, fallback) => { try { return JSON.parse(raw); } catch { return fallback; } }
}));

vi.mock('../settings.js', () => ({
  getSettings: vi.fn().mockResolvedValue({}),
  updateSettings: vi.fn().mockResolvedValue(undefined)
}));

const spawnMock = vi.fn();
vi.mock('../../lib/childProcess.js', () => ({ spawn: (...args) => spawnMock(...args) }));

const {
  classifyGhProbe, ghRemedy, checkGhHealth, __resetGhHealthCache,
  ensureForgeReachable, findPullRequestForBranch, execGh, __resetGhCallBackoff,
  getGitHubAuthStatus
} = await import('./github.js');
const { getPinnedGitHubAuth } = await import('./ghHealth.js');

/** A fake `gh` child that emits the given outcome on the next tick. */
function fakeChild({ code = 0, stderr = '', spawnError = null } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  setImmediate(() => {
    if (stderr) child.stderr.emit('data', Buffer.from(stderr));
    if (spawnError) child.emit('error', spawnError);
    else child.emit('close', code);
  });
  return child;
}

describe('classifyGhProbe', () => {
  it('reports ok on a clean exit', () => {
    expect(classifyGhProbe({ code: 0 })).toEqual({ status: 'ok', detail: null });
  });

  it('reports not-installed only for ENOENT, and error for other spawn faults', () => {
    const enoent = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    expect(classifyGhProbe({ spawnError: enoent }).status).toBe('not-installed');

    const eacces = Object.assign(new Error('spawn gh EACCES'), { code: 'EACCES' });
    expect(classifyGhProbe({ spawnError: eacces }).status).toBe('error');
  });

  it('classifies an outbound firewall denial as unreachable, not a local error', () => {
    // Little Snitch (and any NetworkExtension content filter) denies the
    // connect() rather than refusing it, and Go reports EBADF. Reading that as
    // a local bug is exactly the misdiagnosis this mapping exists to prevent.
    const probe = classifyGhProbe({
      code: 1,
      stderr: 'Get "https://api.github.com/rate_limit": dial tcp 140.82.116.6:443: connect: bad file descriptor'
    });
    expect(probe.status).toBe('unreachable');
    expect(probe.detail).toContain('bad file descriptor');
  });

  it.each([
    ['dial tcp 140.82.116.6:443: i/o timeout', 'unreachable'],
    ['dial tcp: lookup api.github.com: no such host', 'unreachable'],
    ['connection refused', 'unreachable'],
    ['net/http: TLS handshake timeout', 'unreachable'],
    ['gh api rate_limit timed out after 10000ms', 'unreachable']
  ])('treats %j as %s', (stderr, expected) => {
    expect(classifyGhProbe({ code: 1, stderr }).status).toBe(expected);
  });

  it('classifies gh 2.9x\'s own DNS/connect-failure wrapper as unreachable, not a generic error', () => {
    // Reproduced against a real gh 2.96.0 binary probing an unresolvable
    // `--hostname` — the exact shape a misconfigured or unreachable self-hosted
    // GitHub Enterprise host produces. This text carries none of the raw Go
    // transport strings above, so it was falling into the unhelpful 'error'
    // catch-all ("gh failed for an unrecognised reason").
    const probe = classifyGhProbe({
      code: 1,
      stderr: 'error connecting to github.enterprise.example\ncheck your internet connection or https://githubstatus.com'
    });
    expect(probe.status).toBe('unreachable');
  });

  it.each([
    'You are not logged in to any GitHub hosts. To log in, run: gh auth login',
    'HTTP 401: Bad credentials (https://api.github.com/rate_limit)',
    'error: authentication required'
  ])('treats %j as not-authenticated', (stderr) => {
    expect(classifyGhProbe({ code: 1, stderr }).status).toBe('not-authenticated');
  });

  it('prefers the auth verdict when a message carries both auth and network wording', () => {
    // `gh auth status` on a blocked network prints an auth-shaped line; the
    // credential problem is the actionable one, so auth must win the tie.
    const probe = classifyGhProbe({
      code: 1,
      stderr: 'The token in GH_TOKEN is invalid. To log in, run: gh auth login (dial tcp failed)'
    });
    expect(probe.status).toBe('not-authenticated');
  });

  it('falls back to error with the exit code when stderr says nothing recognisable', () => {
    expect(classifyGhProbe({ code: 3, stderr: '' })).toEqual({
      status: 'error',
      detail: 'gh exited with code 3'
    });
  });

  it('does not collapse an unrecognised failure into ok', () => {
    expect(classifyGhProbe({ code: 1, stderr: 'something new' }).status).toBe('error');
  });

  it('treats a GHES host with rate limiting disabled as ok, not error', () => {
    // Reproduced against a real GitHub Enterprise Server host with the
    // /rate_limit endpoint turned off: `gh api rate_limit --hostname <ghes>`
    // exits 1 with this exact message even though gh authenticated and
    // reached the host fine. That proves reachability — it must not be
    // reported as "gh failed for an unrecognised reason".
    const probe = classifyGhProbe({
      code: 1,
      stderr: 'HTTP 404: Rate limiting is not enabled. (https://github.enterprise.example/api/v3/rate_limit)'
    });
    expect(probe).toEqual({ status: 'ok', detail: null });
  });
});

describe('ghRemedy', () => {
  it('names the outbound-firewall case for unreachable', () => {
    expect(ghRemedy('unreachable')).toMatch(/firewall/i);
  });

  it('gives a remedy for every non-ok status and none for ok', () => {
    for (const s of ['not-installed', 'not-authenticated', 'unreachable', 'error']) {
      expect(ghRemedy(s), s).toBeTruthy();
    }
    expect(ghRemedy('ok')).toBeNull();
  });

  it('uses plain American English without CLI commands or backticks for generic errors', () => {
    const remedy = ghRemedy('error');
    expect(remedy).toBe('Could not reach GitHub. Check your connection and try again.');
    expect(remedy).not.toMatch(/unrecognised|gh api rate_limit|`/i);
  });
});

describe('checkGhHealth', () => {
  beforeEach(() => {
    __resetGhHealthCache();
    spawnMock.mockReset();
  });

  afterEach(() => {
    __resetGhHealthCache();
  });

  it('probes the quota-free rate_limit endpoint', async () => {
    spawnMock.mockImplementation(() => fakeChild({ code: 0 }));
    const health = await checkGhHealth();
    expect(spawnMock).toHaveBeenCalledWith('gh', ['api', 'rate_limit'], expect.any(Object));
    expect(health.ok).toBe(true);
    expect(health.status).toBe('ok');
    expect(health.remedy).toBeNull();
  });

  it('surfaces a blocked connection as unreachable with a remedy', async () => {
    spawnMock.mockImplementation(() => fakeChild({
      code: 1,
      stderr: 'dial tcp 140.82.116.6:443: connect: bad file descriptor'
    }));
    const health = await checkGhHealth();
    expect(health.ok).toBe(false);
    expect(health.status).toBe('unreachable');
    expect(health.remedy).toMatch(/firewall/i);
    expect(health.checkedAt).toBeTruthy();
  });

  it('memoizes so a polled health endpoint does not spawn gh every request', async () => {
    spawnMock.mockImplementation(() => fakeChild({ code: 0 }));
    await checkGhHealth();
    await checkGhHealth();
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('re-probes when forced', async () => {
    spawnMock.mockImplementation(() => fakeChild({ code: 0 }));
    await checkGhHealth();
    await checkGhHealth({ force: true });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('resolves rather than rejecting when gh is missing, so callers need no catch', async () => {
    spawnMock.mockImplementation(() => fakeChild({
      spawnError: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })
    }));
    await expect(checkGhHealth()).resolves.toMatchObject({ status: 'not-installed', ok: false });
  });

  it('kills and reports a probe that never returns', async () => {
    vi.useFakeTimers();
    const hung = new EventEmitter();
    hung.stdout = new EventEmitter();
    hung.stderr = new EventEmitter();
    hung.kill = vi.fn();
    spawnMock.mockImplementation(() => hung);

    const pending = checkGhHealth({ timeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(5000);
    const health = await pending;

    expect(hung.kill).toHaveBeenCalledWith('SIGKILL');
    expect(health.status).toBe('unreachable');
    vi.useRealTimers();
  });
});

/**
 * The two helpers the #3358 sweep hangs off: a job-level gate that logs once and
 * a PR lookup with THREE answers instead of two.
 */
describe('ensureForgeReachable (#3358)', () => {
  beforeEach(() => { __resetGhHealthCache(); spawnMock.mockReset(); });

  it('passes silently when the probe is ok', async () => {
    spawnMock.mockImplementation(() => fakeChild({ code: 0 }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(ensureForgeReachable('some-job')).resolves.toMatchObject({ ok: true, status: 'ok' });
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it('logs exactly one line naming the job and the probe status when it is not', async () => {
    spawnMock.mockImplementation(() => fakeChild({ code: 1, stderr: 'dial tcp: lookup api.github.com' }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const health = await ensureForgeReachable('merge-queue');
    expect(health.ok).toBe(false);
    expect(err).toHaveBeenCalledTimes(1);
    expect(err.mock.calls[0][0]).toContain('merge-queue');
    expect(err.mock.calls[0][0]).toContain('unreachable');
    err.mockRestore();
  });
});

/**
 * `gh api rate_limit` is free and exits 0 with the quota exhausted, so the probe
 * alone reads `ok` during an active execGh quota window (#24301).
 */
describe('checkGhHealth during an active GitHub quota window (#24301)', () => {
  beforeEach(() => { __resetGhHealthCache(); __resetGhCallBackoff(); spawnMock.mockReset(); });
  afterEach(() => { __resetGhCallBackoff(); vi.restoreAllMocks(); });

  /** Arm a quota window the way GitHub does for a secondary limit: a 429 with Retry-After. */
  async function armQuotaWindow(env) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    spawnMock.mockReturnValueOnce(child);
    const attempt = execGh(['api', 'repos/o/r', '--include'], 5000, { env });
    child.stdout.emit('data', Buffer.from('HTTP/2.0 429 Too Many Requests\r\nRetry-After: 120\r\n\r\n{}'));
    child.stderr.emit('data', Buffer.from('HTTP 429'));
    child.emit('close', 1);
    await expect(attempt).rejects.toMatchObject({ code: 'GITHUB_QUOTA_WAIT' });
    spawnMock.mockClear();
  }

  it('reports rate-limited without spawning gh, and does not cache the verdict', async () => {
    const env = { GH_TOKEN: 'fixture-quota-token' };
    await armQuotaWindow(env);
    const health = await checkGhHealth({ env });
    expect(health).toMatchObject({ ok: false, status: 'rate-limited' });
    expect(health.detail).toMatch(/Waiting for GitHub quota/);
    expect(health.remedy).toBe(ghRemedy('rate-limited'));
    expect(spawnMock).not.toHaveBeenCalled();

    // Once the window clears, the very next probe runs for real (no stale cached verdict).
    __resetGhCallBackoff();
    spawnMock.mockImplementation(() => fakeChild({ code: 0 }));
    await expect(checkGhHealth({ env })).resolves.toMatchObject({ ok: true, status: 'ok' });
  });

  it('reports auth as rate-limited with the unchanged retry deadline without spawning or extending a wait', async () => {
    const env = { GH_TOKEN: 'fixture-quota-token' };
    await armQuotaWindow(env);
    const first = await getGitHubAuthStatus({ env });
    expect(first).toMatchObject({ authenticated: false, status: 'rate-limited', remedy: ghRemedy('rate-limited'), retryAt: expect.any(Number) });
    expect(first.retryAt).toBeGreaterThan(Date.now());
    expect(await getGitHubAuthStatus({ env })).toEqual(first);
    expect(spawnMock).not.toHaveBeenCalled();

    vi.spyOn(Date, 'now').mockReturnValue(first.retryAt + 1);
    spawnMock.mockImplementation(() => {
      const child = fakeChild({ code: 0 });
      queueMicrotask(() => child.stdout.emit('data', Buffer.from('fixture-login')));
      return child;
    });
    await expect(getGitHubAuthStatus({ env })).resolves.toMatchObject({ authenticated: true, status: 'ok', login: 'fixture-login' });
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('leaves another credential on the same host unaffected', async () => {
    await armQuotaWindow({ GH_TOKEN: 'fixture-quota-token' });
    spawnMock.mockImplementation(() => fakeChild({ code: 0 }));
    await expect(checkGhHealth({ env: { GH_TOKEN: 'fixture-other-token' } })).resolves.toMatchObject({ ok: true });
  });

  it('ensureForgeReachable logs the quota wait on stdout, never stderr', async () => {
    const env = { GH_TOKEN: 'fixture-quota-token' };
    await armQuotaWindow(env);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const health = await ensureForgeReachable('app-issues', { hostname: 'github.com', env });
    expect(health).toMatchObject({ ok: false, status: 'rate-limited' });
    expect(err).not.toHaveBeenCalled();
    expect(out).toHaveBeenCalledTimes(1);
    expect(out.mock.calls[0][0]).toContain('app-issues');
  });
});

describe('findPullRequestForBranch (#3358)', () => {
  beforeEach(() => { spawnMock.mockReset(); });

  /** A fake `gh` child that writes `stdout` then exits with `code`. */
  const ghChild = ({ code = 0, stdout = '' } = {}) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    setImmediate(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      child.emit('close', code);
    });
    return child;
  };

  it('filters by open state for duplicate recovery', async () => {
    spawnMock.mockImplementationOnce(() => ghChild({ stdout: '[]' }));
    await findPullRequestForBranch('claim/issue-1', { openOnly: true });
    const [, args] = spawnMock.mock.calls[0];
    expect(args.slice(0, 6)).toEqual(['pr', 'list', '--head', 'claim/issue-1', '--state', 'open']);
  });

  it('reports `found` with the PR number', async () => {
    spawnMock.mockImplementation(() => ghChild({ stdout: '[{"number":7,"url":"https://example.com/pr/7","body":"Closes #1","state":"OPEN","headRefName":"claim/issue-1","baseRefName":"trunk","isCrossRepository":false}]' }));
    await expect(findPullRequestForBranch('claim/issue-1')).resolves.toMatchObject({ status: 'found', number: 7, body: 'Closes #1',
      headBranch: 'claim/issue-1', baseBranch: 'trunk', sameRepository: true });
  });

  it.each([
    ['pending', { __typename: 'CheckRun', status: 'IN_PROGRESS' }, true],
    ['successful', { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }, true],
    ['failed', { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }, false],
    ['cancelled', { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'CANCELLED' }, false],
    ['legacy pending', { __typename: 'StatusContext', state: 'PENDING' }, true],
    ['legacy error', { __typename: 'StatusContext', state: 'ERROR' }, false],
    ['unknown', {}, false],
  ])('classifies a %s auto-merge handoff from live CI', async (_name, check, autoMergeEnabled) => {
    const pr = { number: 7, state: 'OPEN', isDraft: false, headRefOid: 'published-head',
      autoMergeRequest: { enabledAt: new Date().toISOString() }, statusCheckRollup: [check] };
    spawnMock.mockImplementation(() => ghChild({ stdout: JSON.stringify([pr]) }));
    await expect(findPullRequestForBranch('claim/issue-1')).resolves.toMatchObject({ autoMergeEnabled, headRefOid: 'published-head' });
  });

  it.each(['draft', 'missing request', 'malformed date', 'stalled', 'missing checks', 'empty checks'])('rejects a %s auto-merge handoff', async (kind) => {
    const pr = { number: 7, state: 'OPEN', isDraft: kind === 'draft',
      autoMergeRequest: { enabledAt: new Date().toISOString() },
      statusCheckRollup: [{ __typename: 'CheckRun', status: 'IN_PROGRESS' }] };
    if (kind === 'missing request') pr.autoMergeRequest = null;
    if (kind === 'malformed date') pr.autoMergeRequest.enabledAt = 'invalid';
    if (kind === 'stalled') pr.autoMergeRequest.enabledAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    if (kind === 'missing checks') delete pr.statusCheckRollup;
    if (kind === 'empty checks') pr.statusCheckRollup = [];
    spawnMock.mockImplementation(() => ghChild({ stdout: JSON.stringify([pr]) }));
    await expect(findPullRequestForBranch('claim/issue-1')).resolves.toMatchObject({ autoMergeEnabled: false });
  });

  it('reports `none` for an ANSWERED empty list', async () => {
    spawnMock.mockImplementation(() => ghChild({ stdout: '[]' }));
    await expect(findPullRequestForBranch('claim/issue-1')).resolves.toMatchObject({ status: 'none', number: null });
  });

  it('reports `unavailable` — never `none` — when gh fails', async () => {
    spawnMock.mockImplementation(() => ghChild({ code: 1 }));
    const result = await findPullRequestForBranch('claim/issue-1');
    expect(result.status).toBe('unavailable');
  });

  it('reports `unavailable` when a zero-exit gh emits unparseable output', async () => {
    spawnMock.mockImplementation(() => ghChild({ stdout: 'not json' }));
    await expect(findPullRequestForBranch('claim/issue-1')).resolves.toMatchObject({ status: 'unavailable' });
  });

  it('reports `unavailable` with no branch to ask about', async () => {
    await expect(findPullRequestForBranch('')).resolves.toMatchObject({ status: 'unavailable' });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('checkGhHealth host keying (#3358)', () => {
  beforeEach(() => { __resetGhHealthCache(); spawnMock.mockReset(); });

  it('targets a named host with --hostname', async () => {
    spawnMock.mockImplementation(() => fakeChild({ code: 0 }));
    await checkGhHealth({ hostname: 'github.acme-corp.example' });
    expect(spawnMock).toHaveBeenCalledWith('gh', ['api', 'rate_limit', '--hostname', 'github.acme-corp.example'], expect.any(Object));
  });

  it('caches per host — a healthy github.com does not vouch for an enterprise host', async () => {
    spawnMock.mockImplementation((_cmd, args) => fakeChild(
      args.includes('github.acme-corp.example')
        ? { code: 1, stderr: 'HTTP 401: Bad credentials' }
        : { code: 0 }
    ));
    await expect(checkGhHealth()).resolves.toMatchObject({ ok: true });
    await expect(checkGhHealth({ hostname: 'github.acme-corp.example' }))
      .resolves.toMatchObject({ ok: false, status: 'not-authenticated' });
    // Both are memoized independently.
    expect(spawnMock).toHaveBeenCalledTimes(2);
    await checkGhHealth();
    await checkGhHealth({ hostname: 'github.acme-corp.example' });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});

describe('checkGhHealth credential keying and remedies (#23959)', () => {
  const GHE = 'ghe.example.test';
  beforeEach(() => { __resetGhHealthCache(); spawnMock.mockReset(); });
  afterEach(() => { vi.useRealTimers(); __resetGhHealthCache(); });

  it('names the enterprise host in the remedy for an unauthenticated GHES host', async () => {
    spawnMock.mockImplementation(() => fakeChild({ code: 1, stderr: 'HTTP 401: Bad credentials' }));
    const health = await checkGhHealth({ hostname: GHE });
    expect(health.status).toBe('not-authenticated');
    expect(health.remedy).toContain(`Sign in to ${GHE} from GitHub › Accounts`);
  });

  it('keeps distinct enterprise tokens on one hostname apart', async () => {
    spawnMock.mockImplementation(() => fakeChild({ code: 0 }));
    await checkGhHealth({ hostname: GHE, env: { GH_ENTERPRISE_TOKEN: 'fake-enterprise-token-a' } });
    await checkGhHealth({ hostname: GHE, env: { GH_ENTERPRISE_TOKEN: 'fake-enterprise-token-b' } });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('still memoizes the same enterprise token on that hostname', async () => {
    spawnMock.mockImplementation(() => fakeChild({ code: 0 }));
    const env = { GH_ENTERPRISE_TOKEN: 'fake-enterprise-token-a' };
    await checkGhHealth({ hostname: GHE, env });
    await checkGhHealth({ hostname: GHE, env });
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('re-probes once a verdict is past its TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    spawnMock.mockImplementation(() => fakeChild({ code: 0 }));
    await checkGhHealth({ env: { GH_TOKEN: 'fake-dotcom-token' } });
    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'));
    await checkGhHealth({ env: { GH_TOKEN: 'fake-dotcom-token' } });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});

describe('getGitHubAuthStatus cache', () => {
  const env = { PATH: '/mock/bin', GH_TOKEN: 'fake-token' };
  const reply = ({ code = 0, stdout = 'octo-example', stderr = '' } = {}) => () => {
    const child = fakeChild({ code, stderr });
    queueMicrotask(() => { if (stdout) child.stdout.emit('data', Buffer.from(stdout)); });
    return child;
  };

  beforeEach(() => {
    __resetGhHealthCache();
    __resetGhCallBackoff();
    spawnMock.mockReset();
    spawnMock.mockImplementation(reply());
  });

  it('starts one gh process for concurrent and repeated reads within 60 s', async () => {
    const [first, second] = await Promise.all([getGitHubAuthStatus({ env }), getGitHubAuthStatus({ env })]);
    expect(first).toMatchObject({ authenticated: true, login: 'octo-example' });
    expect(second).toEqual(first);
    await getGitHubAuthStatus({ env });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_001);
    await getGitHubAuthStatus({ env });
    clock.mockRestore();
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('retries a failed check on the next read', async () => {
    spawnMock.mockImplementationOnce(reply({ code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' }));
    await expect(getGitHubAuthStatus({ env })).resolves.toMatchObject({ authenticated: false });
    await expect(getGitHubAuthStatus({ env })).resolves.toMatchObject({ authenticated: true });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('misses for a changed token or config directory', async () => {
    await getGitHubAuthStatus({ env });
    await getGitHubAuthStatus({ env: { ...env, GH_TOKEN: 'other-fake-token' } });
    await getGitHubAuthStatus({ env: { ...env, GH_CONFIG_DIR: '/mock/gh' } });
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  it('keeps GitHub token aliases while stripping server secrets from the auth probe', async () => {
    const tokens = {
      GH_TOKEN: 'fake-gh-token',
      GITHUB_TOKEN: 'fake-github-token',
      GH_ENTERPRISE_TOKEN: 'fake-gh-enterprise-token',
      GITHUB_ENTERPRISE_TOKEN: 'fake-github-enterprise-token',
    };
    await getGitHubAuthStatus({ env: { ...env, ...tokens, PGPASSWORD: 'test-secret' } });
    const childEnv = spawnMock.mock.calls[0][2].env;
    expect(childEnv).toMatchObject(tokens);
    expect(childEnv).not.toHaveProperty('PGPASSWORD');
  });

  it('always probes on the pinned path', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-token');
    await getGitHubAuthStatus();
    await getPinnedGitHubAuth();
    await getPinnedGitHubAuth();
    vi.unstubAllEnvs();
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  it('lets the pinned probe replace or drop the cached account', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-token');
    await getGitHubAuthStatus();
    spawnMock.mockImplementation(reply({ stdout: 'other-example' }));
    await getPinnedGitHubAuth();
    await expect(getGitHubAuthStatus()).resolves.toMatchObject({ login: 'other-example' });
    spawnMock.mockImplementation(reply({ code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' }));
    await getPinnedGitHubAuth();
    await expect(getGitHubAuthStatus()).resolves.toMatchObject({ authenticated: false });
    vi.unstubAllEnvs();
  });
});
