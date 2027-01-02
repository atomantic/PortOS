/**
 * Music tracks (title, album/artist FKs, lyrics, prompt, gen metadata, audio-library pointer) + shared
 * music-library list + audio upload/attach + saving drawn-waveform and code-engine takes.
 */

import { queryString, request } from './apiCore.js';

// Static-asset URL for a track's audio bytes in the shared music library
// (data/music/). Not an API call — a plain href for <audio>/download links.
export const trackAudioUrl = (filename) => `/data/music/${encodeURIComponent(filename)}`;

export const measureTrackBeats = (filename, options = {}) => request(`/tracks/library/beats${queryString({ filename })}`, options);

// ---- Music tracks ----
// A track is a single song/recording — standalone or part of an album. It stores
// a pointer (`audioFilename`) into the shared music library; the bytes are
// uploaded/generated there. `options` lets a caller suppress request()'s
// auto-toast with `{ silent: true }`.
// Picker rows only — identity, duration, chosen audio, dates and compact active take details;
// no take history or lyrics. Use for any chooser that does not read other track fields.
export const listTrackSummaries = (options = {}) => request('/tracks', options);
export const searchTrackSummaries = (page, options = {}) => request(`/tracks${queryString(page)}`, options);
export const getTrack = (id, options = {}) => request(`/tracks/${encodeURIComponent(id)}`, options);
// What uses this track: `{ users: [{ kind, id, name }] }`. Music Videos and games by default;
// `all` reads every dependent, which is slower and is for the delete confirm.
export const getTrackUsage = (id, { all, ...options } = {}) => request(`/tracks/${encodeURIComponent(id)}/usage${all ? '?all=1' : ''}`, options);
export const createTrack = (data, requestOptions = {}) => request('/tracks', {
  method: 'POST',
  body: JSON.stringify(data),
  ...requestOptions,
});
export const updateTrack = (id, patch, requestOptions = {}) => request(`/tracks/${encodeURIComponent(id)}`, {
  method: 'PATCH',
  body: JSON.stringify(patch),
  ...requestOptions,
});
export const deleteTrack = (id, requestOptions = {}) => request(`/tracks/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...requestOptions,
});

export const getTrackIntel = (id, renderId, options = {}) => request(`/tracks/${encodeURIComponent(id)}/intel${queryString({ renderId })}`, options);
export const analyzeTrack = (id, renderId, body = {}, options = {}) => request(`/tracks/${encodeURIComponent(id)}/analyze${queryString({ renderId })}`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Meter readings for a take (loudness, true peak, spectral balance, stereo) and plain notes on them.
export const checkTrackMix = (id, renderId, body = {}, options = {}) => request(`/tracks/${encodeURIComponent(id)}/mix-check${queryString({ renderId })}`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const setTrackManualTempo = (id, renderId, tempo, options = {}) => request(`/tracks/${encodeURIComponent(id)}/analyze/manual${queryString({ renderId })}`, {
  method: 'POST', body: JSON.stringify(tempo), ...options,
});
export const setTrackSections = (id, renderId, sections, options = {}) => request(`/tracks/${encodeURIComponent(id)}/analyze/sections${queryString({ renderId })}`, {
  method: 'PATCH', body: JSON.stringify({ sections }), ...options,
});

// Synced lyrics (#23603). Cues are the aligned `{ cues, alignmentSource, audioFilename, updatedAt }` of one take (default: the active one).
export const getTrackLyricCues = (id, renderId, options = {}) => request(`/tracks/${encodeURIComponent(id)}/lyrics/cues${queryString({ renderId })}`, options);
// `line` is `{ id }` plus only the field that was edited (`text` or `startSec`), so an old list on screen cannot undo another edit.
export const saveTrackLyricLine = (id, renderId, line, options = {}) => request(`/tracks/${encodeURIComponent(id)}/lyrics/cues${queryString({ renderId })}`, {
  method: 'PUT', body: JSON.stringify({ line }), ...options,
});
// Detached alignment job → { jobId }; progress streams over SSE and ends in a `complete` frame carrying `lyricCues`.
export const startTrackLyricAlign = (id, body = {}, options = {}) => request(`/tracks/${encodeURIComponent(id)}/lyrics/align`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const trackLyricAlignEventsUrl = (jobId) => `/api/tracks/lyrics/align/${encodeURIComponent(jobId)}/events`;
export const cancelTrackLyricAlign = (jobId, options = {}) => request(`/tracks/lyrics/align/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });
// A plain href for the browser download of `format`: 'lrc' | 'srt' | 'vtt'.
export const trackLyricExportUrl = (id, format, renderId) => `/api/tracks/${encodeURIComponent(id)}/lyrics/export${queryString({ format, renderId })}`;

