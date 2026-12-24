/**
 * Music wire versions: artists, albums, tracks with their render history, and music video projects.
 *
 * One domain slice of `PORTOS_SCHEMA_VERSIONS` (`server/lib/schemaVersions.js` composes every slice in the shipped key order).
 * Bump a value here, never in the composer, so a routine bump runs scoped CI instead of the full matrix; a NEW category also needs its composer entry.
 * The live-push music video sender floor (`RECORD_SCHEMA_MIN_SENDER_VERSIONS.musicVideoProjects`) stays in the composer and does not move with a bump.
 */

export const MUSIC_SCHEMA_VERSIONS = Object.freeze({
  // Artists; v2 = press and submission profile.
  artists: 2,
  // Albums.
  albums: 1,
  // Tracks and render history; v15 = `ratedAt` on takes (v14 = `rating`, `note` and `title`).
  tracks: 15,
  // Music video project body (LWW whole); v68 = `trackRenderId`, the video's own take of its song.
  musicVideoProjects: 68,
});

// Machine-local formats are deliberately absent from peer schema metadata.
export const LOCAL_MUSIC_SCHEMA_VERSIONS = Object.freeze({ dawSessions: 1 });
