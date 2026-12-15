/** Music Video song preparation, analysis and lyric timing endpoints. */

import { request } from './apiCore.js';

// Run the offline analyzer on the project's audio and cache the result. Returns
// the updated project (with `audioAnalysis` populated).
export const analyzeMusicVideoProject = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/analyze`, {
  method: 'POST', ...options,
});

// Manual-tempo fallback: supply a known BPM + first-downbeat offset by ear
// when auto-detect caches `audioAnalysis.bpm === null` (see
// server/services/musicVideo/audioAnalysis.js for why). Returns the updated
// project with the same audioAnalysis shape the auto path produces.
export const setMusicVideoManualTempo = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/analyze/manual`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});

// Director's edit of the song map: a gapless {label,startSec,endSec}[] tiling the song.
export const setMusicVideoSections = (id, sections, options = {}) => request(`/music-video/${encodeURIComponent(id)}/analyze/sections`, {
  method: 'PATCH', body: JSON.stringify({ sections }), ...options,
});

// Re-cut the song map at the aligned lyric sheet's section boundaries.
export const setMusicVideoSectionsFromLyrics = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/analyze/sections/lyrics`, {
  method: 'POST', ...options,
});

// Autonomous shot planner (#1855, multi-shot #8964): tile each analyzed
// section with bounded shots (cut on lyric lines / phrases / beats) and seed
// them onto the board. `seedPrompts` (default true) also
// best-effort asks the active provider for a first-pass framePrompt/prompt
// per scene. Returns `{ project, scenesAdded, promptsSeeded, promptsSkippedReason, pacing }`.
export const planMusicVideoProject = (id, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/plan`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});

// Import timed lyric cues (#8964) from pasted LRC / SRT / WebVTT / plain lines.
// Body: { text, format?: 'auto'|'lrc'|'srt'|'text', mode?: 'replace'|'append' }.
// Resolves to { project, imported, format }.
// `edit: true` answers `{ edit, imported, … }` (the board edit result) instead of the project.
export const importMusicVideoLyrics = (id, body, { edit = false, ...options } = {}) => request(`/music-video/${encodeURIComponent(id)}/lyrics/import${edit ? '?edit=1' : ''}`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});

// Import the linked track's lyric sheet: its lines become the project's lyric
// cues and its `[Chorus]`/`[Spoken, close]` tags become lyric markers.
// Body `{ mode?: 'replace' | 'if-empty' }` — `if-empty` never replaces lines.
// Resolves to { project, imported, markers, skipped }.
export const importMusicVideoTrackLyrics = (id, body = {}, { edit = false, ...options } = {}) => request(`/music-video/${encodeURIComponent(id)}/lyrics/import-track${edit ? '?edit=1' : ''}`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});

// Re-read the song's Suno style (excluded styles included) from its song link.
// Resolves to { project, excludedStylesKnown }; also updates the linked track.
export const refreshMusicVideoSongStyleFromSuno = (id, url, options = {}) => request(`/music-video/${encodeURIComponent(id)}/song-style/suno`, {
  method: 'POST', body: JSON.stringify({ url }), ...options,
});

// Align director lyric lines to the vocal (#9074). Body `{}` aligns every line;
// `{ cueId }` re-aligns one line. Kickoff resolves to { jobId, reused? } (#10155):
// stages stream over SSE and the terminal `complete` frame carries the updated
// project. A request while one runs for the project returns that job. Runs only
// when the caller invokes it — there is no boot or import hook.
export const alignMusicVideoLyrics = (id, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/lyrics/align`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Analyze a newly attached song and start aligning never-aligned lyrics.
// Resolves `{ project, analyzed, alignJobId }`; follow the job with the align events URL.
// `refresh` also redoes the analysis and lyric timing that predate a take replaced in place (#14793).
export const prepareMusicVideoSong = (id, { refresh = false, ...options } = {}) => request(`/music-video/${encodeURIComponent(id)}/song/prepare`, {
  method: 'POST', ...(refresh ? { body: JSON.stringify({ refresh: true }) } : {}), ...options,
});
// Keep the old beat grid and lyric timing against a replaced take; resolves the presented project.
export const keepMusicVideoSongTiming = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/song/keep-timing`, {
  method: 'POST', ...options,
});
// The lyric timing playthrough page: the aligned words over a plain frame (same shape as the composition preview).
export const getMusicVideoLyricOverlayPreview = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/lyrics/overlay/preview`, options);
export const musicVideoLyricAlignEventsUrl = (jobId) =>
  `/api/music-video/lyrics/align/${encodeURIComponent(jobId)}/events`;
export const cancelMusicVideoLyricAlign = (jobId, options = {}) =>
  request(`/music-video/lyrics/align/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });
// Read-only: { alignment, separation, midi } live job ids (null when none) so a
// reloaded Setup reattaches instead of starting a new run.
export const getMusicVideoActiveJobs = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/active-jobs`, options);
