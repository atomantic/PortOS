import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SpotifyLikedSongs from './SpotifyLikedSongs.jsx';

const api = vi.hoisted(() => ({ getSpotifyLikedSongs: vi.fn(), syncSpotifyLikedSongs: vi.fn() }));
vi.mock('../../../services/apiTimeline.js', () => api);
const connected = { hasCredentials: true, hasTokens: true, scope: 'playlist-read-private user-library-read' };

beforeEach(() => {
  vi.resetAllMocks();
  api.getSpotifyLikedSongs.mockResolvedValue({ items: [], total: 0, summary: { trackCount: 0, syncedAt: null } });
});

describe('Spotify Liked Songs shelf', () => {
  it('prompts for library authorization without fetching before consent', () => {
    const reconnect = vi.fn();
    render(<SpotifyLikedSongs auth={{ ...connected, scope: 'playlist-read-private' }} onReconnect={reconnect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect for Liked Songs' }));
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(api.getSpotifyLikedSongs).not.toHaveBeenCalled();
  });

  it('loads the independently synced saved songs after a successful sync', async () => {
    render(<SpotifyLikedSongs auth={connected} onReconnect={vi.fn()} />);
    await waitFor(() => expect(api.getSpotifyLikedSongs).toHaveBeenCalledTimes(1));
    api.getSpotifyLikedSongs.mockResolvedValue({
      total: 1, summary: { trackCount: 1, syncedAt: '2026-12-10T00:00:00Z' },
      items: [{ id: 'test', name: 'Only liked', artists: [{ name: 'Fictional Artist' }], spotifyUrl: 'https://open.spotify.com/track/test' }],
    });
    api.syncSpotifyLikedSongs.mockResolvedValue({ ok: true, trackCount: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Sync Liked Songs' }));
    expect(await screen.findByRole('link', { name: 'Only liked' })).toBeTruthy();
    expect(api.syncSpotifyLikedSongs).toHaveBeenCalledTimes(1);
  });
});
