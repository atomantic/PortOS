import { describe, it, expect, vi, beforeEach } from 'vitest';

const execGhMock = vi.fn();
vi.mock('./github.js', () => ({ execGh: (...args) => execGhMock(...args) }));

import { getSelfLogin, __resetSelfLoginCache } from './ghSelfLogin.js';

beforeEach(() => {
  execGhMock.mockReset();
  __resetSelfLoginCache();
});

describe('getSelfLogin', () => {
  it('resolves against the given host (via --hostname) and caches per host', async () => {
    execGhMock.mockResolvedValueOnce('bob\n');
    expect(await getSelfLogin('github.com')).toBe('bob');
    expect(await getSelfLogin('github.com')).toBe('bob');
    expect(execGhMock).toHaveBeenCalledTimes(1);
    // --hostname is required: without it `gh api` hits github.com regardless of
    // cwd and would resolve the wrong identity on an enterprise repo.
    expect(execGhMock).toHaveBeenCalledWith(
      ['api', 'user', '--hostname', 'github.com', '--jq', '.login'],
      undefined,
      { backoffKey: 'github.com' }
    );
  });

  it('caches each host independently — a different login per host', async () => {
    execGhMock
      .mockResolvedValueOnce('alice\n')        // github.com
      .mockResolvedValueOnce('alice_corp\n');  // enterprise
    expect(await getSelfLogin('github.com')).toBe('alice');
    expect(await getSelfLogin('github.enterprise.test')).toBe('alice_corp');
    // Both cached — no re-resolve for either host.
    expect(await getSelfLogin('github.com')).toBe('alice');
    expect(await getSelfLogin('github.enterprise.test')).toBe('alice_corp');
    expect(execGhMock).toHaveBeenCalledTimes(2);
  });

  it('isolates scoped viewers on one host from each other and the ambient cache', async () => {
    const first = { cwd: '/example/repo', env: { GH_TOKEN: 'synthetic-token-a' } };
    const second = { cwd: '/example/repo', env: { GH_TOKEN: 'synthetic-token-b' } };
    execGhMock.mockImplementation(async (args, timeout, options) => {
      if (options.env === first.env) return 'example-reviewer-a';
      if (options.env === second.env) return 'example-reviewer-b';
      return 'ambient-viewer';
    });
    expect(await getSelfLogin('github.com')).toBe('ambient-viewer');
    expect(await getSelfLogin('github.com', first)).toBe('example-reviewer-a');
    expect(await getSelfLogin('github.com', second)).toBe('example-reviewer-b');
    execGhMock.mockRejectedValueOnce(new Error('Synthetic scoped account unavailable'));
    expect(await getSelfLogin('github.com', second)).toBeNull();
    expect(await getSelfLogin('github.com', second)).toBe('example-reviewer-b');
    expect(await getSelfLogin('github.com')).toBe('ambient-viewer');
    expect(execGhMock).toHaveBeenCalledTimes(5);
    expect(execGhMock).toHaveBeenCalledWith(
      ['api', 'user', '--hostname', 'github.com', '--jq', '.login'],
      undefined, { ...second, backoffKey: 'github.com' },
    );
  });

  it('returns null with no host and never shells out', async () => {
    expect(await getSelfLogin()).toBe(null);
    expect(await getSelfLogin('')).toBe(null);
    expect(execGhMock).not.toHaveBeenCalled();
  });

  it('returns null when gh fails', async () => {
    execGhMock.mockRejectedValueOnce(new Error('not authed'));
    expect(await getSelfLogin('github.com')).toBe(null);
  });

  it.each([
    Object.assign(new Error('Waiting for GitHub quota'), { code: 'GITHUB_QUOTA_WAIT' }),
    Object.assign(new Error('gh backing off'), { code: 'GH_BACKOFF_ACTIVE' }),
    new DOMException('gh command cancelled', 'AbortError'),
  ])('logs a handled wait (%s) on stdout, never stderr (#24301)', async (waitError) => {
    execGhMock.mockRejectedValueOnce(waitError);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await getSelfLogin('github.com')).toBe(null);
    expect(err).not.toHaveBeenCalled();
    expect(out).toHaveBeenCalledWith(expect.stringContaining('gh-self-login'));
    err.mockRestore();
    out.mockRestore();
  });

  it('does not cache a failed lookup — retries on the next call', async () => {
    execGhMock.mockRejectedValueOnce(new Error('keychain locked'));
    expect(await getSelfLogin('github.com')).toBe(null);
    // A transient failure must not wedge the cache: the next call retries.
    execGhMock.mockResolvedValueOnce('bob');
    expect(await getSelfLogin('github.com')).toBe('bob');
    expect(execGhMock).toHaveBeenCalledTimes(2);
  });
});
