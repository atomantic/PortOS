// test-memo: git-fixture
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stat } from 'node:fs/promises';

vi.mock('node:fs/promises', async (original) => ({ ...(await original()), stat: vi.fn() }));

vi.mock('../lib/childProcess.js', async (original) => ({ ...(await original()), spawn: vi.fn() }));
// The managed-app registry read is the only thing forge auth needs from the app
// layer; doubling it keeps this suite off the filesystem and makes the pinned
// vs. inferred account split explicit per test.
vi.mock('./agent/agentAppWorkspace.js', () => ({ listForgePinnedApps: vi.fn(async () => []) }));
vi.mock('./github/githubAccounts.js', () => ({ getAccount: vi.fn(), resolveGitHubAccountEnv: vi.fn() }));
vi.mock('./github/ghCli.js', async (original) => ({ ...(await original()), execGh: vi.fn() }));

import { spawn } from '../lib/childProcess.js';
vi.mock('../lib/windowsGitProcess.js', async importOriginal => ({
  ...await importOriginal(), startGit: (args, options, wire) => wire(spawn('git', args, { ...options, cwd: options.cwd })),
}));
import { listForgePinnedApps } from './agent/agentAppWorkspace.js';
import { resolveForgeForRepo, resolveForgeTokenEnv, getWorkflowScopeStatus, __resetWorkflowScopeCache, __resetForgeAuthProbeCaches } from './forgeAuth.js';
import { resolveForgeExecOptions } from './forgeExecOptions.js';
import { getAccount, resolveGitHubAccountEnv } from './github/githubAccounts.js';
import { execGh, __resetGhCallBackoff } from './github/ghCli.js';

describe('notification account credentials', () => {
  beforeEach(() => {
    execGh.mockResolvedValue(JSON.stringify({ id: 42, login: 'example-reviewer', name: null, email: null }));
  });
  it('uses the selected Enterprise account rather than the PortOS checkout or inherited token', async () => {
    getAccount.mockResolvedValue({ enabled: true, host: 'ghe.example.com', login: 'example-reviewer' });
    resolveGitHubAccountEnv.mockResolvedValue({ env: { GH_HOST: 'ghe.example.com', GH_ENTERPRISE_TOKEN: 'synthetic-notification-token' } });
    expect(await resolveForgeTokenEnv('/example/portos', { githubAccount: { id: 'example-account', host: 'ghe.example.com', login: 'example-reviewer' } })).toEqual({
      GH_HOST: 'ghe.example.com', GH_ENTERPRISE_TOKEN: 'synthetic-notification-token',
      GH_TOKEN: '', GITHUB_TOKEN: '', GITHUB_ENTERPRISE_TOKEN: '',
    });
    const [selected, { baseEnv }] = resolveGitHubAccountEnv.mock.calls[0];
    expect(selected).toMatchObject({ login: 'example-reviewer', host: 'ghe.example.com' });
    const pathEntry = env => Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1];
    expect(pathEntry(baseEnv)).toBe(pathEntry(process.env));
    expect(baseEnv.HOME).toBe(process.env.HOME);
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) expect(Object.hasOwn(baseEnv, key)).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('refuses disabled or unavailable account credentials without falling back', async () => {
    getAccount.mockResolvedValue({ enabled: false, host: 'github.com', login: 'example-reviewer' });
    await expect(resolveForgeTokenEnv('/example/portos', { githubAccount: { id: 'example-account', host: 'ghe.example.com', login: 'example-reviewer' } })).rejects.toMatchObject({ code: 'GITHUB_AGENT_ACCOUNT_UNAVAILABLE' });
    expect(spawn).not.toHaveBeenCalled();
    getAccount.mockResolvedValue({ enabled: true, host: 'ghe.example.com', login: 'example-reviewer' });
    resolveGitHubAccountEnv.mockResolvedValue({ status: 'not-authenticated' });
    await expect(resolveForgeTokenEnv('/example/portos', { githubAccount: { id: 'example-account', host: 'ghe.example.com', login: 'example-reviewer' } })).rejects.toMatchObject({ code: 'GITHUB_AGENT_ACCOUNT_UNAVAILABLE' });
    expect(spawn).not.toHaveBeenCalled();
  });
});

