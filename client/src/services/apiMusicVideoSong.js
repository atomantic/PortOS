/** Music Video song preparation, revision, analysis and lyric timing endpoints. */

import { request } from './apiCore.js';

// Newest MIDI transcription per track — bounded projection for the Tracks page (#10203).
export const listMusicVideoMidiSources = (options = {}) => request('/music-video/midi-sources', options);

// Run the offline analyzer on the project's audio and cache the result. Returns
// the updated project (with `audioAnalysis` populated).
export const analyzeMusicVideoProject = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/analyze`, {
  method: 'POST', ...options,
});

// Manual-tempo fallback: supply a known BPM + first-downbeat offset by ear
// when auto-detect caches `audioAnalysis.bpm === null` (see
// server/lib/audioAnalysis.js for why). Returns the updated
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

// Optional vocal stem (#8977): a full-length vocal bounce on the master's
// timebase that performance shots are conditioned on. Both → the project.
export const uploadMusicVideoVocalStem = (id, file, options = {}) => {
  const body = new FormData();
  body.append('stem', file, file.name || 'vocal-stem');
  return request(`/music-video/${encodeURIComponent(id)}/vocal-stem`, { method: 'POST', body, ...options });
};
export const removeMusicVideoVocalStem = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/vocal-stem`, { method: 'DELETE', ...options });
// Separate the vocal out of the song with demucs and attach it as the stem.
// Kickoff resolves to { jobId }; the terminal `complete` frame carries the
// updated project. The first run installs demucs, so it can take minutes.
export const separateMusicVideoVocals = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/vocal-stem/separate`, { method: 'POST', body: '{}', ...options });
export const musicVideoVocalSeparationEventsUrl = (jobId) =>
  `/api/music-video/vocal-stem/separate/${encodeURIComponent(jobId)}/events`;
export const cancelMusicVideoVocalSeparation = (jobId, options = {}) =>
  request(`/music-video/vocal-stem/separate/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });

// ---- Timeline audio layers ----
// An audio file placed over the song at `startSec` → { project, layer }.
// Moving, re-levelling, muting, trimming or removing layers is a project PATCH of
// `audioLayers: [{ id, startSec?, volume?, muted?, label?, inSec?, outSec? }]` (one left out is removed;
// a null inSec/outSec clears that trim edge).
export const uploadMusicVideoAudioLayer = (id, file, { startSec = 0, ...options } = {}) => {
  const body = new FormData();
  body.append('file', file, file.name || 'audio');
  const at = Math.max(0, Math.round((Number(startSec) || 0) * 1000) / 1000);
  return request(`/music-video/${encodeURIComponent(id)}/audio-layers?${new URLSearchParams({ startSec: at })}`, { method: 'POST', body, ...options });
};

// Split a layer at song time `atSec` → { layers: [first, second], edit }; duplicate it at `atSec` → { layer, edit }.
// Both answer a board edit result (apply it with applyMusicVideoEdit) and are undone by the board's Undo.
export const splitMusicVideoAudioLayer = (id, layerId, atSec, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/audio-layers/${encodeURIComponent(layerId)}/split`, { method: 'POST', body: JSON.stringify({ atSec }), ...options });
export const duplicateMusicVideoAudioLayer = (id, layerId, atSec, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/audio-layers/${encodeURIComponent(layerId)}/duplicate`, { method: 'POST', body: JSON.stringify({ atSec }), ...options });
// Switch a voice-isolated layer back to the file it was isolated from → { layer, edit }.
export const restoreMusicVideoAudioLayerOriginal = (id, layerId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/audio-layers/${encodeURIComponent(layerId)}/use-original`, { method: 'POST', body: '{}', ...options });
// Isolate the voice in a layer's file with demucs (first run installs it). Kickoff resolves to { jobId };
// the terminal `complete` frame carries the updated project and the layer.
export const isolateMusicVideoAudioLayerVoice = (id, layerId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/audio-layers/${encodeURIComponent(layerId)}/isolate-voice`, { method: 'POST', body: '{}', ...options });
export const musicVideoLayerIsolationEventsUrl = (jobId) =>
  `/api/music-video/audio-layer-isolation/${encodeURIComponent(jobId)}/events`;
