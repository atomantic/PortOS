/** Explicit, read-only sync of Spotify's saved tracks into a machine-local shelf. */
import { dataPath, readJSONFile } from '../../lib/fileUtils.js';
import { ensureSecureDir, writeSecureJson } from '../../lib/secureAuthStore.js';
import { pageEnvelope } from '../../lib/queryValidation.js';
import { SPOTIFY_API_BASE, fetchSpotifyJson } from './api.js';
import { normalizeSpotifyTrack } from '../spotifyPlaylists.js';
import {
  commitSpotifyLibrarySnapshot, getSpotifyLibraryGrant, SPOTIFY_LIKED_SONGS_FILE,
} from '../spotifyAuth.js';

const LIKED_TRACKS_URL = `${SPOTIFY_API_BASE}/me/tracks`;
const PAGE_SIZE = 50;
const authRequired = () => ({
  ok: false, needsAuth: true, status: 'auth-required',
  error: 'Reconnect Spotify to grant read-only access to Liked Songs.',
});

function getSnapshot() {
  return readJSONFile(SPOTIFY_LIKED_SONGS_FILE, null, { strict: true });
}

export async function listSpotifyLikedSongs({ q = '', limit = 50, offset = 0 } = {}) {
  const snapshot = await getSnapshot();
  const tracks = snapshot?.tracks ?? [];
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = words.length ? tracks.filter((track) => {
    const searchable = [track.name, track.album, ...track.artists.map(({ name }) => name)].join(' ').toLowerCase();
    return words.every((word) => searchable.includes(word));
  }) : tracks;
  return {
    ...pageEnvelope(filtered.slice(offset, offset + limit), filtered.length, { limit, offset }),
    summary: { trackCount: tracks.length, syncedAt: snapshot?.syncedAt ?? null },
  };
}

async function fetchLikedTracks(accessToken) {
  const tracks = new Map();
  for (let offset = 0; ;) {
    const page = await fetchSpotifyJson(`${LIKED_TRACKS_URL}?limit=${PAGE_SIZE}&offset=${offset}`, accessToken);
    if (!Array.isArray(page?.items) || page.items.length > PAGE_SIZE
      || !Number.isSafeInteger(page.total) || page.total < 0
      || (page.offset !== undefined && page.offset !== offset)) {
      throw new Error('Spotify returned an invalid Liked Songs page.');
    }
    for (const item of page.items) {
      const track = normalizeSpotifyTrack(item);
      if (track && !tracks.has(track.id)) {
        tracks.set(track.id, { ...track, spotifyUrl: `https://open.spotify.com/track/${encodeURIComponent(track.id)}` });
      }
    }
    const end = offset + page.items.length;
    if (page.next === null && end >= page.total) return [...tracks.values()];
    const next = typeof page.next === 'string' && URL.canParse(page.next) ? new URL(page.next) : null;
    const nextOffset = next?.searchParams.get('offset');
    if (!next || `${next.origin}${next.pathname}` !== LIKED_TRACKS_URL
      || !/^\d+$/.test(nextOffset ?? '') || !page.items.length || Number(nextOffset) !== end) {
      throw new Error('Spotify returned an invalid Liked Songs continuation.');
    }
    offset = end; // Reconstruct the fixed API URL; never send a token to a supplied URL.
  }
}

let inFlight;
export function syncSpotifyLikedSongs() {
  if (!inFlight) inFlight = syncLikedSongs().finally(() => { inFlight = undefined; });
  return inFlight;
}

async function syncLikedSongs() {
  let grant;
  try {
    grant = await getSpotifyLibraryGrant();
  } catch (error) {
    if (error?.code === 'INVALID_GRANT') return authRequired();
    return { ok: false, error: 'Could not refresh Spotify authorization. Try syncing Liked Songs again.' };
  }
  if (!grant) return authRequired();

  try {
    await getSnapshot();
  } catch {
    return { ok: false, status: 'snapshot-unreadable', error: 'Could not read the stored Liked Songs snapshot; not overwriting it.' };
  }

  let tracks;
  try {
    tracks = await fetchLikedTracks(grant.accessToken);
  } catch (error) {
    if (error?.spotifyStatus === 401 || (error?.spotifyStatus === 403 && /insufficient.*scope/i.test(error.message))) {
      return authRequired();
    }
    if (error?.spotifyStatus === 403) {
      return { ok: false, error: 'Spotify denied access to Liked Songs. Check whether your signed-in account is allowed by your Spotify developer app.' };
    }
    return { ok: false, error: error?.message || 'Could not read Spotify Liked Songs.' };
  }
  const syncedAt = new Date().toISOString();
  try {
    const committed = await commitSpotifyLibrarySnapshot(grant.generation, async () => {
      await ensureSecureDir(dataPath('spotify'));
      await writeSecureJson(SPOTIFY_LIKED_SONGS_FILE, { schemaVersion: 1, syncedAt, tracks });
    });
    if (!committed) return authRequired();
  } catch {
    return { ok: false, status: 'persist-failed', error: 'Could not save the Liked Songs snapshot.' };
  }
  return { ok: true, trackCount: tracks.length, syncedAt };
}
