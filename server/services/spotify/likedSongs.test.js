import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  grant: vi.fn(), commit: vi.fn(), read: vi.fn(), write: vi.fn(), fetch: vi.fn(),
}));
vi.mock('../spotifyAuth.js', () => ({
  getSpotifyLibraryGrant: mocks.grant,
  commitSpotifyLibrarySnapshot: mocks.commit,
  SPOTIFY_LIKED_SONGS_FILE: '/test/spotify/liked-songs.json',
}));
vi.mock('../../lib/fileUtils.js', () => ({
  dataPath: (...segments) => `/test/${segments.join('/')}`,
  readJSONFile: mocks.read,
  sleep: vi.fn(),
}));
vi.mock('../../lib/secureAuthStore.js', () => ({
  ensureSecureDir: vi.fn(), writeSecureJson: mocks.write,
}));
vi.mock('../../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: mocks.fetch }));

import { listSpotifyLikedSongs, syncSpotifyLikedSongs } from './likedSongs.js';

const endpoint = 'https://api.spotify.com/v1/me/tracks';
const item = (id, name, artist = 'Test Artist') => ({
  track: { id, name, artists: [{ name: artist }], external_urls: { spotify: 'https://example.com/not-an-api' } },
});
const response = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.grant.mockResolvedValue({ accessToken: 'test-only', generation: 42 });
  mocks.read.mockResolvedValue(null);
  mocks.commit.mockImplementation(async (_generation, write) => { await write(); return true; });
});

describe('Spotify Liked Songs', () => {
  it('pages the saved library, including a track absent from all playlists', async () => {
    mocks.fetch
      .mockResolvedValueOnce(response({ items: [item('a', 'Opening')], total: 2, offset: 0, next: `${endpoint}?offset=1&limit=50` }))
      .mockResolvedValueOnce(response({ items: [item('b', 'Only liked')], total: 2, offset: 1, next: null }));

    await expect(syncSpotifyLikedSongs()).resolves.toMatchObject({ ok: true, trackCount: 2 });
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([`${endpoint}?limit=50&offset=0`, `${endpoint}?limit=50&offset=1`]);
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith('/test/spotify/liked-songs.json', expect.objectContaining({
      tracks: [expect.objectContaining({ id: 'a' }), expect.objectContaining({ id: 'b', spotifyUrl: 'https://open.spotify.com/track/b' })],
    }));
  });

  it('does not fetch if the account lacks the saved-library permission', async () => {
    mocks.grant.mockResolvedValue(null);
    await expect(syncSpotifyLikedSongs()).resolves.toMatchObject({ ok: false, needsAuth: true });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('does not tell the user to reconnect for every Spotify 403', async () => {
    mocks.fetch.mockResolvedValueOnce(response({ error: { message: 'App access denied' } }, 403));
    const result = await syncSpotifyLikedSongs();
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('developer app') });
    expect(result.needsAuth).toBeUndefined();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it.each([
    ['a repeated page', `${endpoint}?offset=0`],
    ['an off-origin page', 'https://example.com/v1/me/tracks?offset=1'],
    ['an incomplete final page', null],
  ])('keeps the previous snapshot on %s', async (_label, next) => {
    mocks.fetch.mockResolvedValueOnce(response({ items: [item('a', 'Opening')], total: 2, offset: 0, next }));
    await expect(syncSpotifyLikedSongs()).resolves.toMatchObject({ ok: false });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('joins overlapping syncs and refuses a write after the grant changed', async () => {
    mocks.fetch.mockResolvedValueOnce(response({ items: [], total: 0, offset: 0, next: null }));
    mocks.commit.mockResolvedValue(false);
    const first = syncSpotifyLikedSongs();
    expect(syncSpotifyLikedSongs()).toBe(first);
    await expect(first).resolves.toMatchObject({ needsAuth: true });
    expect(mocks.commit).toHaveBeenCalledExactlyOnceWith(42, expect.any(Function));
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('replaces the shelf when Spotify confirms that the library is genuinely empty', async () => {
    mocks.read.mockResolvedValue({ tracks: [{ id: 'a' }] });
    mocks.fetch.mockResolvedValueOnce(response({ items: [], total: 0, offset: 0, next: null }));
    await expect(syncSpotifyLikedSongs()).resolves.toMatchObject({ ok: true, trackCount: 0 });
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ tracks: [] }));
  });

  it('searches on disk and returns a bounded page and the full library count', async () => {
    mocks.read.mockResolvedValue({
      tracks: [
        { id: 'a', name: 'Quiet Blue', album: 'Moon', artists: [{ name: 'Red' }] },
        { id: 'b', name: 'Quiet Tide', album: 'Moon', artists: [{ name: 'Red' }] },
        { id: 'c', name: 'Day', album: 'Lake', artists: [] },
      ], syncedAt: '2026-12-10T00:00:00Z',
    });
    const page = await listSpotifyLikedSongs({ q: 'quiet red', limit: 1, offset: 1 });
    expect(page).toMatchObject({ total: 2, summary: { trackCount: 3 }, items: [{ id: 'b' }] });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
