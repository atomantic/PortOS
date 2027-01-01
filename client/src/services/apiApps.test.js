import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../components/ui/Toast');

import toast from '../components/ui/Toast';
import { handleSelfRestart, getApps, getApp, getAppRemovalPreview, deleteApp, mergeAppPullRequest } from './apiApps';

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('handleSelfRestart', () => {
  it('waits for a successful same-origin health response before reloading', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({ ok: false, status: 502 })
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    const reload = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('location', { reload });

    handleSelfRestart();

    await vi.advanceTimersByTimeAsync(7000);

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledWith('/api/system/health');
    expect(toast.success).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);

    expect(fetch).toHaveBeenCalledTimes(4);
    expect(toast.success).toHaveBeenCalledWith('PortOS restarted successfully', {
      id: 'self-restart',
    });
    expect(reload).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);

    expect(reload).toHaveBeenCalledOnce();
  });

  it('polls and navigates on the new HTTPS origin after a TLS-enabling restart', async () => {
    const fetch = vi.fn().mockResolvedValue({ type: 'opaque', ok: false, status: 0 });
    const assign = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('location', {
      pathname: '/instances',
      search: '?view=peers',
      hash: '#https',
      assign,
      reload: vi.fn(),
    });

    handleSelfRestart({ targetOrigin: 'https://host-alpha.example-tailnet.ts.net:5555/' });

    expect(toast.loading).toHaveBeenCalledWith('Restarting PortOS...', {
      id: 'self-restart',
      duration: Infinity,
    });

    await vi.advanceTimersByTimeAsync(2000);

    expect(fetch).toHaveBeenCalledWith(
      'https://host-alpha.example-tailnet.ts.net:5555/api/system/health',
      { mode: 'no-cors' }
    );
    expect(toast.success).toHaveBeenCalledWith('PortOS restarted successfully', {
      id: 'self-restart',
    });

    await vi.advanceTimersByTimeAsync(1000);

    expect(assign).toHaveBeenCalledWith(
      'https://host-alpha.example-tailnet.ts.net:5555/instances?view=peers#https'
    );
  });
});

it('requests quality only for opted-in views and preserves caller request options', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => [] });
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await getApps();
  await getApp('portos-default');
  await getApps({ includeQuality: true, signal });
  await getApp('portos-default', { includeQuality: true, signal });
  await getApps({ view: 'nav' });
  await getApps({ view: 'picker' });
  await getApps({ view: 'picker', includeGit: true });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/apps',
    '/api/apps/portos-default',
    '/api/apps?includeQuality=true',
    '/api/apps/portos-default?includeQuality=true',
    '/api/apps?view=nav',
    '/api/apps?view=picker',
    '/api/apps?view=picker&includeGit=true',
  ]);
  expect(fetch.mock.calls[2][1]).toMatchObject({ signal });
  expect(fetch.mock.calls[2][1]).not.toHaveProperty('includeQuality');
  expect(fetch.mock.calls[6][1]).not.toHaveProperty('includeGit');
});

it('sends the unfinished-worktree override only when explicitly acknowledged', async () => {
  const preview = { remainingCount: 2, inventoryUnavailable: false };
  const fetch = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => preview })
    .mockResolvedValue({ ok: true, status: 204 });
  vi.stubGlobal('fetch', fetch);

  expect(await getAppRemovalPreview('app/id')).toEqual(preview);
  expect(await deleteApp('app/id')).toBeNull();
  expect(await deleteApp('app/id', { acknowledgeWorktrees: true })).toBeNull();
  expect(fetch.mock.calls.map(([url, options]) => [url, options.method])).toEqual([
    ['/api/apps/app%2Fid/removal-preview', undefined],
    ['/api/apps/app%2Fid', 'DELETE'],
    ['/api/apps/app%2Fid?acknowledgeWorktrees=true', 'DELETE'],
  ]);
});

it('sends the displayed head in the merge request body', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ merged: true }) });
  vi.stubGlobal('fetch', fetch);
  const merge = { method: 'squash', deleteBranch: false, expectedHeadSha: 'a'.repeat(40) };

  await mergeAppPullRequest('app-1', 17, merge);

  expect(fetch).toHaveBeenCalledWith('/api/apps/app-1/pull-requests/17/merge', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify(merge),
  }));
});
