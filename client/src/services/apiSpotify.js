/**
 * Spotify OAuth + listening-history and playlist-library sync.
 */

import { request } from './apiCore.js';

// Spotify listening-history ingestion (#2152) — OAuth + recently-played polling
// into the machine-local activity timeline. Credentials/tokens live server-side
// under data/spotify/; these wrappers drive the settings tab.
export const getSpotifyStatus = (options = {}) => request('/spotify/status', options);
export const getSpotifyAuthUrl = (options = {}) => request('/spotify/auth/url', { method: 'POST', ...options });
export const saveSpotifyCredentials = (data, options = {}) =>
  request('/spotify/auth/credentials', { method: 'POST', body: JSON.stringify(data), ...options });
export const clearSpotifyAuth = (options = {}) =>
  request('/spotify/auth/clear', { method: 'POST', ...options });
export const syncSpotify = (options = {}) => request('/spotify/sync', { method: 'POST', ...options });
export const getSpotifyPlaylists = (options = {}) => request('/spotify/playlists', options);
export const syncSpotifyPlaylists = (options = {}) => request('/spotify/playlists/sync', { method: 'POST', ...options });
export const getSpotifyLikedSongs = ({ q = '', offset = 0, limit = 50 } = {}, options = {}) =>
  request(`/spotify/liked-songs?${new URLSearchParams({ q, offset, limit })}`, options);
export const syncSpotifyLikedSongs = (options = {}) => request('/spotify/liked-songs/sync', { method: 'POST', ...options });
