/** Shared authenticated Spotify Web API reads and bounded rate-limit handling. */
import { sleep } from '../../lib/fileUtils.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';

export const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';
const REQUEST_TIMEOUT_MS = 15000;
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RATE_LIMIT_WAIT_MS = 10000;

export async function fetchSpotifyJson(url, accessToken) {
  for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
    const response = await fetchWithTimeout(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: 'error',
    }, REQUEST_TIMEOUT_MS);
    if (!response.ok && response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const retryAfterHeader = response.headers?.get?.('retry-after');
      const retryAfter = retryAfterHeader == null ? NaN : Number(retryAfterHeader);
      const waitMs = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : 1000;
      if (waitMs > MAX_RATE_LIMIT_WAIT_MS) throw new Error(`Spotify rate limited; retry after ${retryAfter}s`);
      await sleep(waitMs);
      continue;
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(
        new Error(`Spotify API returned ${response.status}${payload?.error?.message ? `: ${payload.error.message}` : ''}`),
        { spotifyStatus: response.status },
      );
    }
    return payload;
  }
}
