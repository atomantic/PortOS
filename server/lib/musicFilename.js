// Shared music-library filename validation and supported audio extensions.

import { assertSafeFilename, isSafeFilename } from './fileUtils.js';


export const MUSIC_AUDIO_DEMUXERS = Object.freeze({
  '.mp3': 'mp3', '.wav': 'wav', '.m4a': 'mov', '.ogg': 'ogg', '.flac': 'flac',
});
export const SUPPORTED_AUDIO_EXTENSIONS = Object.freeze(Object.keys(MUSIC_AUDIO_DEMUXERS));

/**
 * Validate a stored music filename — same pattern as the rest of the codebase.
 * Rejects path traversal, separators, and disallowed extensions.
 */
export function assertSafeMusicFilename(filename) {
  assertSafeFilename(filename, {
    extensions: [...SUPPORTED_AUDIO_EXTENSIONS],
    subject: 'music filename',
  });
}

/**
 * The same rule as a predicate, for read-only callers that must treat a bad
 * stored filename as data. `sanitizeTrack` only `trimTo`s the top-level
 * `audioFilename` (unlike `renders[]`, which goes through
 * `trackAudioFilename`), so a legacy or peer-synced track can carry an
 * unsupported name — a preflight has to report that as one blocked asset, not
 * 400 the whole sweep via `assertSafeMusicFilename`.
 */
export const isSafeMusicFilename = (filename) =>
  isSafeFilename(filename, SUPPORTED_AUDIO_EXTENSIONS);

/** Names the files built for Film's Follow shots: derived audio, so never a library track, never federated, and safe to delete and build again. */
export const FOLLOW_SHOTS_FILE_PREFIX = 'film-follow-';
export const isFollowShotsFile = (filename) => typeof filename === 'string' && filename.startsWith(FOLLOW_SHOTS_FILE_PREFIX);

/** Names the voice line stems Film renders. They stay ordinary library files. */
export const FILM_DIALOGUE_FILE_PREFIX = 'film-dialogue-';

const FITTED_NAME_RE = /^music-fit-(?:(.+)-)?(\d+)-[0-9a-f]{16}\.wav$/;

/** The library file of a score fitted to a cut. No record names it, so its name carries the score's title and its own length. */
export function fittedScoreFilename(title, durationSec, hash) {
  const words = (title ?? '').normalize('NFC').split(/[^\p{L}\p{N}]+/u).filter(Boolean).join('-');
  // 40 characters stay under a 255-byte file name in any script.
  const slug = Array.from(words).slice(0, 40).join('').replace(/-$/, '');
  return `music-fit-${slug && `${slug}-`}${Math.round(durationSec * 1000)}-${hash.slice(0, 16)}.wav`;
}

/** `{ title, durationSec }` read back from a fitted score's file name, or null for any other file. */
export function fittedScoreName(filename) {
  const match = FITTED_NAME_RE.exec(filename);
  if (!match) return null;
  return { title: `${match[1]?.replaceAll('-', ' ') ?? 'Score'} · fitted`, durationSec: Number(match[2]) / 1000 };
}