// Exercise remote discovery and authentication without a real credential store.
function respond({ stdout = '', stderr = '', code = 0 } = {}) {
  spawn.mockImplementationOnce(() => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    queueMicrotask(() => {
      child.stdout.emit('data', stdout);
      child.stderr.emit('data', stderr);
      child.emit('close', code);
    });
    return child;
  });
}

function githubAccount({ host = 'github.com', tokenCode = 0 } = {}) {
  respond({ stdout: `git@${host}:example-owner/project.git\n` });
  respond({ stderr: 'Logged in to github.com account other-account\nLogged in to github.com account example-owner\n' });
  respond({ stdout: tokenCode === 0 ? 'test-owner-token\n' : '', code: tokenCode });
}

beforeEach(() => {
  vi.resetAllMocks();
  __resetForgeAuthProbeCaches();
  __resetGhCallBackoff();
  stat.mockRejectedValue(Object.assign(new Error('No config fixture'), { code: 'ENOENT' }));
  listForgePinnedApps.mockResolvedValue([]);
  vi.stubEnv('GH_TOKEN', 'test-ambient-token');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('forge credential resolution', () => {
  it('pins the repository owner for PR operations without mutating ambient auth', async () => {
    githubAccount();
    const forge = await resolveForgeForRepo('/example/repo');
    // The resolver strips every other ambient token; derive the expectation the
    // same way so a CI/proxy environment that exports GITHUB_TOKEN can't fail it.
    const expectedEnv = { ...process.env, GH_HOST: 'github.com', GH_TOKEN: 'test-owner-token' };
    for (const key of ['GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete expectedEnv[key];
    expect(forge).toEqual({
      cli: 'gh', host: 'github.com', owner: 'example-owner', account: 'example-owner',
      env: expectedEnv, identity: null
    });
    expect(spawn).toHaveBeenNthCalledWith(3, 'gh', ['auth', 'token', '-u', 'example-owner', '-h', 'github.com'], { shell: false, env: expect.objectContaining({ GH_HOST: 'github.com' }) });
    expect(process.env.GH_TOKEN).toBe('test-ambient-token');
  });

  it('gives agent launches only the newly resolved token', async () => {
    githubAccount();
    await expect(resolveForgeTokenEnv('/example/repo')).resolves.toEqual({ GH_HOST: 'github.com', GH_TOKEN: 'test-owner-token' });
  });

  it.each([
    ['failed token lookup', { tokenCode: 1 }],
    ['another host returned by gh status', { host: 'github.example.com' }]
  ])('does not overlay ambient or wrong-host credentials after %s', async (_label, options) => {
    githubAccount(options);
    await expect(resolveForgeTokenEnv('/example/repo')).resolves.toEqual({});
  });

  it('keeps GitLab host auth ambient and never probes GitHub accounts', async () => {
    respond({ stdout: 'git@gitlab.example.com:group/project.git\n' });
    const forge = await resolveForgeForRepo('/example/repo');
    expect(forge).toEqual({ cli: 'glab', host: 'gitlab.example.com', owner: 'group', account: null, env: process.env, identity: null });
    expect(forge.env).toBe(process.env);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('leaves auth untouched when origin cannot be read or no owner account matches', async () => {
    respond({ code: 1, stderr: 'no origin' });
    await expect(resolveForgeTokenEnv('/example/repo')).resolves.toEqual({});
    respond({ stdout: 'git@github.com:example-owner/project.git\n' });
    respond({ stdout: 'Logged in to github.com account other-account\n' });
    await expect(resolveForgeTokenEnv('/example/repo')).resolves.toEqual({});
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it('bounds a stalled unpinned lookup so an agent can keep ambient auth', async () => {
    vi.useFakeTimers();
    respond({ stdout: 'git@github.com:example-owner/project.git\n' });
    const stalled = new EventEmitter();
    stalled.stdout = new EventEmitter();
    stalled.stderr = new EventEmitter();
    stalled.kill = vi.fn();
    spawn.mockImplementationOnce(() => stalled);
    const pending = resolveForgeTokenEnv('/example/repo', { timeoutMs: 25 });
    const refused = expect(pending).resolves.toEqual({});
    await vi.advanceTimersByTimeAsync(25);
    await refused;
    expect(stalled.kill).toHaveBeenCalledWith('SIGKILL');

    // A close emitted after the timeout must not change the settled result.
    stalled.emit('close', 1);
    await expect(pending).resolves.toEqual({});
  });

  it('aborts a token probe that starts near the end of the whole lookup budget', async () => {
    vi.useFakeTimers();
    respond({ stdout: 'git@github.com:example-owner/project.git\n' });

    const status = new EventEmitter();
    status.stdout = new EventEmitter();
    status.stderr = new EventEmitter();
    status.kill = vi.fn();
    spawn.mockImplementationOnce(() => {
      setTimeout(() => {
        status.stderr.emit('data', 'Logged in to github.com account example-owner\n');
        status.emit('close', 0);
      }, 9);
      return status;
    });

    const token = new EventEmitter();
    token.stdout = new EventEmitter();
    token.stderr = new EventEmitter();
    token.kill = vi.fn();
    spawn.mockImplementationOnce(() => token);

    const pending = resolveForgeTokenEnv('/example/repo', { timeoutMs: 10 });
    const refused = expect(pending).resolves.toEqual({});
    await vi.advanceTimersByTimeAsync(9);
    expect(spawn).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);

    await refused;
    expect(token.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('does not start an auth probe when git finishes after the whole lookup budget', async () => {
    vi.useFakeTimers();
    const git = new EventEmitter();
    git.stdout = new EventEmitter();
    git.stderr = new EventEmitter();
    git.kill = vi.fn();
    spawn.mockImplementationOnce(() => git);

    const pending = resolveForgeTokenEnv('/example/repo', { timeoutMs: 10 });
    const refused = expect(pending).resolves.toEqual({});
    await vi.advanceTimersByTimeAsync(10);
    await refused;

    git.stdout.emit('data', 'git@github.com:example-owner/project.git\n');
    git.emit('close', 0);
    await Promise.resolve();
    await Promise.resolve();
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});

describe('per-app forge account pinning', () => {
  // `git rev-parse --git-common-dir` (only when an app pins an account)
  // → `git remote get-url origin` → `gh auth token` → `gh api user`. `gh auth status` is
  // deliberately absent: a named account is not something to second-guess
  // against the owner.
  function pinnedAccount({ tokenCode = 0, identity = '[4242,"acme-bot","Acme Bot",null]', identityCode = 0 } = {}) {
    listForgePinnedApps.mockResolvedValue([{ repoPath: '/example/repo', forgeAccount: 'acme-bot' }]);
    respond({ stdout: '/example/repo/.git\n' });
    respond({ stdout: 'git@github.com:acme/widget.git\n' });
    respond({ stdout: tokenCode === 0 ? 'acme-bot-token\n' : '', code: tokenCode });
    respond({ stdout: identity, code: identityCode });
  }

  it('authenticates and commits as the pinned account, not the repo owner', async () => {
    pinnedAccount();
    await expect(resolveForgeTokenEnv('/example/repo')).resolves.toEqual({
      GH_HOST: 'github.com',
      GH_TOKEN: 'acme-bot-token',
      GIT_AUTHOR_NAME: 'Acme Bot',
      GIT_AUTHOR_EMAIL: '4242+acme-bot@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'Acme Bot',
      GIT_COMMITTER_EMAIL: '4242+acme-bot@users.noreply.github.com',
    });
    // The owner (`acme`) never matched a logged-in login, so the pre-pin code
    // would have resolved no account at all — and `gh auth status` is not run.
    expect(spawn).toHaveBeenCalledTimes(4);
    expect(spawn).toHaveBeenNthCalledWith(3, 'gh', ['auth', 'token', '-u', 'acme-bot', '-h', 'github.com'], { shell: false, env: expect.objectContaining({ GH_HOST: 'github.com' }) });
  });

  it('runs the identity probe as the pinned account rather than gh\u2019s active user', async () => {
    pinnedAccount();
    await resolveForgeTokenEnv('/example/repo');
    const [, args, options] = spawn.mock.calls[3];
    expect(args).toContain('user');
    expect(options.env.GH_TOKEN).toBe('acme-bot-token');
  });

  it('still pins the token when the identity probe fails', async () => {
    // A commit authored as nobody is worse than one authored ambiently, so an
    // unreadable identity must drop the override without dropping the credential.
    pinnedAccount({ identityCode: 1 });
    await expect(resolveForgeTokenEnv('/example/repo')).resolves.toEqual({ GH_HOST: 'github.com', GH_TOKEN: 'acme-bot-token' });
  });

  it('does not fall back to an owner match when the pinned account has no token', async () => {
    pinnedAccount({ tokenCode: 1 });
    await expect(resolveForgeTokenEnv('/example/repo')).rejects.toMatchObject({ code: 'FORGE_ACCOUNT_UNAVAILABLE' });
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it('maps an agent worktree back to the checkout the pin is registered against', async () => {
    listForgePinnedApps.mockResolvedValue([{ repoPath: '/example/repo', forgeAccount: 'acme-bot' }]);
    // A CoS worktree lives under PortOS's own data dir and never matches an
    // app repoPath; --git-common-dir is what points back at the checkout.
    respond({ stdout: '/example/repo/.git\n' });
    respond({ stdout: 'git@github.com:acme/widget.git\n' });
    respond({ stdout: 'acme-bot-token\n' });
    respond({ stdout: '[4242,"acme-bot",null,null]' });
    const env = await resolveForgeTokenEnv('/portos/data/cos/worktrees/agent-1');
    // A null `.name` falls back to the login rather than committing as "".
    expect(env.GIT_AUTHOR_NAME).toBe('acme-bot');
    expect(env.GH_TOKEN).toBe('acme-bot-token');
  });

  it('carries a display name with an interior backslash unchanged', async () => {
    listForgePinnedApps.mockResolvedValue([{ repoPath: '/example/repo', forgeAccount: 'acme-bot' }]);
    respond({ stdout: '/example/repo/.git\n' });
    respond({ stdout: 'git@github.com:acme/widget.git\n' });
    respond({ stdout: 'acme-bot-token\n' });
    respond({ stdout: JSON.stringify([4242, 'acme-bot', 'Example\\Bot', null]) });
    const env = await resolveForgeTokenEnv('/portos/data/cos/worktrees/agent-1');
    expect(env.GIT_AUTHOR_NAME).toBe('Example\\Bot');
  });

  it('yields no identity for malformed gh output', async () => {
    listForgePinnedApps.mockResolvedValue([{ repoPath: '/example/repo', forgeAccount: 'acme-bot' }]);
    respond({ stdout: '/example/repo/.git\n' });
    respond({ stdout: 'git@github.com:acme/widget.git\n' });
    respond({ stdout: 'acme-bot-token\n' });
    respond({ stdout: '4242\tacme-bot\tAcme Bot' });
    const env = await resolveForgeTokenEnv('/portos/data/cos/worktrees/agent-1');
    expect(env.GIT_AUTHOR_NAME).toBeUndefined();
  });

  it('matches a pin registered against the real path when the checkout is reached through a symlink', async () => {
    // A lexical compare never matches the symlinked side, so the pin was
    // silently missed and auth fell back to the wrong account.
    const home = mkdtempSync(join(tmpdir(), 'portos-forge-'));
    const real = join(home, 'repo');
    const link = join(home, 'link');
    mkdirSync(real);
    symlinkSync(real, link);
    try {
      listForgePinnedApps.mockResolvedValue([{ repoPath: real, forgeAccount: 'acme-bot' }]);
      respond({ stdout: `${link}/.git\n` });
      respond({ stdout: 'git@github.com:acme/widget.git\n' });
      respond({ stdout: 'acme-bot-token\n' });
      respond({ stdout: '[4242,"acme-bot","Acme Bot",null]' });
      await expect(resolveForgeTokenEnv(link)).resolves.toMatchObject({ GH_HOST: 'github.com', GH_TOKEN: 'acme-bot-token' });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('leaves an unpinned app on the inferred account with ambient commit identity', async () => {
    githubAccount();
    await expect(resolveForgeTokenEnv('/example/repo')).resolves.toEqual({ GH_HOST: 'github.com', GH_TOKEN: 'test-owner-token' });
    // No rev-parse: nothing pins an account, so the worktree lookup is skipped.
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it('ignores a pin registered against a different repository', async () => {
    listForgePinnedApps.mockResolvedValue([{ repoPath: '/other/repo', forgeAccount: 'acme-bot' }]);
    respond({ stdout: '/example/repo/.git\n' });
    respond({ stdout: 'git@github.com:example-owner/project.git\n' });
    respond({ stderr: 'Logged in to github.com account example-owner\n' });
    respond({ stdout: 'test-owner-token\n' });
    await expect(resolveForgeTokenEnv('/example/repo')).resolves.toEqual({ GH_HOST: 'github.com', GH_TOKEN: 'test-owner-token' });
  });

  it('honors explicit forgeAccount option directly and strips conflicting env tokens', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ambient-github-token');
    vi.stubEnv('GH_ENTERPRISE_TOKEN', 'ambient-enterprise-token');
    respond({ stdout: 'git@github.com:example-owner/project.git\n' });
    respond({ stdout: 'direct-account-token\n' });
    respond({ stdout: '[9999,"direct-bot","Direct Bot",null]' });

    const forge = await resolveForgeForRepo('/example/repo', { forgeAccount: 'direct-bot' });
    expect(forge.account).toBe('direct-bot');
    expect(forge.env.GH_TOKEN).toBe('direct-account-token');
    expect(forge.env.GITHUB_TOKEN).toBeUndefined();
    expect(forge.env.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(listForgePinnedApps).not.toHaveBeenCalled();
  });
});


describe('host-bound execution and child credentials', () => {
  // The same owner and pinned login exist on both hosts; every credential and
  // identity must follow the origin, even when all ambient tokens are present.
  it.each([
    ['github.com', 'GH_TOKEN', '4242+acme-bot@users.noreply.github.com'],
    ['ghe.example.com', 'GH_ENTERPRISE_TOKEN', 'bot@example.com'],
    ['acme.ghe.com', 'GH_TOKEN', 'bot@example.com'],
  ])('isolates pinned credentials and commit identity on %s', async (host, tokenKey, email) => {
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) vi.stubEnv(key, `ambient-${key}`);
    vi.stubEnv('GH_HOST', 'other.example.com');
    const queuePin = () => {
      respond({ stdout: `git@${host}:acme/widget.git` });
      respond({ stdout: `${host}-token` });
      respond({ stdout: '[4242,"acme-bot","Acme Bot","bot@example.com"]' });
    };
    queuePin();
    const options = await resolveForgeExecOptions('/example/repo', { forgeAccount: 'acme-bot' });
    expect(options).toMatchObject({ cwd: '/example/repo', env: { GH_HOST: host, [tokenKey]: `${host}-token` } });
    expect(options.customEnv).toBe(options.env);
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) {
      expect(spawn.mock.calls[1][2].env[key]).toBeUndefined();
      if (key !== tokenKey) expect(options.env[key]).toBeUndefined();
    }
    expect(spawn.mock.calls[1][1]).toEqual(['auth', 'token', '-u', 'acme-bot', '-h', host]);
    expect(spawn.mock.calls[2][1]).toEqual(['api', 'user', '--hostname', host, '--jq', '[.id, .login, .name, .email] | tojson']);
    expect(spawn.mock.calls[2][2].env).toEqual(options.env);

    respond({ stdout: `git@${host}:acme/widget.git` });
    respond({ stdout: `${host}-token` });
    const overlay = await resolveForgeTokenEnv('/example/repo', { forgeAccount: 'acme-bot' });
    expect(overlay).toEqual({
      GH_HOST: host, [tokenKey]: `${host}-token`,
      GIT_AUTHOR_NAME: 'Acme Bot', GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: 'Acme Bot', GIT_COMMITTER_EMAIL: email,
    });
    expect(process.env[tokenKey]).toBe(`ambient-${tokenKey}`);
    expect(spawn).toHaveBeenCalledTimes(5);
  });

  it('owner-matches only accounts reported for the enterprise origin', async () => {
    respond({ stdout: 'git@ghe.example.com:acme/widget.git' });
    respond({ stdout: 'Logged in to github.com account acme\nLogged in to ghe.example.com account acme\n' });
    respond({ stdout: 'enterprise-token' });
    const options = await resolveForgeExecOptions('/example/repo');
    expect(options.env.GH_ENTERPRISE_TOKEN).toBe('enterprise-token');
    expect(options.env.GH_TOKEN).toBeUndefined();
    expect(spawn.mock.calls[1][1]).toEqual(['auth', 'status', '-h', 'ghe.example.com']);
    expect(spawn.mock.calls[2][1]).toEqual(['auth', 'token', '-u', 'acme', '-h', 'ghe.example.com']);
  });

  it('refuses unavailable enterprise pins before callers can execute with ambient auth', async () => {
    respond({ stdout: 'git@ghe.example.com:acme/widget.git' });
    respond({ code: 1 });
    await expect(resolveForgeExecOptions('/example/repo', { forgeAccount: 'acme-bot' }))
      .rejects.toMatchObject({ code: 'FORGE_ACCOUNT_UNAVAILABLE' });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[1][1]).toEqual(['auth', 'token', '-u', 'acme-bot', '-h', 'ghe.example.com']);
  });

  it('does not invent a public-host noreply identity when enterprise email is unavailable', async () => {
    respond({ stdout: 'git@ghe.example.com:acme/widget.git' });
    respond({ stdout: 'enterprise-token' });
    respond({ stdout: '[4242,"acme-bot","Acme Bot",null]' });
    await expect(resolveForgeTokenEnv('/example/repo', { forgeAccount: 'acme-bot' }))
      .resolves.toEqual({ GH_HOST: 'ghe.example.com', GH_ENTERPRISE_TOKEN: 'enterprise-token' });
  });

  it('keeps an unknown forge ambient without querying public GitHub credentials', async () => {
    respond({ stdout: 'git@bitbucket.org:acme/widget.git' });
    respond({ code: 1 });
    const options = await resolveForgeExecOptions('/example/repo');
    expect(options.env).toBe(process.env);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[1][1]).toEqual(['auth', 'status', '-h', 'bitbucket.org']);
    expect(spawn.mock.calls[1][2].env.GH_TOKEN).toBeUndefined();
  });
});

it('refuses an explicit account pin when its repository cannot be resolved', async () => {
  await expect(resolveForgeExecOptions(null, { forgeAccount: 'acme-bot' }))
    .rejects.toMatchObject({ code: 'FORGE_ACCOUNT_UNAVAILABLE' });
  expect(spawn).not.toHaveBeenCalled();
  respond({ code: 1 });
  await expect(resolveForgeExecOptions('/example/repo', { forgeAccount: 'acme-bot' }))
    .rejects.toMatchObject({ code: 'FORGE_ACCOUNT_UNAVAILABLE' });
  expect(spawn).toHaveBeenCalledTimes(1);
});

it('refuses a timed-out explicit pin instead of launching with ambient credentials', async () => {
  vi.useFakeTimers();
  respond({ stdout: 'git@ghe.example.com:acme/widget.git' });
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  spawn.mockImplementationOnce(() => child);
  const pending = resolveForgeTokenEnv('/example/repo', { forgeAccount: 'acme-bot', timeoutMs: 10 });
  const refused = expect(pending).rejects.toMatchObject({ code: 'FORGE_AUTH_TIMEOUT' });
  await vi.advanceTimersByTimeAsync(10);
  await refused;
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
});

it('keeps the public SSH-over-443 alias on github.com credentials', async () => {
  respond({ stdout: 'git@ssh.github.com:acme/widget.git' });
  respond({ stdout: 'public-token' });
  respond({ stdout: '[4242,"acme-bot","Acme Bot",null]' });
  const env = await resolveForgeTokenEnv('/example/repo', { forgeAccount: 'acme-bot' });
  expect(env).toMatchObject({ GH_HOST: 'github.com', GH_TOKEN: 'public-token' });
  expect(env.GH_ENTERPRISE_TOKEN).toBeUndefined();
  expect(spawn.mock.calls[1][1]).toEqual(['auth', 'token', '-u', 'acme-bot', '-h', 'github.com']);
});

it('keeps unpinned transient credential failures on ambient auth', async () => {
  respond({ stdout: 'git@github.com:acme/widget.git' });
  spawn.mockImplementationOnce(() => { throw new Error('gh temporarily unavailable'); });
  const options = await resolveForgeExecOptions('/example/repo');
  expect(options.env).toBe(process.env);
  expect(options.customEnv).toBeNull();
});

it('refuses an unresolved pin lookup and never starts late probes after its budget expires', async () => {
  vi.useFakeTimers();
  let finishRegistryRead;
  listForgePinnedApps.mockImplementation(() => new Promise((resolve) => { finishRegistryRead = resolve; }));
  const pending = resolveForgeTokenEnv('/example/repo', { timeoutMs: 10 });
  const refused = expect(pending).rejects.toMatchObject({ code: 'FORGE_AUTH_TIMEOUT' });
  await vi.advanceTimersByTimeAsync(10);
  await refused;
  finishRegistryRead([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(spawn).not.toHaveBeenCalled();
});

it('does not repeat a quota-limited account discovery before GitHub allows it', async () => {
  respond({ stdout: 'git@github.com:example-owner/project.git' });
  respond({ code: 1, stderr: 'HTTP 429: secondary rate limit, Retry after 120' });
  expect((await resolveForgeForRepo('/example/repo')).account).toBeNull();

  respond({ stdout: 'git@github.com:example-owner/project.git' });
  expect((await resolveForgeForRepo('/example/repo')).account).toBeNull();
  expect(spawn.mock.calls.filter(([cli, [command, subcommand]]) =>
    cli === 'gh' && command === 'auth' && subcommand === 'status')).toHaveLength(1);
});

it('keeps reading the pinned credential, but does not repeat its quota-limited network identity probe', async () => {
  const options = { forgeAccount: 'example-owner' };
  respond({ stdout: 'git@github.com:example-owner/project.git' });
  respond({ stdout: 'fixture-pinned-token' });
  respond({ code: 1, stderr: 'HTTP 429: secondary rate limit, Retry after 120' });
  expect((await resolveForgeForRepo('/example/repo', options)).identity).toBeNull();

  respond({ stdout: 'git@github.com:example-owner/project.git' });
  respond({ stdout: 'fixture-pinned-token' });
  const pinned = await resolveForgeForRepo('/example/repo', options);
  expect(pinned.identity).toBeNull();
  expect(pinned.account).toBe('example-owner');
  const calls = spawn.mock.calls.filter(([cli]) => cli === 'gh').map(([, args]) => args.slice(0, 2));
  expect(calls).toEqual([['auth', 'token'], ['api', 'user'], ['auth', 'token']]);
});

describe('bounded forge metadata reuse', () => {
  const repo = '/example/repo';
  const remote = 'git@github.com:example-owner/project.git';
  const healthy = 'Logged in to github.com account example-owner';
  const listingCount = () => spawn.mock.calls.filter(([, args]) => args.join(' ') === 'auth status -h github.com').length;
  const identityCount = () => spawn.mock.calls.filter(([, args]) => args[0] === 'api' && args[1] === 'user').length;
  const pin = { forgeAccount: 'acme-bot' };
  const user = '[4242,"acme-bot","Example Bot",null]';

  it('coalesces concurrent discoveries without cancelling a live subscriber', async () => {
    respond({ stdout: remote });
    respond({ stdout: remote });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    spawn.mockImplementationOnce(() => child);
    respond({ stdout: 'live-token' });
    const controller = new AbortController();
    const cancelled = resolveForgeForRepo(repo, { signal: controller.signal });
    const stillLive = resolveForgeForRepo('/example/second');
    await vi.waitFor(() => expect(listingCount()).toBe(1));
    controller.abort();
    expect((await cancelled).env).toBe(process.env);
    expect(child.kill).not.toHaveBeenCalled();
    child.stdout.emit('data', healthy);
    child.emit('close', 0);
    expect((await stillLive).env.GH_TOKEN).toBe('live-token');
    expect(listingCount()).toBe(1);
  });

  it('refreshes discovery on normal gh config changes and TTL expiry, always reading the current token', async () => {
    vi.useFakeTimers();
    const revision = (stamp) => ({ dev: 1n, ino: 1n, size: 50n, mtimeNs: stamp, ctimeNs: stamp });
    stat.mockResolvedValue(revision(1n));
    githubAccount();
    await expect(resolveForgeTokenEnv(repo)).resolves.toMatchObject({ GH_TOKEN: 'test-owner-token' });
    respond({ stdout: remote });
    respond({ stdout: 'updated-keyring-token' });
    await expect(resolveForgeTokenEnv(repo)).resolves.toMatchObject({ GH_TOKEN: 'updated-keyring-token' });
    expect(listingCount()).toBe(1);

    stat.mockResolvedValue(revision(2n));
    githubAccount();
    await resolveForgeTokenEnv(repo);
    expect(listingCount()).toBe(2);

    vi.setSystemTime(new Date(Date.now() + 31_000));
    githubAccount();
    await resolveForgeTokenEnv(repo);
    expect(listingCount()).toBe(3);
  });

  it('does not cache failed account discovery or missing credentials', async () => {
    respond({ stdout: remote });
    respond({ code: 1, stderr: 'temporary rate limit' });
    expect((await resolveForgeForRepo(repo)).env).toBe(process.env);

    githubAccount();
    await expect(resolveForgeTokenEnv(repo)).resolves.toMatchObject({ GH_TOKEN: 'test-owner-token' });
    respond({ stdout: remote });
    respond({ code: 1 });
    await expect(resolveForgeTokenEnv(repo)).resolves.toEqual({});

    githubAccount();
    await expect(resolveForgeTokenEnv(repo)).resolves.toMatchObject({ GH_TOKEN: 'test-owner-token' });
    expect(listingCount()).toBe(3);
  });

  it('coalesces matching pinned identity reads and revalidates after token rotation', async () => {
    respond({ stdout: remote });
    respond({ stdout: remote });
    respond({ stdout: 'first-token' });
    respond({ stdout: 'first-token' });
    respond({ stdout: user });
    const pair = await Promise.all([resolveForgeForRepo(repo, pin), resolveForgeForRepo('/example/second', pin)]);
    expect(pair.map(result => result.identity?.name)).toEqual(['Example Bot', 'Example Bot']);
    expect(identityCount()).toBe(1);

    respond({ stdout: remote });
    respond({ stdout: 'rotated-token' });
    respond({ stdout: '[4242,"acme-bot","Updated Bot",null]' });
    expect((await resolveForgeForRepo(repo, pin)).identity?.name).toBe('Updated Bot');
    expect(identityCount()).toBe(2);

    respond({ stdout: remote });
    respond({ stdout: 'rotated-token' });
    respond({ stdout: '[4242,"acme-bot","Updated Bot",null]' });
    expect((await resolveForgeForRepo(repo, { forgeAccount: 'different-bot' })).identity).toBeNull();
    expect(identityCount()).toBe(3);
  });

  it('does not retain a failed identity lookup across attempts', async () => {
    respond({ stdout: remote });
    respond({ stdout: 'same-token' });
    respond({ code: 1, stderr: 'temporary rate limit' });
    expect((await resolveForgeForRepo(repo, pin)).identity).toBeNull();
    respond({ stdout: remote });
    respond({ stdout: 'same-token' });
    respond({ stdout: user });
    expect((await resolveForgeForRepo(repo, pin)).identity?.name).toBe('Example Bot');
    expect(identityCount()).toBe(2);
  });
});

describe('workflow scope probe', () => {
  const probe = async (headers, code = 0) => {
    __resetWorkflowScopeCache();
    __resetForgeAuthProbeCaches();
    githubAccount();
    respond({ stdout: headers, code });
    return getWorkflowScopeStatus('/example/repo');
  };

  it('reports granted when the header lists workflow', async () => {
    await expect(probe('HTTP/2.0 200 OK\nX-Oauth-Scopes: repo, workflow\n\n{}')).resolves.toEqual({ status: 'granted' });
  });

  it('reports missing with the remedy and never logs the token', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await probe('HTTP/2.0 200 OK\nX-Oauth-Scopes: repo, read:org, gist\n\n{}');
    expect(result).toEqual({ status: 'missing', remedy: 'gh auth refresh -h github.com -s workflow' });
    expect(log.mock.calls.map((c) => c.join(' ')).join('\n')).not.toContain('test-owner-token');
    log.mockRestore();
  });

  it('reports unknown, never granted, for an absent header or failed call', async () => {
    await expect(probe('HTTP/2.0 200 OK\n\n{}')).resolves.toEqual({ status: 'unknown' });
    await expect(probe('', 1)).resolves.toEqual({ status: 'unknown' });
  });
});