export const cancelMusicVideoLayerIsolation = (jobId, options = {}) =>
  request(`/music-video/audio-layer-isolation/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });

// ---- Audio → MIDI transcription (MuScriptor) ----
// Transcribe the project's source audio into a .mid via the local MuScriptor
// sidecar. Kickoff resolves to { jobId, model } (503 with an install hint when
// the runtime isn't provisioned). Progress streams over SSE; the terminal
// `complete` frame carries the server-persisted `midiTranscription` pointer.
export const transcribeMusicVideoMidi = (id, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/transcribe-midi`, {
    method: 'POST', body: JSON.stringify(body), ...options,
  });

// What shot planning and Cast & Sets read from the transcription (null facts without one).
export const getMusicVideoMidiPlanning = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/midi-planning`, options);

export const musicVideoMidiEventsUrl = (jobId) =>
  `/api/music-video/transcribe-midi/${encodeURIComponent(jobId)}/events`;

export const cancelMusicVideoMidiTranscription = (jobId, options = {}) =>
  request(`/music-video/transcribe-midi/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });

export const previewMusicVideoAudioTiming = (id, data, options = {}) => request(`/music-video/${encodeURIComponent(id)}/audio-timing/preview`, {
  method: 'POST', body: JSON.stringify(data), ...options,
});
export const applyMusicVideoAudioTiming = (id, data, options = {}) => request(`/music-video/${encodeURIComponent(id)}/audio-timing/apply`, {
  method: 'POST', body: JSON.stringify(data), ...options,
});

// Take `{ startSec, endSec }` out of the song and the edit. `preview: true` answers what would change and the `basis` to apply with.
export const removeMusicVideoSongRange = (id, data, options = {}) => request(`/music-video/${encodeURIComponent(id)}/audio-timing/remove-range`, {
  method: 'POST', body: JSON.stringify(data), ...options,
});

// Drafting is free; generation and candidate selection are separate explicit actions.
export const saveMusicVideoSongRevision = (id, fields, options = {}) => request(`/music-video/${encodeURIComponent(id)}/song-revision`, { method: 'POST', body: JSON.stringify(fields), ...options });
export const actOnMusicVideoSongRevision = (id, action, data, options = {}) => {
  const config = { method: 'POST', body: JSON.stringify(data), ...options };
  if (action === 'generate') return request(`/music-video/${encodeURIComponent(id)}/song-revision/generate`, config);
  if (action === 'cancel') return request(`/music-video/${encodeURIComponent(id)}/song-revision/cancel`, config);
  if (action === 'select') return request(`/music-video/${encodeURIComponent(id)}/song-revision/select`, config);
  return Promise.reject(new Error('Unknown song revision action'));
};

// Revise the song from a library track (an imported Suno link): saves the current edit as a cut, then starts the re-time job.
export const reviseMusicVideoSongFromTrack = (id, trackId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/song-revision/track`, { method: 'POST', body: JSON.stringify({ trackId }), ...options });
// Act on the shots a song revision flagged: `replan` (LLM), `remove` (cut shots) or `dismiss`.
export const actOnMusicVideoSongRevisionScenes = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/song-revision/scenes`, { method: 'POST', body: JSON.stringify(body), ...options });

export const verifyMusicVideoLyrics = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/lyrics/verify`, { method: 'POST', body: '{}', ...options });
export const musicVideoLyricVerifyEventsUrl = jobId => `/api/music-video/lyrics/verify/${encodeURIComponent(jobId)}/events`;
export const cancelMusicVideoLyricVerify = (jobId, options = {}) => request(`/music-video/lyrics/verify/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });
