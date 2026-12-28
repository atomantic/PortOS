import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  getSpotifyStatus: vi.fn(),
  getSpotifyAuthUrl: vi.fn(),
  saveSpotifyCredentials: vi.fn(),
  clearSpotifyAuth: vi.fn(),
  syncSpotify: vi.fn(),
  getSpotifyPlaylists: vi.fn(),
  syncSpotifyPlaylists: vi.fn(),
}));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock('../../../services/apiSystem.js', () => ({ getSettings: api.getSettings, updateSettings: api.updateSettings }));
vi.mock('../../../services/apiTimeline.js', () => ({
  getSpotifyStatus: api.getSpotifyStatus,
  getSpotifyAuthUrl: api.getSpotifyAuthUrl,
  saveSpotifyCredentials: api.saveSpotifyCredentials,
  clearSpotifyAuth: api.clearSpotifyAuth,
  syncSpotify: api.syncSpotify,
  getSpotifyPlaylists: api.getSpotifyPlaylists,
  syncSpotifyPlaylists: api.syncSpotifyPlaylists,
}));
vi.mock('../../ui/Toast', () => ({ default: toast }));

const { SpotifyTab } = await import('./SpotifyTab');

beforeEach(() => {
  vi.clearAllMocks();
  api.getSettings.mockResolvedValue({ spotify: { enabled: false, intervalMinutes: 25 } });
  api.getSpotifyStatus.mockResolvedValue({ state: {}, auth: { hasTokens: false } });
  api.getSpotifyPlaylists.mockResolvedValue({ snapshot: null });
});

describe('SpotifyTab unreadable sync state', () => {
  it('warns that sync is stopped when the status reports an unreadable store', async () => {
    api.getSpotifyStatus.mockResolvedValue({ state: { cursorAfter: null }, auth: { hasTokens: false }, stateError: 'UNREADABLE_STORE' });
    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);
    expect(await screen.findByText(/Sync is stopped: its saved position could not be read/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Sync now/ })).toBeTruthy();
  });

  it('shows no warning when the status carries no stateError', async () => {
    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);
    await screen.findByRole('button', { name: /Sync now/ });
    expect(screen.queryByText(/Sync is stopped/)).toBeNull();
  });
});

describe('SpotifyTab failure rendering', () => {
  it('renders an inline error when state.lastResult.ok is false, and points to Reconnect button when needsAuth is true', async () => {
    api.getSpotifyStatus.mockResolvedValue({
      state: {
        cursorAfter: 1234,
        lastRunAt: '2026-11-12T07:00:00.000Z',
        lastResult: {
          ok: false,
          needsAuth: true,
          error: 'Spotify rejected the saved authorization — reconnect Spotify.',
          failedAt: '2026-11-12T07:25:00.000Z',
        },
      },
      auth: { hasTokens: true, hasCredentials: true },
    });

    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);

    expect(await screen.findByText(/Sync failed/)).toBeTruthy();
    expect(screen.getByText('Spotify rejected the saved authorization — reconnect Spotify.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reconnect Spotify' })).toBeTruthy();
  });

  it('renders a general sync failure without reconnect button when needsAuth is false', async () => {
    api.getSpotifyStatus.mockResolvedValue({
      state: {
        cursorAfter: 1234,
        lastRunAt: '2026-11-12T07:00:00.000Z',
        lastResult: {
          ok: false,
          needsAuth: false,
          error: 'Spotify API request failed: request timed out',
          failedAt: '2026-11-12T07:25:00.000Z',
        },
      },
      auth: { hasTokens: true, hasCredentials: true },
    });

    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);

    expect(await screen.findByText(/Sync failed/)).toBeTruthy();
    expect(screen.getByText('Spotify API request failed: request timed out')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reconnect Spotify' })).toBeNull();
  });

  it('renders a later successful sync clearing the failure', async () => {
    api.getSpotifyStatus.mockResolvedValue({
      state: {
        cursorAfter: 1234,
        lastRunAt: '2026-11-12T07:00:00.000Z',
        lastResult: {
          ok: false,
          needsAuth: false,
          error: 'Spotify API request failed: request timed out',
          failedAt: '2026-11-12T07:25:00.000Z',
        },
      },
      auth: { hasTokens: true, hasCredentials: true },
    });

    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);

    expect(await screen.findByText(/Sync failed/)).toBeTruthy();

    api.syncSpotify.mockResolvedValue({
      ok: true,
      scanned: 10,
      recorded: 5,
      cursorAfter: 1300,
    });

    const syncButton = screen.getByRole('button', { name: /Sync now/i });
    fireEvent.click(syncButton);

    expect(await screen.findByText('10')).toBeTruthy();
    expect(screen.queryByText(/Sync failed/)).toBeNull();
  });

  it('shows the server error and reconnect action when sync now fails', async () => {
    api.getSpotifyStatus.mockResolvedValue({
      state: { cursorAfter: 1234 },
      auth: { hasTokens: true, hasCredentials: true },
    });

    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);

    await screen.findByRole('button', { name: /Sync now/i });

    api.syncSpotify.mockRejectedValueOnce(Object.assign(
      new Error('Spotify rejected the saved authorization — reconnect Spotify.'),
      { code: 'SPOTIFY_SYNC_FAILED', status: 409, context: { needsAuth: true } },
    ));

    fireEvent.click(screen.getByRole('button', { name: /Sync now/i }));

    await screen.findByText('Spotify rejected the saved authorization — reconnect Spotify.');
    expect(screen.getByRole('button', { name: /Reconnect Spotify/ })).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('Spotify rejected the saved authorization — reconnect Spotify.');
  });
});

