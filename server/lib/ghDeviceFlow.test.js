import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.fn();
vi.mock('./childProcess.js', () => ({ spawn: (...args) => spawnMock(...args) }));
vi.mock('../services/github/github.js', () => ({ execGh: vi.fn() }));
vi.mock('../services/github/githubAccounts.js', () => ({ listAccounts: vi.fn(async () => []) }));

const { execGh } = await import('../services/github/github.js');
const { startGitHubSignIn, cancelGitHubSignIn } = await import('../services/github/githubSignIn.js');
const { startForgeScopeRefresh, cancelForgeScopeRefresh } = await import('../services/forgeScopeRefresh.js');

const fakeChild = () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => { setImmediate(() => child.emit('close', null)); return true; });
  return child;
};
// A cancelled child closes on the next tick; the host frees when it does.
const closed = () => new Promise((resolve) => setTimeout(resolve, 5));
const BUSY = { status: 409, code: 'GH_AUTH_FLOW_IN_PROGRESS' };

beforeEach(() => {
  // An ambient token would make a scope refresh refuse before it reaches the host reservation.
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) vi.stubEnv(name, '');
  spawnMock.mockReset().mockImplementation(fakeChild);
  execGh.mockReset();
});

afterEach(() => vi.unstubAllEnvs());

describe('gh environment', () => {
  it('withholds server secrets and token variables from the sign-in, the refresh and its account check', async () => {
    vi.stubEnv('PRIVACY_VAULT_KEY', 'vault');
    vi.stubEnv('ANTHROPIC_API_KEY', 'provider');
    vi.stubEnv('GH_TOKEN', 'ambient');
    vi.stubEnv('GH_CONFIG_DIR', '/example/gh');
    execGh.mockResolvedValue('octocat');
    const signIn = await startGitHubSignIn('github.com');
    const refresh = await startForgeScopeRefresh({ appId: 'app-1', host: 'ghe.example.com', scopes: ['workflow'], expectedAccount: 'octocat' });
    const envs = [...spawnMock.mock.calls, ...execGh.mock.calls].map((call) => call[2].env);
    expect(envs).toHaveLength(3);
    for (const env of envs) {
      expect(env).toMatchObject({ PATH: process.env.PATH, GH_CONFIG_DIR: '/example/gh', GH_PROMPT_DISABLED: '1' });
      for (const name of ['PRIVACY_VAULT_KEY', 'ANTHROPIC_API_KEY', 'GH_TOKEN']) expect(env).not.toHaveProperty(name);
    }
    cancelGitHubSignIn(signIn.jobId);
    cancelForgeScopeRefresh(refresh.jobId, 'app-1');
    await closed();
  });
});

describe('one gh auth flow per host across sign-in and scope refresh', () => {
  it('refuses a scope refresh while a sign-in holds the host, and frees the host on cancel', async () => {
    const signIn = await startGitHubSignIn('github.com');
    await expect(startForgeScopeRefresh({ appId: 'app-1', host: 'github.com', scopes: ['workflow'] })).rejects.toMatchObject(BUSY);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    cancelGitHubSignIn(signIn.jobId);
    await vi.waitFor(async () => {
      const refresh = await startForgeScopeRefresh({ appId: 'app-1', host: 'github.com', scopes: ['workflow'] });
      expect(refresh.adopted).toBe(false);
      cancelForgeScopeRefresh(refresh.jobId, 'app-1');
    });
    await closed();
  });

  it('refuses a sign-in while a refresh is still checking the active account, and frees the host when it fails', async () => {
    const probe = Promise.withResolvers();
    execGh.mockReturnValueOnce(probe.promise);
    const refresh = startForgeScopeRefresh({ appId: 'app-1', host: 'github.com', scopes: ['workflow'], expectedAccount: 'octocat' });
    await expect(startGitHubSignIn('github.com')).rejects.toMatchObject(BUSY);
    probe.resolve('octocat');
    const started = await refresh;
    const child = spawnMock.mock.results[0].value;
    child.emit('close', 1);
    const signIn = await startGitHubSignIn('github.com');
    expect(signIn.adopted).toBe(false);
    expect(spawnMock.mock.calls.map(([, args]) => args[1])).toEqual(['refresh', 'login']);
    cancelGitHubSignIn(signIn.jobId);
    expect(cancelForgeScopeRefresh(started.jobId, 'app-1')).toMatchObject({ code: 'ALREADY_TERMINAL' });
    await closed();
  });

  it('keeps different hosts independent', async () => {
    const signIn = await startGitHubSignIn('github.com');
    const refresh = await startForgeScopeRefresh({ appId: 'app-1', host: 'ghe.example.com', scopes: ['workflow'] });
    expect(spawnMock).toHaveBeenCalledTimes(2);
    cancelGitHubSignIn(signIn.jobId);
    cancelForgeScopeRefresh(refresh.jobId, 'app-1');
    await closed();
  });
});
