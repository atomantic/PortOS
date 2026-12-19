/**
 * Lyric-length → song-duration estimation.
 *
 * Re-export of `server/lib/musicDuration.js` — the one definition of this rule,
 * imported rather than copied so the two runtimes cannot drift. The file stays
 * so every `lib/musicDuration` import path in the client is unchanged.
 */
export { analyzeMusicLyrics } from '../../../server/lib/musicDuration.js';
