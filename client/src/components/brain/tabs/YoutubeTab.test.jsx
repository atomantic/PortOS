import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const api = vi.hoisted(() => ({
  getYoutubeStatus: vi.fn(),
  getYoutubeSetupCheck: vi.fn(),
  syncYoutube: vi.fn(),
  getYoutubePlaylists: vi.fn(),
  syncYoutubePlaylists: vi.fn(),
}));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('../../../services/apiTimeline.js', () => ({
  getYoutubeStatus: api.getYoutubeStatus,
  getYoutubeSetupCheck: api.getYoutubeSetupCheck,
  syncYoutube: api.syncYoutube,
  getYoutubePlaylists: api.getYoutubePlaylists,
  syncYoutubePlaylists: api.syncYoutubePlaylists,
}));
vi.mock('../../ui/Toast', () => ({ default: toast }));
const syncSettings = vi.hoisted(() => vi.fn());
const defaultSyncSettings = () => ({
  loading: false, loadError: null, retry: vi.fn(), enabled: false, setEnabled: vi.fn(), intervalMinutes: 480,
  setIntervalMinutes: vi.fn(), saving: false, status: null, setStatus: vi.fn(), statusError: null, loadStatus: vi.fn(),
  dirty: false, save: vi.fn(),
});
vi.mock('../../../hooks/useSyncSourceSettings', () => ({
  useSyncSourceSettings: (...args) => syncSettings(...args),
}));
vi.mock('../../../hooks/useVideoDownload.js', () => ({
  default: () => ({ active: false, percent: 0, stage: null, context: null, start: vi.fn(), cancel: vi.fn() }),
}));

import { MemoryRouter } from '../../../lib/router/index.js';
import { YoutubeTab } from './YoutubeTab';

describe('YoutubeTab setup check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    syncSettings.mockReturnValue(defaultSyncSettings());
    api.getYoutubePlaylists.mockResolvedValue({ snapshot: null });
  });

  it('shows the needs-operator note with no toast when the gated check is refused', async () => {
    api.getYoutubeSetupCheck.mockRejectedValue(Object.assign(new Error('Host control requires an operator session.'), { code: 'HOST_CONTROL_FORBIDDEN', status: 403 }));
    render(<YoutubeTab />);
    fireEvent.click(screen.getByRole('button', { name: 'Check setup' }));
    expect(await screen.findByText(/Setup check needs an operator session/)).toBeInTheDocument();
    expect(api.getYoutubeSetupCheck).toHaveBeenCalledWith({ silent: true, hostControlOptional: true });
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.queryByText('Setup check failed')).not.toBeInTheDocument();
  });

  it('still toasts an ordinary setup-check failure', async () => {
    api.getYoutubeSetupCheck.mockRejectedValue(new Error('offline'));
    render(<YoutubeTab />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check setup' })); });
    expect(toast.error).toHaveBeenCalledWith('Setup check failed');
  });
});

