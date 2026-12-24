/**
 * Listing gh's keyring logins and switching the active one. Every gh spawn is mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ bufferedSpawn: vi.fn(), forget: vi.fn() }));
vi.mock('../../lib/bufferedSpawn.js', () => ({ bufferedSpawn: mocks.bufferedSpawn }));
vi.mock('../../lib/ghDeviceFlow.js', async (importOriginal) => ({ ...await importOriginal(), ghDeviceFlowEnv: () => ({ PATH: '/example/bin' }) }));
vi.mock('./ghHealth.js', () => ({ forgetGitHubAuthStatus: mocks.forget }));

const { listGitHubLogins, parseGhAuthLogins, switchGitHubAccount } = await import('./githubAccountSwitch.js');
const { createGhDeviceFlowJobs } = await import('../../lib/ghDeviceFlow.js');
const signIns = createGhDeviceFlowJobs({ label: 'Test sign-in', ghArgs: () => [], completeFrame: () => ({}), expiredMessage: 'expired' });

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

const STATUS = `github.com
  ✓ Logged in to github.com account octo-one (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************

  ✓ Logged in to github.com account octo-two (keyring)
  - Active account: false
  - Git operations protocol: https

  X Failed to log in to github.com account octo-stale (keyring)
  - Active account: false
  - The token in keyring is invalid.
`;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.bufferedSpawn.mockImplementation(async (_cmd, args) => (args[1] === 'status'
    ? { success: false, code: 1, stdout: STATUS, stderr: '' }
    : { success: true, code: 0, stdout: '', stderr: '' }));
});

describe('parseGhAuthLogins', () => {
  it('lists working logins for the host with the active one marked', () => {
    expect(parseGhAuthLogins(STATUS, 'github.com')).toEqual([
      { login: 'octo-one', active: true },
      { login: 'octo-two', active: false },
    ]);
    expect(parseGhAuthLogins(STATUS, 'ghe.example.com')).toEqual([]);
  });
});

describe('listGitHubLogins', () => {
  it('reads gh auth status without token variables, even when one login fails', async () => {
    expect(await listGitHubLogins('github.com')).toMatchObject({ host: 'github.com', logins: [{ login: 'octo-one' }, { login: 'octo-two' }] });
    expect(mocks.bufferedSpawn).toHaveBeenCalledWith('gh', ['auth', 'status', '--hostname', 'github.com'], expect.objectContaining({ env: { PATH: '/example/bin' } }));
  });

  it('names a missing gh', async () => {
    mocks.bufferedSpawn.mockResolvedValue({ success: false, error: new Error('spawn gh ENOENT') });
    await expect(listGitHubLogins('github.com')).rejects.toMatchObject({ status: 503, code: 'GH_NOT_INSTALLED' });
  });
});

describe('switchGitHubAccount', () => {
  it('switches to a signed-in login and drops the cached auth verdict', async () => {
    const result = await switchGitHubAccount('github.com', 'OCTO-TWO');
    expect(mocks.bufferedSpawn).toHaveBeenCalledWith('gh', ['auth', 'switch', '--hostname', 'github.com', '--user', 'octo-two'], expect.objectContaining({ processGroup: true }));
    expect(mocks.forget).toHaveBeenCalled();
    expect(result).toEqual({ host: 'github.com', login: 'octo-two', logins: [{ login: 'octo-one', active: false }, { login: 'octo-two', active: true }] });
  });

  it('does nothing for the active login', async () => {
    await switchGitHubAccount('github.com', 'octo-one');
    expect(mocks.bufferedSpawn).toHaveBeenCalledTimes(1);
    expect(mocks.forget).not.toHaveBeenCalled();
  });

  it('refuses a login gh does not hold, including one whose token fails', async () => {
    await expect(switchGitHubAccount('github.com', 'octo-stale')).rejects.toMatchObject({ status: 404, code: 'GITHUB_LOGIN_UNKNOWN' });
  });

  it('refuses while a sign-in holds the host', async () => {
    const job = signIns.reserve('github.com', {});
    await expect(switchGitHubAccount('github.com', 'octo-two')).rejects.toMatchObject({ status: 409, code: 'GH_AUTH_FLOW_IN_PROGRESS' });
    expect(mocks.bufferedSpawn).not.toHaveBeenCalled();
    signIns.finish(job, { type: 'canceled' });
  });

  it('holds the host from before the status probe until the switch settles', async () => {
    const status = deferred();
    const command = deferred();
    mocks.bufferedSpawn.mockImplementation((_cmd, args) => (args[1] === 'status' ? status.promise : command.promise));
    const first = switchGitHubAccount('github.com', 'octo-two');
    // During the status probe: a sign-in and a second switch are refused; another host is not.
    expect(() => signIns.reserve('github.com', {})).toThrow(expect.objectContaining({ code: 'GH_AUTH_FLOW_IN_PROGRESS' }));
    await expect(switchGitHubAccount('github.com', 'octo-one')).rejects.toMatchObject({ status: 409 });
    signIns.finish(signIns.reserve('ghe.example.com', {}), { type: 'canceled' });
    status.resolve({ success: true, stdout: STATUS });
    await vi.waitFor(() => expect(mocks.bufferedSpawn).toHaveBeenCalledTimes(2));
    // While gh auth switch runs, still held.
    expect(() => signIns.reserve('github.com', {})).toThrow(expect.objectContaining({ code: 'GH_AUTH_FLOW_IN_PROGRESS' }));
    command.resolve({ success: true, stdout: '', stderr: '' });
    await first;
    signIns.finish(signIns.reserve('github.com', {}), { type: 'canceled' });
  });

  it('releases the host after a failed switch', async () => {
    await expect(switchGitHubAccount('github.com', 'nobody')).rejects.toMatchObject({ status: 404 });
    await expect(switchGitHubAccount('github.com', 'octo-two')).resolves.toMatchObject({ login: 'octo-two' });
  });

  it('reports a failed switch', async () => {
    mocks.bufferedSpawn.mockImplementation(async (_cmd, args) => (args[1] === 'status'
      ? { success: true, stdout: STATUS } : { success: false, stderr: 'could not switch\n' }));
    await expect(switchGitHubAccount('github.com', 'octo-two')).rejects.toMatchObject({ status: 502, message: expect.stringContaining('could not switch') });
  });
});