// Shared music library (uploaded + generated tracks under data/music/). Used to
// attach an existing track without re-uploading.
export const listMusicLibrary = (options = {}) => request('/tracks/library', options);

// Store a local audio file in the shared library without creating a Track.
export const uploadMusicLibraryFile = (file, options = {}) => {
  const body = new FormData();
  body.append('track', file, file.name);
  return request('/tracks/library/upload', { method: 'POST', body, ...options });
};

// --- YouTube import (#1945) — download + extract a track's audio via yt-dlp,
// land it in the shared library, and create a Track. Kickoff returns { jobId };
// progress streams over SSE (subscribe with useSseProgress). `trackId` adds the
// song to that track as a new take instead.
export const importTrackFromYoutube = (url, { trackId, ...options } = {}) => request('/tracks/import/youtube', {
  method: 'POST',
  body: JSON.stringify({ url, ...(trackId ? { trackId } : {}) }),
  ...options,
});
// A Suno song link: the song's audio plus the title, lyrics and style its page carries.
export const importTrackFromSuno = (url, { trackId, ...options } = {}) => request('/tracks/import/suno', {
  method: 'POST',
  body: JSON.stringify({ url, ...(trackId ? { trackId } : {}) }),
  ...options,
});

// Move a track's takes (and what references it) into `intoTrackId`, then delete it.
// → { track, renderIds, mergedTrackId }.
export const mergeTrack = (id, intoTrackId, options = {}) => request(`/tracks/${encodeURIComponent(id)}/merge`, {
  method: 'POST',
  body: JSON.stringify({ intoTrackId }),
  ...options,
});

export const trackImportEventsUrl = (jobId) =>
  `/api/tracks/import/${encodeURIComponent(jobId)}/events`;

export const cancelTrackImport = (jobId, options = {}) => request(`/tracks/import/${encodeURIComponent(jobId)}/cancel`, {
  method: 'POST',
  ...options,
});

// Attach an existing library track (by stored filename) to this track.
export const attachTrackAudio = (id, filename, requestOptions = {}) => request(`/tracks/${encodeURIComponent(id)}/audio/attach`, {
  method: 'POST',
  body: JSON.stringify({ filename }),
  ...requestOptions,
});

// --- Render history ----
// A track keeps every generated/uploaded take in `track.renders[]`. The active
// take is mirrored onto the top-level `audioFilename`/`engine`/`modelId`/
// `durationSec`. Both endpoints return `{ track }` (the updated record).

// Make a past render the active one (re-points the player + gen-metadata badges).
export const selectTrackRender = (id, renderId, requestOptions = {}) => request(
  `/tracks/${encodeURIComponent(id)}/renders/${encodeURIComponent(renderId)}/select`,
  { method: 'POST', ...requestOptions },
);

// The owner's thumb, note and name for one take: `{ rating?: 'up'|'down'|null, note?, title? }`.
export const updateTrackRender = (id, renderId, changes, requestOptions = {}) => request(
  `/tracks/${encodeURIComponent(id)}/renders/${encodeURIComponent(renderId)}`,
  { method: 'PATCH', body: JSON.stringify(changes), ...requestOptions },
);

// Remove a render from the history (the audio bytes stay in the shared library).
export const deleteTrackRender = (id, renderId, requestOptions = {}) => request(
  `/tracks/${encodeURIComponent(id)}/renders/${encodeURIComponent(renderId)}`,
  { method: 'DELETE', ...requestOptions },
);

// Upload an audio file (FormData with a `track` file field) into the library and
// attach it to this track. The caller builds the FormData; we pass it through as
// the request body so the multipart boundary header is set by the browser.
export const uploadTrackAudio = (id, formData, requestOptions = {}) => request(`/tracks/${encodeURIComponent(id)}/audio/upload`, {
  method: 'POST',
  body: formData,
  ...requestOptions,
});

// --- Chiptune scores (#2911) — prompt-based looping 8-bit background music.

// Generate (or iterate on) the track's chiptune score with an AI provider.
// `body`: { prompt, providerId?, model?, fresh? }.
export const generateTrackChiptune = (id, body, requestOptions = {}) => request(`/tracks/${encodeURIComponent(id)}/chiptune/generate`, {
  method: 'POST',
  body: JSON.stringify(body),
  ...requestOptions,
});