describe('YoutubeTab load errors and download button (#17971)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    syncSettings.mockReturnValue(defaultSyncSettings());
  });

  it('shows ListLoadError with Retry when status loading fails without cached status', async () => {
    const loadStatus = vi.fn();
    syncSettings.mockReturnValue({
      ...defaultSyncSettings(),
      status: null,
      statusError: new Error('Offline'),
      loadStatus,
    });
    api.getYoutubePlaylists.mockResolvedValue({ snapshot: null });
    await act(async () => { render(<YoutubeTab />); });

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load YouTube status — Offline');
    expect(screen.queryByRole('button', { name: 'Check setup' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(loadStatus).toHaveBeenCalledTimes(1);
  });

  it('shows inline ListLoadError with Retry when status refresh fails with existing status', async () => {
    const loadStatus = vi.fn();
    syncSettings.mockReturnValue({
      ...defaultSyncSettings(),
      status: { state: { lastResult: { ok: true, recorded: 2, scanned: 5 } } },
      statusError: new Error('Timed out'),
      loadStatus,
    });
    api.getYoutubePlaylists.mockResolvedValue({ snapshot: null });
    await act(async () => { render(<YoutubeTab />); });

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load YouTube status — Timed out');
    expect(screen.getByRole('button', { name: 'Check setup' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(loadStatus).toHaveBeenCalledTimes(1);
  });

  it('shows ListLoadError with Retry and retrying indicator when the playlist read fails', async () => {
    let resolveRetry;
    api.getYoutubePlaylists
      .mockRejectedValueOnce(new Error('boom'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));
    render(<YoutubeTab />);

    expect(await screen.findByText(/Could not load YouTube playlists — boom/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    const retryingBtn = screen.getByRole('button', { name: 'Retrying…' });
    expect(retryingBtn).toBeDisabled();
    expect(retryingBtn).toHaveAttribute('aria-busy', 'true');

    await act(async () => { resolveRetry({ snapshot: null }); });
    expect(await screen.findByText(/Sync playlists to build/)).toBeInTheDocument();
  });

  it('gives each video Download button an accessible name and a 44px mobile hit area', async () => {
    api.getYoutubePlaylists.mockResolvedValue({ snapshot: { playlists: [{ id: 'p1', name: 'Mix', url: 'https://example.com/p', videoCount: 1, videos: [{ id: 'v1', title: 'Clip One', url: 'https://example.com/v' }] }] } });
    render(<YoutubeTab />);
    const btn = await screen.findByRole('button', { name: 'Download Clip One' });
    expect(btn.className).toContain('min-h-[44px]');
    expect(btn.className).toContain('min-w-[44px]');
    expect(btn.className).toContain('pointer-fine:sm:min-h-0');
  });
});

describe('YoutubeTab manual sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    syncSettings.mockReturnValue(defaultSyncSettings());
    api.getYoutubePlaylists.mockResolvedValue({ snapshot: null });
  });

  it.each([
    ['Scrape now', api.syncYoutube, 'YOUTUBE_SYNC_FAILED'],
    ['Sync playlists', api.syncYoutubePlaylists, 'YOUTUBE_PLAYLIST_SYNC_FAILED'],
  ])('shows remediation when %s returns a structured error', async (button, sync, code) => {
    const remediation = 'Log into YouTube in the managed browser, then sync again.';
    sync.mockRejectedValueOnce(Object.assign(new Error('Signed out of YouTube'), {
      code, status: 409, context: { status: 'auth-required', needsAuth: true, remediation },
    }));
    render(<YoutubeTab />);

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: button })); });

    expect(toast.error).toHaveBeenCalledWith(remediation);
    expect(api.getYoutubePlaylists).toHaveBeenCalledTimes(1);
  });

  it('links the tab to sign in on after a playlist sync and from the setup check', async () => {
    api.syncYoutubePlaylists.mockRejectedValueOnce(Object.assign(new Error('Signed out of YouTube'), {
      context: { needsAuth: true, remediation: 'Log in', livePath: '/browser/live/TAB1' },
    }));
    api.getYoutubeSetupCheck.mockResolvedValueOnce({ ok: false, error: 'Signed out of YouTube', remediation: 'Log in', livePath: '/browser/live/TAB1' });
    render(<MemoryRouter><YoutubeTab /></MemoryRouter>);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sync playlists' })); });
    expect(toast.error).toHaveBeenCalledWith('Log in', { livePath: '/browser/live/TAB1' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check setup' })); });
    expect(screen.getByRole('link', { name: 'Open the tab' })).toHaveAttribute('href', '/browser/live/TAB1');
  });

  it('reloads a newly saved snapshot after a playlist sync with warnings', async () => {
    api.getYoutubePlaylists.mockResolvedValueOnce({ snapshot: null }).mockResolvedValueOnce({
      snapshot: { playlists: [{ id: 'p1', name: 'New mix', videos: [] }] },
    });
    api.syncYoutubePlaylists.mockResolvedValueOnce({
      ok: false, playlistCount: 1, videoCount: 0, warnings: ['One playlist failed'], failed: 1,
    });
    render(<YoutubeTab />);

    fireEvent.click(screen.getByRole('button', { name: 'Sync playlists' }));

    expect(await screen.findByText('New mix')).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('Playlist sync completed with 1 warning(s)');
  });
});
