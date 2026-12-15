/** Music Video asset handoff, MIDI transcription, rendering and render cache endpoints. */

import { request } from './apiCore.js';

// ---- External-asset handoff (#8965) ----
// Export the per-scene prompt/reference manifest for a tool PortOS doesn't
// drive (e.g. Midjourney), and import what was generated there. Import body:
// { provider, items: [{ kind, assetId, sceneId?, originalName? }] } where each
// asset was already stored through the gallery upload routes; resolves to
// { project, imported, skipped }.
export const getMusicVideoHandoff = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/handoff`, options);
// The downloadable ZIP counterpart (#8978) — manifest.json plus reference
// images and each scene's selected frame. Resolves to an ArrayBuffer; wrap it
// in downloadBlob(..., 'application/zip') to trigger the save.
export const getMusicVideoHandoffBundle = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/handoff/bundle`, {
  responseType: 'arraybuffer', ...options,
});
export const importMusicVideoHandoff = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/handoff/import`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});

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

// ---- Render (#1760, Phase 2) ----
// Kick off the master-bed render; resolves to { jobId }. Progress streams over
// the SSE URL below (subscribe with useSseProgress). cancel stops an in-flight job.
export const renderMusicVideoProject = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/render`, { method: 'POST', ...options });
// Read-only: resolves { jobId } of the project's live final render on this
// install (null when none) so a reloaded page can re-attach to its progress
// stream. Never starts a render — only the POST above does (#9940).
export const getMusicVideoActiveRender = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/render`, options);
// Read-only: resolves { jobs: [{ jobId, lane: 'image'|'video', sceneId, status }] }
// — the project's in-flight scene frame/clip renders on this install — so a
// reloaded board restores its spinners instead of allowing duplicate submits (#10154).
export const getMusicVideoSceneJobs = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scene-jobs`, options);
export const getMusicVideoCodeDocument = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/code/document`, options);
export const generateMusicVideoCode = (id, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/code/generate`, { method: 'POST', body: JSON.stringify(body), ...options });
export const regenerateMusicVideoCodeSection = (id, sectionId, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/code/sections/${encodeURIComponent(sectionId)}/regenerate`, {
    method: 'POST', body: JSON.stringify(body), ...options,
  });

// ---- Per-shot render segments ----
// Every shot's cache state for the composed final render:
// { available, error?, shots: [{ sceneId, state: 'rendered'|'stale', rendering, look, files }], outro, ready, total }.
export const getMusicVideoShotRenders = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/shot-renders`, options);
// Render one shot's segments into the cache; progress arrives on `music-video:shot-render`.
export const renderMusicVideoShot = (id, sceneId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/shots/${encodeURIComponent(sceneId)}/render`, { method: 'POST', ...options });
export const cancelMusicVideoShotRender = (id, sceneId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/shots/${encodeURIComponent(sceneId)}/render/cancel`, { method: 'POST', ...options });
// A rendered shot's silent segment, to play.
export const musicVideoShotRenderUrl = (id, name) =>
  `/api/music-video/${encodeURIComponent(id)}/shot-renders/${encodeURIComponent(name)}`;
// Per-shot final-look clip preview from the final render cache (or single-shot render on demand).
export const getMusicVideoShotFinalPreview = (id, sceneId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/final-preview`, options);
export const renderMusicVideoShotFinalPreview = (id, sceneId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/final-preview`, {
    method: 'POST', body: JSON.stringify({}), ...options,
  });
// The shots rendered so far stitched in order with the song (`light`: a phone copy):
// { name, light, durationSec, shots, totalShots, complete }. Play it at musicVideoShotRenderUrl(id, name).
// Mix the cold open's sound (shots before the song) and name the WAV to play before the song.
export const mixMusicVideoColdOpenAudio = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cold-open/audio`, { method: 'POST', body: JSON.stringify({}), ...options });
export const musicVideoColdOpenAudioUrl = (id, name) => `/api/music-video/${encodeURIComponent(id)}/cold-open/${encodeURIComponent(name)}`;
export const buildMusicVideoRenderPreview = (id, { light = false } = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/shot-renders/preview`, { method: 'POST', body: JSON.stringify({ light }), ...options });
// The video-wide film looks cached over the current takes:
// { available, error?, total, looks: [{ id, look, current, rendered, bytes }] }.
export const getMusicVideoFilmLooks = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/film-looks`, options);
export const deleteMusicVideoFilmLook = (id, lookId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/film-looks/${encodeURIComponent(lookId)}`, { method: 'DELETE', ...options });

// EventSource URL for a render job's progress stream (consumed by useSseProgress).
export const musicVideoRenderEventsUrl = (jobId) =>
  `/api/music-video/render/${encodeURIComponent(jobId)}/events`;

export const cancelMusicVideoRender = (jobId, options = {}) =>
  request(`/music-video/render/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });

// ---- Draft excerpt render (#8986) ----
// A director-chosen [startSec, endSec) window re-rendered through the same
// composed pipeline, plus a cut/cue contact sheet and timecoded review notes.
// Kickoff resolves to { jobId, excerptId }; progress streams over its OWN SSE
// URL (subscribe with useSseProgress / useSseJobSlot).
export const renderMusicVideoExcerpt = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/excerpt`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// #9280: the song windows most likely to work as a vertical social cut —
// { suggestions: [{ startSec, endSec, score, label, reasons }] }.
export const getMusicVideoSocialCuts = (id, { count, minSec, maxSec } = {}, options = {}) => {
  const params = new URLSearchParams();
  if (count != null) params.set('count', String(count));
  if (minSec != null) params.set('minSec', String(minSec));
  if (maxSec != null) params.set('maxSec', String(maxSec));
  const qs = params.toString();
  return request(`/music-video/${encodeURIComponent(id)}/social-cuts${qs ? `?${qs}` : ''}`, options);
};
