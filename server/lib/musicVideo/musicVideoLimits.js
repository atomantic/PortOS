/**
 * Music Video per-video sanity bounds (#16196): most subjects and visual references one video may hold.
 *
 * Far above real use so a director adding catalog items by hand is never blocked; the per-shot reference limit is enforced by each renderer, not here.
 */

export const MUSIC_VIDEO_MAX_SUBJECTS = 500;
export const MUSIC_VIDEO_MAX_VISUAL_REFERENCES = 500;

// Maximum gain (8 ≈ +18 dB) and latest start on the song for each layer.
export const MUSIC_VIDEO_AUDIO_LAYER_MAX_VOLUME = 8;
export const MUSIC_VIDEO_AUDIO_LAYER_MAX_START_SEC = 6 * 60 * 60;

export const MUSIC_VIDEO_DIRECTOR_NOTE_MAX = 2000;
