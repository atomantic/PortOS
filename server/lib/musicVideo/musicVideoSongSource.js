/**
 * Which song file a Music Video plays: its uploaded file, or its library track's take (`trackRenderId`, else the take the track plays).
 *
 * `trackRenderId` is set by the server when an edit makes this video its own take of the song
 * (audioTiming.js), so choosing another take on the track cannot change the song under the edit.
 * It counts only together with `trackId`.
 */
export const SONG_SOURCE_FIELDS = Object.freeze(['trackId', 'trackRenderId', 'uploadedAudioFilename']);

/** Whether two records play the same song file, as far as the records themselves say. */
export const sameSongSource = (a, b) => SONG_SOURCE_FIELDS.every((key) => (a?.[key] ?? null) === (b?.[key] ?? null));

/** The same comparison as one string, for a key held across an await. */
export const songSourceKey = (project) => SONG_SOURCE_FIELDS.map((key) => project?.[key] ?? '').join('\u0000');

/** `{ trackRenderId }` when the video plays its own take, else nothing: a hash of a video without one keeps its value. */
export const songTakeRef = (project) => (project?.trackId && project.trackRenderId ? { trackRenderId: project.trackRenderId } : {});

/** Basename of the project's song, given its linked `track` (null when unlinked); null when there is none, or its take is gone. */
export function songSourceFilename(project, track) {
  if (!project?.trackId) return project?.uploadedAudioFilename || null;
  if (!project.trackRenderId) return track?.audioFilename || null;
  return (track?.renders || []).find((render) => render.id === project.trackRenderId)?.audioFilename || null;
}