describe('SpotifyTab load errors and disconnect (#17971)', () => {
  it('shows ListLoadError with Retry when the playlist read fails', async () => {
    api.getSpotifyStatus.mockResolvedValue({ state: {}, auth: { hasTokens: true, hasCredentials: true } });
    api.getSpotifyPlaylists.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ snapshot: null });
    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);
    expect(await screen.findByText(/Could not load Spotify playlists — boom/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/grant playlist access to build/)).toBeTruthy();
    expect(screen.queryByText(/Could not load Spotify playlists/)).toBeNull();
  });

  it('surfaces playlist sync errors and keeps the loaded snapshot', async () => {
    api.getSpotifyStatus.mockResolvedValue({ state: {}, auth: { hasTokens: true, scope: 'playlist-read-private' } });
    api.getSpotifyPlaylists.mockResolvedValue({ snapshot: { playlists: [{ id: 'p1', name: 'Saved mix', tracks: [] }] } });
    const error = 'Could not read the stored Spotify playlist snapshot';
    api.syncSpotifyPlaylists.mockRejectedValueOnce(Object.assign(new Error(error), {
      code: 'SPOTIFY_PLAYLIST_SYNC_FAILED', status: 500, context: { status: 'snapshot-unreadable' },
    }));
    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);
    expect(await screen.findByText('Saved mix')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sync playlists' })); });

    expect(toast.error).toHaveBeenCalledWith(error);
    expect(screen.getByText('Saved mix')).toBeInTheDocument();
    expect(api.getSpotifyPlaylists).toHaveBeenCalledTimes(1);
  });

  it.each([1, 0])('shows persistent playlist details when %d playlists refresh', async (refreshed) => {
    const warning = 'Followed Mix: Spotify denied access to these tracks (403).';
    api.getSpotifyStatus.mockResolvedValue({ state: {}, auth: { hasTokens: true, scope: 'playlist-read-private' } });
    api.getSpotifyPlaylists.mockResolvedValueOnce({ snapshot: null }).mockResolvedValueOnce({
      snapshot: { playlists: refreshed ? [{ id: 'p1', name: 'Refreshed Mix', tracks: [] }] : [], warnings: [warning] },
    });
    api.syncSpotifyPlaylists.mockResolvedValueOnce({ ok: false, playlistCount: refreshed, scanned: refreshed + 1, failed: 1, warnings: [warning] });
    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);
    const sync = await screen.findByRole('button', { name: 'Sync playlists' });
    await act(async () => { fireEvent.click(sync); });

    expect(await screen.findByText('Sync details: 1 playlist could not be refreshed')).toBeInTheDocument();
    expect(screen.getByText(warning)).toBeInTheDocument();
    if (refreshed) {
      expect(screen.getByText('Refreshed Mix')).toBeInTheDocument();
      expect(toast.warning).toHaveBeenCalledWith('Refreshed 1 of 2 playlists. See sync details below.');
      expect(toast.error).not.toHaveBeenCalled();
    } else {
      expect(toast.error).toHaveBeenCalledWith('No playlists could be refreshed. See sync details below.');
    }
  });

  it('keeps the actual reconnect start error visible instead of asking for saved credentials again', async () => {
    const message = 'Could not create the authorization session.';
    api.getSpotifyStatus.mockResolvedValue({ state: {}, auth: { hasTokens: true, hasCredentials: true } });
    api.getSpotifyAuthUrl.mockRejectedValueOnce(new Error(message));
    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);
    const reconnect = await screen.findByRole('button', { name: 'Reconnect' });
    await act(async () => { fireEvent.click(reconnect); });
    expect(toast.error).toHaveBeenCalledWith(message);
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(reconnect).toBeEnabled();
    expect(screen.getByText('Connected')).toBeInTheDocument();
  });

  it('keeps a callback error on the page after consuming its URL flag', async () => {
    render(<MemoryRouter initialEntries={['/brain/spotify?oauthError=Authorization%20session%20expired']}><SpotifyTab /></MemoryRouter>);
    const message = 'Spotify connect failed: Authorization session expired';
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
  });

  it('keeps an existing connection visible without a false failed-connect toast for an expired callback', async () => {
    api.getSpotifyStatus.mockResolvedValue({ state: {}, auth: { hasTokens: true, hasCredentials: true } });
    render(<MemoryRouter initialEntries={['/brain/spotify?oauthError=Invalid+or+expired+OAuth+state&oauthErrorCode=invalid-state']}><SpotifyTab /></MemoryRouter>);
    expect(await screen.findByText(/Your saved connection was not changed/)).toBeInTheDocument();
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
    expect(api.getSpotifyAuthUrl).not.toHaveBeenCalled();
  });

  it('still treats an expired callback as a connect failure when there is no saved connection', async () => {
    render(<MemoryRouter initialEntries={['/brain/spotify?oauthError=Invalid+or+expired+OAuth+state&oauthErrorCode=invalid-state']}><SpotifyTab /></MemoryRouter>);
    expect(await screen.findByText('Spotify connect failed: Invalid or expired OAuth state')).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Spotify connect failed: Invalid or expired OAuth state');
  });

  it('discloses erasure, requires confirmation, and clears the visible Spotify playlist', async () => {
    api.getSpotifyStatus
      .mockResolvedValueOnce({ state: {}, auth: { hasTokens: true, hasCredentials: true } })
      .mockResolvedValue({ state: {}, auth: { hasTokens: false, hasCredentials: true } });
    api.getSpotifyPlaylists.mockResolvedValue({ snapshot: { playlists: [{ id: 'p1', name: 'On this account', tracks: [] }] } });
    api.clearSpotifyAuth.mockResolvedValue({ cleared: true });
    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);
    expect(await screen.findByText('On this account')).toBeInTheDocument();
    expect(screen.getByText(/Signing in to a different Spotify account deletes/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Disconnect/ }));
    expect(screen.getByText(/delete all Spotify listening history, playlists, and Liked Songs/)).toBeInTheDocument();
    expect(api.clearSpotifyAuth).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.clearSpotifyAuth).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Disconnect/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Disconnect' })); });
    expect(api.clearSpotifyAuth).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('On this account')).not.toBeInTheDocument();
  });

  it('shows inline prerequisite copy for disabled Connect and Sync now', async () => {
    render(<MemoryRouter><SpotifyTab /></MemoryRouter>);
    expect(await screen.findByText(/Save your client ID and secret above to enable Connect Spotify/)).toBeTruthy();
    expect(screen.getByText(/Connect Spotify \(step 2\) to enable Sync now/)).toBeTruthy();
  });
});