// Render the current score into the shared music library as a looping take.
export const renderTrackChiptune = (id, requestOptions = {}) => request(`/tracks/${encodeURIComponent(id)}/chiptune/render`, {
  method: 'POST',
  ...requestOptions,
});

// Publish the current score into a managed app's repo (OGG + score JSON).
// `body`: { appId, subdir?, slug? }.
export const publishTrackChiptune = (id, body, requestOptions = {}) => request(`/tracks/${encodeURIComponent(id)}/chiptune/publish`, {
  method: 'POST',
  body: JSON.stringify(body),
  ...requestOptions,
});

// Have the LLM DRAW the music as a wave sketch (server/lib/waveSketch.js) and
// store it on the track (`waveSketch`/`waveSketchPrompt`, #8376).
// `body`: { description, lyrics?, guidance?, durationSec?, revise? (redraw the
// stored sketch), providerId?, model?, effort? } → { sketch, llm, track }.
export const drawTrackWaveform = (id, body, requestOptions = {}) => request(`/tracks/${encodeURIComponent(id)}/waveform/draw`, {
  method: 'POST',
  body: JSON.stringify(body),
  ...requestOptions,
});

// Render the track's STORED wave sketch into the shared music library as the
// track's active take. `body`: { prompt?, title? } → { track, filename, durationSec }.
export const renderTrackWaveform = (id, body, requestOptions = {}) => request(`/tracks/${encodeURIComponent(id)}/waveform/render`, {
  method: 'POST',
  body: JSON.stringify(body),
  ...requestOptions,
});

// Save a take recorded from the code engine's sandboxed player. `formData`
// carries the WAV as a `track` file plus optional `prompt`/`title` fields.
// → { track, filename, durationSec }.
export const renderTrackCode = (id, formData, requestOptions = {}) => request(`/tracks/${encodeURIComponent(id)}/code/render`, {
  method: 'POST',
  body: formData,
  ...requestOptions,
});

// Save a finished SuperCollider preview as the active take. The server reads
// the audio and provenance (source, hash, seed, runtime) from its own preview
// store, so only the job id and optional prompt/title travel. → { track, filename, durationSec }.
export const saveSuperColliderTake = (id, body, requestOptions = {}) => request(`/tracks/${encodeURIComponent(id)}/supercollider/take`, {
  method: 'POST',
  body: JSON.stringify(body),
  ...requestOptions,
});

// Caps come from the server leaf so client inputs and the server sanitizer can't drift.
export { TITLE_MAX as TRACK_TITLE_MAX, LYRICS_MAX as TRACK_LYRICS_MAX, PROMPT_MAX as TRACK_PROMPT_MAX, RENDER_NOTE_MAX as TRACK_TAKE_NOTE_MAX } from '../../../server/lib/trackLimits.js';

// Songs saved as code takes, newest first, for the code studio's library.
// `{ q, language, limit, offset }` → { items: [{ trackId, renderId, title, language, tempoBpm, durationSec, savedAt }], total, limit, offset }.
// Rows carry no source: open one with `getTrack(trackId)` and read the take's `codeProvenance.source`.
export const listCodeSongs = (query = {}, options = {}) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  const suffix = params.toString();
  return request(`/tracks/code-songs${suffix ? `?${suffix}` : ''}`, options);
};

export const renderChimeraVoice = (phrase, options = {}) => request('/tracks/code/chimera', {
  method: 'POST', body: JSON.stringify(phrase), responseType: 'blob', ...options,
});

// Demucs stem separation targets the active audio unless a render id is supplied.
export const listTrackStems = (id, renderId, options = {}) => request(
  `/tracks/${encodeURIComponent(id)}/stems${renderId ? `?renderId=${encodeURIComponent(renderId)}` : ''}`,
  options,
);

export const separateTrackStems = (id, body, options = {}) => request(
  `/tracks/${encodeURIComponent(id)}/stems/separate`,
  { method: 'POST', body: JSON.stringify(body), ...options },
);

export const trackStemEventsUrl = (jobId) => `/api/tracks/stems/separate/${encodeURIComponent(jobId)}/events`;

export const cancelTrackStems = (jobId, options = {}) => request(
  `/tracks/stems/separate/${encodeURIComponent(jobId)}/cancel`,
  { method: 'POST', ...options },
);
