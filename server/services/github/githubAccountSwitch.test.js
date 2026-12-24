/**
 * Listing gh's keyring logins and switching the active one. Every gh spawn is mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ bufferedSpawn: vi.fn(), flowRunning: vi.fn(), forget: vi.fn() }));
vi.mock('../../lib/bufferedSpawn.js', () => ({ bufferedSpawn: mocks.bufferedSpawn }));
vi.mock('../../lib/ghDeviceFlow.js', () => ({ ghAuthFlowRunning: mocks.flowRunning, ghDeviceFlowEnv: () => ({ PATH: '/example/bin' }) }));
vi.mock('./ghHealth.js', () => ({ forgetGitHubAuthStatus: mocks.forget }));

const { listGitHubLogins, parseGhAuthLogins, switchGitHubAccount } = await import('./githubAccountSwitch.js');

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
  mocks.flowRunning.mockReturnValue(false);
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
    expect(mocks.bufferedSpawn).toHaveBeenCalledWith('gh', ['auth', 'switch', '--hostname', 'github.com', '--user', 'octo-two'], expect.any(Object));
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
    mocks.flowRunning.mockReturnValue(true);
    await expect(switchGitHubAccount('github.com', 'octo-two')).rejects.toMatchObject({ status: 409, code: 'GH_AUTH_FLOW_IN_PROGRESS' });
    expect(mocks.bufferedSpawn).not.toHaveBeenCalled();
  });

  it('reports a failed switch', async () => {
    mocks.bufferedSpawn.mockImplementation(async (_cmd, args) => (args[1] === 'status'
      ? { success: true, stdout: STATUS } : { success: false, stderr: 'could not switch\n' }));
    await expect(switchGitHubAccount('github.com', 'octo-two')).rejects.toMatchObject({ status: 502, message: expect.stringContaining('could not switch') });
  });
});