it.each([false, true])('retries an unread Spotify status (connected: %s)', async (connected) => {
  api.getSpotifyStatus.mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce({ state: {}, auth: { hasTokens: connected, hasCredentials: connected } });
  render(<MemoryRouter><SpotifyTab /></MemoryRouter>);

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Spotify status');
  expect(screen.queryByText('Not connected')).not.toBeInTheDocument();
  expect(screen.queryByText(/Save your client ID and secret above/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(connected ? 'Connected' : 'Not connected')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('search shows only matching tracks, capped, and keeps the preview for a name-only match', async () => {
  const track = (id, name, artist = 'Someone') => ({ id, name, artists: [{ name: artist }] });
  const numbered = (prefix, count) => Array.from({ length: count }, (_, i) => track(`${prefix}${i}`, `${prefix} ${i + 1}`));
  api.getSpotifyStatus.mockResolvedValue({ state: {}, auth: { hasTokens: true } });
  api.getSpotifyPlaylists.mockResolvedValue({ snapshot: { playlists: [
    { id: 'p1', name: 'Mixed', tracks: [...numbered('Filler', 10), ...numbered('Needle', 27), track('a', 'By artist', 'The Needles')] },
    { id: 'p2', name: 'Needle drops', tracks: numbered('Other', 10) },
  ] } });
  render(<MemoryRouter><SpotifyTab /></MemoryRouter>);
  fireEvent.change(await screen.findByRole('searchbox'), { target: { value: ' NEEDLE ' } });

  expect(screen.queryByText('Filler 1')).not.toBeInTheDocument();
  expect(screen.getByText('Needle 25')).toBeInTheDocument();
  expect(screen.queryByText('Needle 26')).not.toBeInTheDocument();
  expect(screen.getByText('+ 3 more matching track(s)')).toBeInTheDocument();
  expect(screen.getByText('Other 8')).toBeInTheDocument();
  expect(screen.queryByText('Other 9')).not.toBeInTheDocument();
  expect(screen.getByText('+ 2 more track(s)')).toBeInTheDocument();

  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'needles' } });
  expect(screen.getByText('By artist')).toBeInTheDocument();
  expect(screen.queryByText('Needle 1')).not.toBeInTheDocument();
});

it('associates the Spotify interval label with #spotify-interval and shows helper text', async () => {
  render(<MemoryRouter><SpotifyTab /></MemoryRouter>);
  const input = await screen.findByLabelText('Sync interval (minutes)');
  expect(input).toHaveAttribute('id', 'spotify-interval');
  expect(screen.getByText(/Regular syncs capture plays while they are still available from Spotify/)).toBeInTheDocument();
});
