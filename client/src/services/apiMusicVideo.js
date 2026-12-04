/**
 * Music Video projects + scene board + audio analysis.
 *
 * Includes render cleanup inventory/apply with optional unused film-look purging, and shot color-match
 * measure, take correction and group reference.
 */

import { createBlenderFilmApi } from './apiBlenderFilm.js';
import { request } from './apiCore.js';

const clipRefinementPath = (id, sceneId, sourceId) =>
  `/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/clips/${encodeURIComponent(sourceId)}/refine`;
export const getClipRefinementOptions = (id, sceneId, sourceId, options = {}) => request(clipRefinementPath(id, sceneId, sourceId), options);
export const refineMusicVideoClip = (id, sceneId, sourceId, body, options = {}) => request(clipRefinementPath(id, sceneId, sourceId), {
  method: 'POST', body: JSON.stringify(body), ...options,
});

const greyboxMotionPath = (id, sceneId) =>
  `/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/greybox-motion`;
export const startMusicVideoGreyboxMotion = (id, sceneId, body, options = {}) => request(greyboxMotionPath(id, sceneId), {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const getMusicVideoGreyboxMotion = (id, sceneId, options = {}) => request(greyboxMotionPath(id, sceneId), options);
export const musicVideoGreyboxMotionEventsUrl = (id, sceneId, jobId) =>
  `/api${greyboxMotionPath(id, sceneId)}/${encodeURIComponent(jobId)}/events`;
export const cancelMusicVideoGreyboxMotion = (id, sceneId, jobId, options = {}) => request(
  `${greyboxMotionPath(id, sceneId)}/${encodeURIComponent(jobId)}`, { method: 'DELETE', ...options },
);

// The selected clip cut to the frames the shot plays → { scene, take, selected, video, keptFrames, totalFrames }.
export const trimMusicVideoClipToShot = (id, sceneId, sourceId, options = {}) => request(
  `/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/clips/${encodeURIComponent(sourceId)}/trim-to-shot`,
  { method: 'POST', body: JSON.stringify({}), ...options },
);

export const getMusicVideoMakingOfCatalog = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/catalog`, options);
export const previewMusicVideoMakingOf = (selection, options = {}) => request('/music-video/making-of/preview', {
  method: 'POST', body: JSON.stringify(selection), ...options,
});
export const exportMusicVideoMakingOf = (selection, options = {}) => request('/music-video/making-of/export', {
  method: 'POST', body: JSON.stringify(selection), responseType: 'arraybuffer', ...options,
});
export const captureMusicVideoMakingOfItem = (id, item, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/items`, {
  method: 'POST', body: JSON.stringify(item), ...options,
});
export const updateMusicVideoMakingOfItem = (id, itemId, patch, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/items/${encodeURIComponent(itemId)}`, {
  method: 'PATCH', body: JSON.stringify(patch), ...options,
});
export const deleteMusicVideoMakingOfItem = (id, itemId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/items/${encodeURIComponent(itemId)}`, {
  method: 'DELETE', ...options,
});
export const createMusicVideoMakingOfPost = (id, post, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/posts`, {
  method: 'POST', body: JSON.stringify(post), ...options,
});
export const updateMusicVideoMakingOfPost = (id, postId, patch, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/posts/${encodeURIComponent(postId)}`, {
  method: 'PATCH', body: JSON.stringify(patch), ...options,
});
export const deleteMusicVideoMakingOfPost = (id, postId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/posts/${encodeURIComponent(postId)}`, {
  method: 'DELETE', ...options,
});
export const getMusicVideoMakingOfXDrafts = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/x-drafts`, options);
export const prepareMusicVideoMakingOfXDraft = (id, postId, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/posts/${encodeURIComponent(postId)}/x-draft`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const discardMusicVideoMakingOfXDraft = (id, draftId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/x-drafts/${encodeURIComponent(draftId)}`, {
  method: 'DELETE', ...options,
});

// Music Video production mode (#1760). Director scene-board project CRUD + the
// offline beat/tempo/section analysis. `options` lets a caller suppress
// request()'s auto-toast with `{ silent: true }` when it owns its own error UI.

// Bounded, newest-first summary page (#10169) — `{ items, total, nextCursor }`
// for the index and header picker, never the full project records.
export const listMusicVideoProjectSummaries = ({ cursor, limit, statusFilter, q } = {}, options = {}) => {
  const query = new URLSearchParams({ summary: '1' });
  if (limit != null) query.set('limit', String(limit));
  if (cursor != null) query.set('cursor', String(cursor));
  if (statusFilter) query.set('statusFilter', statusFilter);
  if (q) query.set('q', q);
  return request(`/music-video?${query}`, options);
};
/** Newest-first project identities for pickers that do not render card state. */
export const listMusicVideoProjectPicker = ({ cursor, limit } = {}, options = {}) => {
  const query = new URLSearchParams();
  if (limit != null) query.set('limit', String(limit));
  if (cursor != null) query.set('cursor', String(cursor));
  return request(`/music-video/picker?${query}`, options);
};
/** Version picker reads only the selected lineage, including siblings outside the project picker page. */
export async function listMusicVideoProjectVersions(rootId, options = {}) {
  const versions = new Map();
  const query = new URLSearchParams({ summary: '1', versionRoot: rootId, limit: '100' });
  let cursor;
  do {
    if (cursor != null) query.set('cursor', cursor);
    const page = await request(`/music-video?${query}`, options);
    for (const version of page.items) versions.set(version.id, version);
    if (cursor != null && page.nextCursor === cursor) throw new Error('Version list did not advance');
    cursor = page.nextCursor;
  } while (cursor != null);
  return [...versions.values()];
}
export const getMusicVideoCatalogCompletion = (ingredientIds, options = {}) => {
  const query = new URLSearchParams(ingredientIds.map(id => ['ingredientId', id]));
  return request(`/music-video/catalog-completion?${query}`, options);
};
// Live `{ id, name }` rows for the sidebar's Music Video sub-nav.
export { listMusicVideoProjectNames } from './apiNavNames.js';
// Built-in character styles a project loads through `concept.characterStyleId`,
// each with this install's character sheet (`referenceImageId`, or null).
export const listMusicVideoCharacterStyles = (options = {}) => request('/music-video/character-styles', options);
export const setMusicVideoCharacterStyleReference = (id, imageId, options = {}) => request(`/music-video/character-styles/${encodeURIComponent(id)}/reference`, {
  method: 'PUT', body: JSON.stringify({ imageId }), ...options,
});
// Newest MIDI transcription per track — bounded projection for the Tracks page (#10203).
export const listMusicVideoMidiSources = (options = {}) => request('/music-video/midi-sources', options);
export const createMusicVideoProject = (data, options = {}) => request('/music-video', {
  method: 'POST', body: JSON.stringify(data), ...options,
});
export const cloneMusicVideoProject = (id, data = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/clone`, {
  method: 'POST', body: JSON.stringify(data), ...options,
});
// `edit: true` asks for the board edit result (`{ edit }`) where the patch allows it; the reply
// is otherwise the whole project, so check `reply.edit` before relying on either.
export const updateMusicVideoProject = (id, patch, { edit = false, ...options } = {}) => request(`/music-video/${encodeURIComponent(id)}${edit ? '?edit=1' : ''}`, {
  method: 'PATCH', body: JSON.stringify(patch), ...options,
});
export const measureMusicVideoColorMatch = (id, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/color-match/measure`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const updateMusicVideoTakeColorMatch = (id, sceneId, takeId, patch, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/takes/${encodeURIComponent(takeId)}/color-match`, {
  method: 'PATCH', body: JSON.stringify(patch), ...options,
});
export const setMusicVideoColorMatchReference = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/color-match/reference`, {
  method: 'PUT', body: JSON.stringify(body), ...options,
});
export const labelMusicVideoReferencesFromCatalog = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/references/catalog-labels`, {
  method: 'POST', ...options,
});
export const getMusicVideoStoryContext = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/context`, options);
export const saveMusicVideoStorySummary = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/summary`, {
  method: 'PUT', body: JSON.stringify(body), ...options,
});
export const proposeMusicVideoStory = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/propose`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Ask AI about a batch of shots, in either direction. Body: { providerId, model?, effort?, executionOptions?, direction, sceneIds, instruction?, preview? }. Nothing is saved.
export const proposeMusicVideoShotSheet = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/shot-sheet/propose`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// A previz edit proposal (world, timeline, vehicles, cuts, colors, camera styles); nothing is saved.
export const proposeMusicVideoPrevizEdit = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/previz/propose`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Draft the Cast guide, Environment guide and Visual language from the story summary.
// Body: { providerId, model?, effort?, executionOptions?, instruction?, preview? }. Nothing is saved.
export const proposeMusicVideoArtGuides = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/art-guides`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Research and seed (#14822): 202 { status: 'running' }; the result arrives as `music-video:research-seed`.
export const startMusicVideoSceneResearch = (id, sceneId, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/research-seed`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const startMusicVideoCameoResearch = (id, cameoId, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/research-seed`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const applyMusicVideoStory = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/apply`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const applyMusicVideoStoryBeats = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/beats`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Mark the project finished outside PortOS (or clear it); returns the presented project.
export const setMusicVideoFinishedOutside = (id, { finished, note } = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/finished-outside`, {
  method: 'PUT', body: JSON.stringify({ finished, ...(note ? { note } : {}) }), ...options,
});
/** `state`: 'complete' | 'in-progress' marks the project; 'auto' lets its final render decide again. */
export const setMusicVideoCompletion = (id, state, options = {}) => request(`/music-video/${encodeURIComponent(id)}/completion`, {
  method: 'PUT', body: JSON.stringify({ state }), ...options,
});
export const deleteMusicVideoProject = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}`, {
  method: 'DELETE', ...options,
});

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

// ---- Director scene board ----
export const addMusicVideoScene = (id, scene, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes`, {
  method: 'POST', body: JSON.stringify(scene), ...options,
});
// The shot card's frame and clip (#15583). The server resolves the shot's references.
export const renderMusicVideoSceneFrame = (id, sceneId, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/frame`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const renderMusicVideoSceneClip = (id, sceneId, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/clip`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// #14241: queue one planned sequence run (its scenes in timeline order) as a single timed fal request.
export const renderMusicVideoSequence = (id, sceneIds, options = {}) => request(`/music-video/${encodeURIComponent(id)}/sequence-coverage/render`, {
  method: 'POST', body: JSON.stringify({ sceneIds }), ...options,
});
// #16128: one hosted take across consecutive shots. `dryRun: true` returns the prompt, references and price only.
export const musicVideoSequenceTake = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/sequence-takes`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// #16136: tick or clear shots for the final-resolution upgrade; returns `{ scenes, counts }`.
export const approveMusicVideoFinal = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes/approve-final`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// #16136: upgrade approved draft shots (`method: upscale | rerender`); `dryRun: true` returns the plan and price only.
export const upgradeMusicVideoShots = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/upgrade`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const updateMusicVideoScene = (id, sceneId, patch, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}`, {
    method: 'PATCH', body: JSON.stringify(patch), ...options,
  });
export const deleteMusicVideoScene = (id, sceneId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}`, {
    method: 'DELETE', ...options,
  });
export const reorderMusicVideoScenes = (id, sceneIds, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/reorder`, {
    method: 'POST', body: JSON.stringify({ sceneIds }), ...options,
  });
// A non-repeating run of wipes on the cuts out of `count` shots from `fromSceneId` → { scenes, updatedAt }.
export const varyMusicVideoWipes = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/vary-wipes`, { method: 'POST', body: JSON.stringify(body), ...options });
export const previewMusicVideoPacingRecut = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/pacing-recut`, options);
export const recutMusicVideoToPacing = (id, revision, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/pacing-recut`, { method: 'POST', body: JSON.stringify({ revision }), ...options });
// Split a shot its backend cannot render in one take on lyric/phrase
// boundaries (#8977) → { project, scenes }. `backend` omitted = project pin.
// `atSec` cuts it in two at that song time instead.
export const splitMusicVideoScene = (id, sceneId, backend, { atSec = null, ...options } = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/split`, {
    method: 'POST', body: JSON.stringify({ ...(backend ? { backend } : {}), ...(atSec != null ? { atSec } : {}) }), ...options,
  });
// Cut the board on sung words over the chosen lyric lines (#14820) → { project, scenes, skipped, laidOut }.
// `mode` is 'phrase' (one shot per comma phrase) or 'word'. A board with no timed shots gets them laid out (`laidOut`).
export const cutMusicVideoScenesOnLyrics = (id, { cueIds, mode }, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/cut-on-lyrics`, {
    method: 'POST', body: JSON.stringify({ cueIds, mode }), ...options,
  });
// Join a scene with the next one, the inverse of split → { project, scene }.
export const mergeMusicVideoNextScene = (id, sceneId, backend, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/merge-next`, {
    method: 'POST', body: JSON.stringify(backend ? { backend } : {}), ...options,
  });
// Merge a scene over the previous one: it starts where that one did, which is removed → { project, scene }.
export const mergeMusicVideoPreviousScene = (id, sceneId, backend, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/merge-previous`, {
    method: 'POST', body: JSON.stringify(backend ? { backend } : {}), ...options,
  });
// Move a shot's start; the shot before ends there too → { project, scene, previous }.
export const moveMusicVideoSceneStart = (id, sceneId, startSec, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/start`, {
    method: 'POST', body: JSON.stringify({ startSec }), ...options,
  });
// Move a shot's end; the next shot starts there too, growing or shrinking → { project, scene, next }.
export const moveMusicVideoSceneEnd = (id, sceneId, endSec, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/end`, {
    method: 'POST', body: JSON.stringify({ endSec }), ...options,
  });
// Undo the most recent structural or timing board edit (merge, split, delete, reorder, retime) → { undone, edit }.
export const undoMusicVideoBoardEdit = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/undo`, {
    method: 'POST', ...options,
  });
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
  return request(`/music-video/${encodeURIComponent(id)}/audio-layers?startSec=${at}`, { method: 'POST', body, ...options });
};

// ---- Scene takes (#8965) ----
// Every render/import for a scene slot is an immutable take; the scene's
// referenceImageId / videoHistoryId is the explicit selection among them.
// addMusicVideoSceneTake body: { kind: 'image'|'video', assetId, source?, provider?, originalName? }
// → { scene, take }. select / review resolve to the updated scene.
const takesPath = (id, sceneId) => `/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/takes`;
export const addMusicVideoSceneTake = (id, sceneId, body, options = {}) => request(takesPath(id, sceneId), {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const selectMusicVideoSceneTake = (id, sceneId, takeId, options = {}) => {
  const { expectedSelectedAssetId, ...rest } = options;
  return request(`${takesPath(id, sceneId)}/${encodeURIComponent(takeId)}/select`, {
    method: 'POST', ...(expectedSelectedAssetId !== undefined ? { body: JSON.stringify({ expectedSelectedAssetId }) } : {}), ...rest,
  });
};
// The project's unused stills and clips (the shot card's "Swap from unused") → { collectionId, items }.
export const getMusicVideoMediaPool = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/media-pool`, options);
/** Swap's prompt search: `{ items: [{ kind, assetId }] }`, the pool items whose prompts hold every word. */
export const searchMusicVideoMediaPool = (id, q, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/media-pool/search?q=${encodeURIComponent(q)}`, options);
/** The credits ending's suggested lines for a video (song, artist, director, album): `{ credits }`. */
export const getMusicVideoCreditsPrefill = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/credits-prefill`, options);
/** The cutting room floor outro's tally for a video: `{ stats }`. */
export const getMusicVideoOutroStats = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/stats-outro`, options);
// Asset manager: mark unused pool items ★ 'ingredient' / ✕ 'bad' (null clears) → { assetMarks }.
export const markMusicVideoPoolAssets = (id, items, mark, options = {}) => {
  const { keepInUse, expectedMark, ...rest } = options;
  return request(`/music-video/${encodeURIComponent(id)}/media-pool/marks`, {
    method: 'PATCH',
    body: JSON.stringify({ items, mark, ...(keepInUse !== undefined ? { keepInUse } : {}), ...(expectedMark !== undefined ? { expectedMark } : {}) }),
    ...rest,
  });
};
// Asset manager: delete unused pool items from the media library → { deleted }.
export const deleteMusicVideoPoolAssets = (id, items, options = {}) => request(`/music-video/${encodeURIComponent(id)}/media-pool/delete`, {
  method: 'POST', body: JSON.stringify({ items }), ...options,
});
// Asset manager: file another video's whole pool (an earlier draft) into this one → { added, total, items }.
export const importMusicVideoPool = (id, fromProjectId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/media-pool/import`, {
  method: 'POST', body: JSON.stringify({ fromProjectId }), ...options,
});
// Asset manager: library stills and clips whose prompts hold every word, not in this video yet → { items, more }.
export const searchMusicVideoLibrary = (id, q, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/media-pool/library?q=${encodeURIComponent(q)}`, options);
// Asset manager: file library stills and clips into this video → { added, items }.
export const addMusicVideoLibraryMedia = (id, items, options = {}) => request(`/music-video/${encodeURIComponent(id)}/media-pool/add`, {
  method: 'POST', body: JSON.stringify({ items }), ...options,
});
// Put a pool still or clip on a shot as its selection; `withAssetId` brings its partner → { scene }.
export const placeMusicVideoPoolItem = (id, sceneId, body, options = {}) => request(`${takesPath(id, sceneId)}/use`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Start a shot from the previous shot's last on-screen frame → { scene, frame }.
export const continueMusicVideoSceneFromPrevious = (id, sceneId, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/continue-from-previous`, {
    method: 'POST', body: JSON.stringify(body), ...options,
  });
// End a shot on the next shot's first on-screen frame → { scene, frame, edit }.
export const endMusicVideoSceneFromNext = (id, sceneId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/end-from-next`, { method: 'POST', ...options });
// The shot's start frame becomes its end frame and the end frame its start, prompts included → the scene.
export const swapMusicVideoSceneFrames = (id, sceneId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/swap-frames`, { method: 'POST', ...options });
// Move one of the shot's unused takes to another shot → { scene, target, take, edit }.
export const moveMusicVideoSceneTake = (id, sceneId, takeId, toSceneId, options = {}) =>
  request(`${takesPath(id, sceneId)}/${encodeURIComponent(takeId)}/move`, { method: 'POST', body: JSON.stringify({ toSceneId }), ...options });
export const rejectUnusedMusicVideoSceneTakes = (id, sceneId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/takes/reject-unused`, { method: 'POST', ...options });
export const reviewMusicVideoSceneTake = (id, sceneId, takeId, review, options = {}) =>
  request(`${takesPath(id, sceneId)}/${encodeURIComponent(takeId)}`, {
    method: 'PATCH', body: JSON.stringify(review), ...options,
  });

// A vision model checks one frame take against its shot → the scene.
export const checkMusicVideoSceneTake = (id, sceneId, takeId, options = {}) =>
  request(`${takesPath(id, sceneId)}/${encodeURIComponent(takeId)}/check`, { method: 'POST', ...options });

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
// ---- Publishing kit (#9281) ----
// Build: platform encodes, thumbnails, captions and chapters from the final
// render → { jobId } (progress over its own SSE URL). Copy: one provider draft,
// then per-field edits; both resolve to { project }.
export const getMusicVideoPublishCropPreview = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/crop-preview`, options);
export const buildMusicVideoPublishKit = (id, { crop, loudnessPreset, vertical, ...options } = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/build`, {
    method: 'POST',
    ...(crop || loudnessPreset !== undefined || vertical ? {
      body: JSON.stringify({ ...(crop ? { crop } : {}), ...(loudnessPreset !== undefined ? { loudnessPreset } : {}), ...(vertical ? { vertical } : {}) }),
    } : {}),
    ...options,
  });
export const musicVideoPublishKitEventsUrl = (jobId) => `/api/music-video/publish-kit/${encodeURIComponent(jobId)}/events`;
export const cancelMusicVideoPublishKit = (jobId, options = {}) =>
  request(`/music-video/publish-kit/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });
export const draftMusicVideoPublishCopy = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/copy`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
export const getMusicVideoPromotionPlan = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish/promotion-plan`, options);
export const planMusicVideoPromotion = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish/promotion-plan`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
export const updateMusicVideoPublishCopy = (id, patch, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/copy`, { method: 'PATCH', body: JSON.stringify(patch || {}), ...options });
// The YouTube thumbnail: a source cropped 16:9 with the title in the cover's lettering; DELETE goes back to the best video frame.
export const composeMusicVideoYoutubeThumbnail = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/youtube-thumbnail`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
export const clearMusicVideoYoutubeThumbnail = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/youtube-thumbnail`, { method: 'DELETE', ...options });
// "Paint the title" with the image model: the exact prompt and its additions, then the queued job
// (the result arrives over the `music-video:cover-art` socket event).
export const previewMusicVideoThumbnailPaint = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/youtube-thumbnail/paint/preview`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
export const paintMusicVideoYoutubeThumbnail = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/youtube-thumbnail/paint`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
// Variants kept for YouTube's Test & Compare (up to three).
export const addMusicVideoThumbnailTest = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/youtube-thumbnail/tests`, { method: 'POST', ...options });
export const removeMusicVideoThumbnailTest = (id, filename, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/youtube-thumbnail/tests/${encodeURIComponent(filename)}`, { method: 'DELETE', ...options });
// Release cover art: compose from a source image, or queue a fresh source
// (the result arrives over the `music-video:cover-art` socket event).
export const composeMusicVideoCoverArt = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/cover-art`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
export const designMusicVideoCoverArt = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/cover-art/design`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
export const generateMusicVideoCoverArt = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/cover-art/generate`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
// Lettering controls (#10345): `design` is any subset of the cover design, merged over the song's; recomposes at once.
export const saveMusicVideoCoverDesign = (id, design, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/cover-art/design`, { method: 'PUT', body: JSON.stringify({ design }), ...options });
// One saved cover design per artist, and the typefaces the director uploaded (#10345).
export const getMusicVideoArtistStyles = (options = {}) => request('/music-video/publish/artist-styles', options);
export const saveMusicVideoArtistStyle = (body, options = {}) =>
  request('/music-video/publish/artist-styles', { method: 'PUT', body: JSON.stringify(body), ...options });
export const deleteMusicVideoArtistStyle = (name, options = {}) =>
  request(`/music-video/publish/artist-styles?name=${encodeURIComponent(name)}`, { method: 'DELETE', ...options });
export const getMusicVideoCoverFonts = (options = {}) => request('/music-video/publish/cover-fonts', options);
export const uploadMusicVideoCoverFont = (file, options = {}) => {
  const body = new FormData();
  body.append('font', file, file.name || 'font');
  return request('/music-video/publish/cover-fonts', { method: 'POST', body, ...options });
};
export const deleteMusicVideoCoverFont = (id, options = {}) =>
  request(`/music-video/publish/cover-fonts/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
export const musicVideoCoverFontUrl = (id) => `/api/music-video/publish/cover-fonts/${encodeURIComponent(id)}/file`;
// ---- Posting (#9282) ----
// Prepare fills the platform's post in the PortOS Browser → { draftId, target,
// summary, screenshot }. Manual posting is handled outside this wrapper.
export const prepareMusicVideoPublishDraft = (id, target, options = {}, reqOptions = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish/${encodeURIComponent(target)}/prepare`, { method: 'POST', body: JSON.stringify(options || {}), ...reqOptions });
// What Fill draft would post, read-only → { ready, parts: [{ label, text }] } or { ready: false, problem }.
export const previewMusicVideoPublishPost = (id, target, options = {}, reqOptions = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish/${encodeURIComponent(target)}/preview`, { method: 'POST', body: JSON.stringify(options || {}), ...reqOptions });
// A project's live drafts (state 'open' | 'closed') so a reloaded card rehydrates → { drafts }.
export const getMusicVideoPublishDrafts = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish/drafts`, options);
export const discardMusicVideoPublishDraft = (id, draftId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish/drafts/${encodeURIComponent(draftId)}`, { method: 'DELETE', ...options });
// Where the director posts (#9287): { platforms, history } and platform toggles;
// a post's link, reception and notes → { project, post }.
export const getMusicVideoPublishPlatforms = (options = {}) => request('/music-video/publish/platforms', options);
export const updateMusicVideoPublishPlatforms = (patch, options = {}) =>
  request('/music-video/publish/platforms', { method: 'PUT', body: JSON.stringify(patch || {}), ...options });
export const recordMusicVideoPublishPost = (id, target, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish/posts/${encodeURIComponent(target)}`, { method: 'PUT', body: JSON.stringify(body || {}), ...options });
// Undo a platform's "done" (PortOS's record only) → { project }.
export const removeMusicVideoPublishPost = (id, target, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish/posts/${encodeURIComponent(target)}`, { method: 'DELETE', ...options });
// Cross-links between the release's posts: whether new drafts list the others
// → { project }, and filling a posted platform's edit with the links it lacks
// → { target, links, summary, screenshot } (the director saves it there).
export const setMusicVideoPublishCrossLinks = (id, enabled, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish/cross-links`, { method: 'PUT', body: JSON.stringify({ enabled }), ...options });
export const prepareMusicVideoCrossLinkEdit = (id, target, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish/${encodeURIComponent(target)}/cross-links`, { method: 'POST', body: '{}', ...options });
export const musicVideoExcerptRenderEventsUrl = (jobId) =>
  `/api/music-video/excerpt/${encodeURIComponent(jobId)}/events`;
export const cancelMusicVideoExcerptRender = (jobId, options = {}) =>
  request(`/music-video/excerpt/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });
export const deleteMusicVideoExcerpt = (id, excerptId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/excerpt/${encodeURIComponent(excerptId)}`, { method: 'DELETE', ...options });
// Body: { atSec, note, verdict? } → { project, note }.
export const addMusicVideoExcerptNote = (id, excerptId, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/excerpt/${encodeURIComponent(excerptId)}/notes`, {
    method: 'POST', body: JSON.stringify(body), ...options,
  });
// Body: any of { atSec, note, verdict } → { project, note }.
export const updateMusicVideoExcerptNote = (id, excerptId, noteId, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/excerpt/${encodeURIComponent(excerptId)}/notes/${encodeURIComponent(noteId)}`, {
    method: 'PATCH', body: JSON.stringify(body), ...options,
  });
export const deleteMusicVideoExcerptNote = (id, excerptId, noteId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/excerpt/${encodeURIComponent(excerptId)}/notes/${encodeURIComponent(noteId)}`, {
    method: 'DELETE', ...options,
  });

// ---- Selective section revision (#8987) ----
// Reject a reviewed draft's flagged sections and regenerate only those.
// Start body: { sceneIds? } → { project, revision, skippedSceneIds }.
export const startMusicVideoRevision = (id, excerptId, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/excerpt/${encodeURIComponent(excerptId)}/revisions`, {
    method: 'POST', body: JSON.stringify(body), ...options,
  });
// → { project, revision, needsGeneration, generating, render: { jobId, excerptId } | null }.
export const resumeMusicVideoRevision = (id, revisionId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}/resume`, { method: 'POST', ...options });
export const cancelMusicVideoRevision = (id, revisionId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}/cancel`, { method: 'POST', ...options });
// A generation kickoff that failed before reaching the queue (#9011): clears
// the section's claim so the next resume hands it out again immediately
// instead of waiting out the lease. Body: { sceneId } → { project, revision }.
export const releaseMusicVideoRevisionSection = (id, revisionId, sceneId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}/release`, {
    method: 'POST', body: JSON.stringify({ sceneId }), ...options,
  });

// ---- Opt-in automatic review/retries (#8988) ----
// Start body: { startSec, endSec, limits: { maxAttempts, maxGenerations }, providerId?, model? }
// → { project, run }. The run then advances server-side and reports over the
// `music-video:auto-review` socket event.
export const startMusicVideoAutoReview = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/auto-reviews`, { method: 'POST', body: JSON.stringify(body), ...options });
// Body: { limits?: { maxAttempts?, maxGenerations? } } — optionally RAISES the limits.
export const resumeMusicVideoAutoReview = (id, runId, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/auto-reviews/${encodeURIComponent(runId)}/resume`, { method: 'POST', body: JSON.stringify(body), ...options });
export const stopMusicVideoAutoReview = (id, runId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/auto-reviews/${encodeURIComponent(runId)}/stop`, { method: 'POST', ...options });
export const cancelMusicVideoAutoReview = (id, runId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/auto-reviews/${encodeURIComponent(runId)}/cancel`, { method: 'POST', ...options });

// ---- Server-owned production run (#9066) ----
// Start body: { directive?, pool: [{ kind: 'image'|'video', mode, model? }], limits: { maxGenerations,
// maxReviewAttempts, spendCapUsd? }, providerId?, model? } → { project, run }. The run advances
// server-side and reports over the `music-video:production` socket event.
export const startMusicVideoProduction = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/production-runs`, { method: 'POST', body: JSON.stringify(body), ...options });
// Body: { limits?: partial limits (may only RAISE), acceptBasis?: true } — acceptBasis continues a run halted `needs-replan`.
export const resumeMusicVideoProduction = (id, runId, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/production-runs/${encodeURIComponent(runId)}/resume`, { method: 'POST', body: JSON.stringify(body), ...options });
// Body: { reviewRunId, note, watchedWithAudio: true } — a director accepts the pilot review they watched.
export const acceptMusicVideoProductionPilot = (id, runId, sceneId, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/production-runs/${encodeURIComponent(runId)}/pilots/${encodeURIComponent(sceneId)}/accept`, { method: 'POST', body: JSON.stringify(body), ...options });
export const stopMusicVideoProduction = (id, runId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/production-runs/${encodeURIComponent(runId)}/stop`, { method: 'POST', ...options });
export const cancelMusicVideoProduction = (id, runId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/production-runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', ...options });

// ---- Fully-autonomous run: one prompt → lyrics → Suno song → video ----
// Start body: { prompt, tools?, models?, budgetUsd?, limits?, checkpoints?, instrumental?, guidance?,
// providerId?, model?, authoring? } → 202 { project, run }. The run advances server-side and reports
// over the `music-video:autonomous` socket event. Resume approves the checkpoint it waits on (optionally
// with edited { lyrics, style }) or retries the stage that stopped.
export const startAutonomousMusicVideo = (body, options = {}) =>
  request('/music-video/autonomous', { method: 'POST', body: JSON.stringify(body), ...options });
export const resumeAutonomousMusicVideo = (id, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/autonomous/resume`, { method: 'POST', body: JSON.stringify(body), ...options });
export const stopAutonomousMusicVideo = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/autonomous/stop`, { method: 'POST', ...options });
export const cancelAutonomousMusicVideo = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/autonomous/cancel`, { method: 'POST', ...options });

// ---- Pre-production treatment (#8980) ----
// A structured brief, a compiled whole-song arc, per-shot direction keyed to the
// board's scene ids. Every write names the treatment
// revision it was made against; a stale one is a 409 (`TREATMENT_REVISION_CONFLICT`).
export const getMusicVideoProject = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}`, options);
// Body: { baseRevision, brief?, beats?, motifs?, shotDirections?, rebase? } → { project, treatment }.
export const updateMusicVideoTreatment = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/treatment`, {
  method: 'PATCH', body: JSON.stringify(body), ...options,
});
// Explicit user action. Body: { baseRevision, useAi?, providerId?, model? }
// → { project, treatment, aiUsed, aiSkippedReason }.
export const compileMusicVideoTreatment = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/treatment/compile`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Read-only → { revision, stale, blocked, scenes, missingSceneIds, unmappedSceneIds, textCueCandidates }.
export const previewMusicVideoTreatmentApply = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/treatment/apply-preview`, options);
// Body: { baseRevision, overwrite?: [{ sceneId, promptFingerprint }], addTextCues? } → { project, result }.
// The server still accepts the legacy `revision` field.
export const applyMusicVideoTreatment = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/treatment/apply`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Body: { baseRevision } → { project, treatment }. Copies the shot sheet onto compiled directions. No AI call.
export const syncMusicVideoTreatmentFromShotSheet = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/treatment/sync-shot-sheet`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});

// ---- Development artifacts ("ingredients") ----
// Reviewable development files attached to a project: a Cast & Sets sheet, an
// animatic, a treatment, a storyboard. Every write resolves to `{ project, artifact }`.
const devArtifactsPath = (id) => `/music-video/${encodeURIComponent(id)}/dev-artifacts`;
// The served file (sandboxed HTML, Markdown as text, media). `version` null = current.
export const musicVideoDevArtifactFileUrl = (id, artifactId, version = null) =>
  `/api/music-video/${encodeURIComponent(id)}/dev-artifacts/${encodeURIComponent(artifactId)}/file${version ? `?version=${encodeURIComponent(version)}` : ''}`;
// `{ available, reason }`: whether this PortOS host can print sheets to PDF.
export const getMusicVideoPdfExportAvailability = (options = {}) => request('/music-video/pdf-export/availability', options);
// The HTML sheet printed to a PDF: `{ blob, filename }` with the server's file name; `version` null = current.
export const downloadMusicVideoDevArtifactPdf = async (id, artifactId, version = null, options = {}) => {
  const response = await request(`/music-video/${encodeURIComponent(id)}/dev-artifacts/${encodeURIComponent(artifactId)}/pdf${version ? `?version=${encodeURIComponent(version)}` : ''}`, { ...options, responseType: 'response' });
  const filename = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') || '')?.[1] || 'cast-and-sets.pdf';
  return { blob: await response.blob(), filename };
};
// `fields`: { kind, title } for a new artifact, or { artifactId } for a new version.
export const uploadMusicVideoDevArtifact = (id, file, fields = {}, options = {}) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value != null && value !== '') body.append(key, value);
  }
  body.append('file', file, file.name || 'artifact');
  return request(devArtifactsPath(id), { method: 'POST', body, ...options });
};
export const addMusicVideoDevArtifactNote = (id, artifactId, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/dev-artifacts/${encodeURIComponent(artifactId)}/notes`, { method: 'POST', body: JSON.stringify(body), ...options });
export const resolveMusicVideoDevArtifactNote = (id, artifactId, noteId, resolved, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/dev-artifacts/${encodeURIComponent(artifactId)}/notes/${encodeURIComponent(noteId)}`, { method: 'PATCH', body: JSON.stringify({ resolved }), ...options });
// Body: { status: 'approved' | 'changes-requested' | 'pending', note? }.
export const reviewMusicVideoDevArtifact = (id, artifactId, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/dev-artifacts/${encodeURIComponent(artifactId)}/review`, { method: 'POST', body: JSON.stringify(body), ...options });
export const deleteMusicVideoDevArtifact = (id, artifactId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/dev-artifacts/${encodeURIComponent(artifactId)}`, { method: 'DELETE', ...options });

// ---- Cast & Sets check-in (before the shot plan) ----
// Start / regenerate / resume return at once (`{ project, stage }`); the stage
// advances server-side and reports over the `music-video:cast-and-sets` socket event.
export const getMusicVideoCastAndSets = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets`, options);
export const linkMusicVideoCastAndSetsToCatalog = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/catalog`, { method: 'POST', body: '{}', ...options });
export const repairMusicVideoShotReference = (id, problemId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/catalog/repair-shot-reference`, {
    method: 'POST', body: JSON.stringify({ problemId }), ...options,
  });
// Saves a new version of a catalog stage's visual guide: `{ project, stage, artifact, catalogCheckin }`.
export const rebuildMusicVideoCatalogGuide = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/catalog/guide`, { method: 'POST', body: '{}', ...options });
// `{ changes: null | { images: [{ key, label }], cast: [name] } }`: Casting changes since the sheet was built.
export const getMusicVideoCastAndSetsCastingChanges = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/casting-changes`, options);
export const startMusicVideoCastAndSets = (id, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets`, { method: 'POST', body: JSON.stringify(body), ...options });
// Body: { notes?: [{ text, target? }], keys?: [planKey] } — omitted notes = the sheet's open notes;
// `keys` re-renders just those images (and what depends on them).
export const regenerateMusicVideoCastAndSets = (id, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/regenerate`, { method: 'POST', body: JSON.stringify(body), ...options });
export const selectMusicVideoCastAndSetsImage = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/use-image`, { method: 'POST', body: JSON.stringify(body), ...options });

export const previewMusicVideoCastAndSetsImageEdit = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/edit-image-preview`, { method: 'POST', body: JSON.stringify(body), ...options });
export const editMusicVideoCastAndSetsImage = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/edit-image`, { method: 'POST', body: JSON.stringify(body), ...options });
export const acceptMusicVideoCastAndSetsImageEdit = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/accept-image-edit`, { method: 'POST', body: JSON.stringify(body), ...options });
export const discardMusicVideoCastAndSetsImageEdit = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/discard-image-edit`, { method: 'POST', body: JSON.stringify(body), ...options });
// Body: { protagonist?, world?, looks?, cast?, sets?, tests? } — the director's direct edits
// (a list item is patched by id, a test by 1-based index; `remove: true` drops it).
export const editMusicVideoCastAndSetsDirection = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/direction`, { method: 'PATCH', body: JSON.stringify(body), ...options });
// Text-only edit of a catalog check-in's stored direction; renders nothing.
// Body: { look?, protagonist?: { signature?, rules?, expressions? }, props?, overlayConcept?: { summary?, elements? } }.
export const editMusicVideoCastAndSetsDirectionText = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/direction-text`, { method: 'PATCH', body: JSON.stringify(body), ...options });
// Body: { text, target? } — plain-text feedback on the sheet. No target = the whole
// sheet (standing feedback the direction keeps honoring); a target names one image.
export const applyMusicVideoCastAndSetsFeedback = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/feedback`, { method: 'POST', body: JSON.stringify(body), ...options });
export const renderMusicVideoCastAndSetsFeedback = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/feedback/render`, { method: 'POST', body: JSON.stringify(body), ...options });
export const refreshMusicVideoCastAndSetsFeedbackRenderer = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/feedback/refresh-renderer`, { method: 'POST', body: JSON.stringify(body), ...options });
export const removeMusicVideoCastAndSetsImageFeedback = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/feedback/remove-image-note`, { method: 'POST', body: JSON.stringify(body), ...options });
export const removeMusicVideoCastAndSetsFeedback = (id, feedbackId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/feedback/${encodeURIComponent(feedbackId)}`, { method: 'DELETE', ...options });
export const resumeMusicVideoCastAndSets = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/resume`, { method: 'POST', body: '{}', ...options });
export const inspectMusicVideoCastAndSetsImages = (id, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/inspect`, { method: 'POST', body: JSON.stringify(body), ...options });
export const acknowledgeMusicVideoCastAndSetsImage = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/acknowledge-image`, { method: 'POST', body: JSON.stringify(body), ...options });

export const approveMusicVideoCastAndSets = (id, { catalogBasis, ...options } = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/approve`, { method: 'POST', ...(catalogBasis ? { body: JSON.stringify({ catalogBasis }) } : {}), ...options });
// "Keep approved" (#10141): re-stamp an approved check-in on the project's current concept, style, subjects and song.
export const reconfirmMusicVideoCastAndSets = (id, { catalogBasis, ...options } = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/reconfirm`, { method: 'POST', ...(catalogBasis ? { body: JSON.stringify({ catalogBasis }) } : {}), ...options });
export const skipMusicVideoCastAndSets = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets/skip`, { method: 'POST', ...options });
// Start over: drop a check-in that is not approved (its images stay in the gallery).
export const discardMusicVideoCastAndSets = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cast-and-sets`, { method: 'DELETE', ...options });

// ---- Composition document (render style `document`) ----
// A project-owned HTML composition document rendered over the song. Imports
// resolve to `{ project, document }`; the manifest to `{ document, available,
// files, totalBytes }`; the preview to `{ html, assets, width, height, fps, durationSec }`.
const compositionDocumentPath = (id) => `/music-video/${encodeURIComponent(id)}/composition/document`;
export const uploadMusicVideoMark = (id, body, options = {}) =>
  request(`${compositionDocumentPath(id)}/marks`, { method: 'POST', body: JSON.stringify(body), ...options });
export const authorMusicVideoMark = (id, body, options = {}) =>
  request(`${compositionDocumentPath(id)}/marks/author`, { method: 'POST', body: JSON.stringify(body), ...options });
export const musicVideoMarkPreviewUrl = (id, markId) => `/api${compositionDocumentPath(id)}/marks/${encodeURIComponent(markId)}/preview`;
export const renameMusicVideoMark = (id, markId, name, options = {}) =>
  request(`${compositionDocumentPath(id)}/marks/${encodeURIComponent(markId)}`, { method: 'PATCH', body: JSON.stringify({ name }), ...options });
export const deleteMusicVideoMark = (id, markId, options = {}) =>
  request(`${compositionDocumentPath(id)}/marks/${encodeURIComponent(markId)}`, { method: 'DELETE', ...options });
export const getMusicVideoCompositionDocument = (id, options = {}) => request(compositionDocumentPath(id), options);
export const importMusicVideoCompositionZip = (id, file, options = {}) => {
  const body = new FormData();
  body.append('file', file, file.name || 'composition.zip');
  return request(`${compositionDocumentPath(id)}/zip`, { method: 'POST', body, ...options });
};
export const importMusicVideoCompositionDirectory = (id, directory, options = {}) =>
  request(`${compositionDocumentPath(id)}/directory`, { method: 'POST', body: JSON.stringify({ directory }), ...options });
export const startMusicVideoCompositionTemplate = (id, template = 'layered', options = {}) =>
  request(`${compositionDocumentPath(id)}/template`, { method: 'POST', body: JSON.stringify({ template }), ...options });
/** `{ native, reason? }`: whether the document is the unmodified shipped template, whose scenes may play in the page. */
export const getMusicVideoCompositionPlayback = (id, options = {}) => request(`${compositionDocumentPath(id)}/playback`, options);
export const upgradeMusicVideoCompositionEngine = (id, directory, options = {}) =>
  request(`${compositionDocumentPath(id)}/engine/upgrade`, { method: 'POST', body: JSON.stringify({ directory }), ...options });
export const getMusicVideoCompositionExport = (id, options = {}) =>
  request(`${compositionDocumentPath(id)}/export`, { responseType: 'arraybuffer', ...options });
export const generateMusicVideoMixedMediaDocument = (id, body, options = {}) =>
  request(`${compositionDocumentPath(id)}/generate`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
export const getMusicVideoMixedMediaCandidate = (id, options = {}) => request(`${compositionDocumentPath(id)}/candidate`, options);
export const reviseMusicVideoMixedMediaEvents = (id, body, options = {}) =>
  request(`${compositionDocumentPath(id)}/events/revise`, { method: 'POST', body: JSON.stringify(body), ...options });
export const regenerateMusicVideoMixedMediaSection = (id, sectionId, body, options = {}) =>
  request(`${compositionDocumentPath(id)}/sections/${encodeURIComponent(sectionId)}/regenerate`, { method: 'POST', body: JSON.stringify(body), ...options });
export const acceptMusicVideoMixedMediaDocument = (id, directory, options = {}) =>
  request(`${compositionDocumentPath(id)}/accept`, { method: 'POST', body: JSON.stringify({ directory }), ...options });
export const discardMusicVideoMixedMediaDocument = (id, directory, options = {}) =>
  request(`${compositionDocumentPath(id)}/candidate`, { method: 'DELETE', body: JSON.stringify({ directory }), ...options });
export const detachMusicVideoCompositionDocument = (id, options = {}) =>
  request(compositionDocumentPath(id), { method: 'DELETE', ...options });



export const getMusicVideoDependencyImpact = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/dependency-impact`, options);
export const startMusicVideoDependencyRepair = (id, basis, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/dependency-repairs`, { method: 'POST', body: JSON.stringify({ basis }), ...options });

export const repairMusicVideoPerformance = (id, sceneId, input, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/performance-repair`, {
    method: 'POST', body: JSON.stringify(input), ...options,
  });

export const previewMusicVideoAudioTiming = (id, data, options = {}) => request(`/music-video/${encodeURIComponent(id)}/audio-timing/preview`, {
  method: 'POST', body: JSON.stringify(data), ...options,
});
export const applyMusicVideoAudioTiming = (id, data, options = {}) => request(`/music-video/${encodeURIComponent(id)}/audio-timing/apply`, {
  method: 'POST', body: JSON.stringify(data), ...options,
});

// Human-reviewed production planning and proof. These never accept approval state in a project PATCH.
export const getMusicVideoProductionReview = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review`, options);
// `{ readiness }` alone, for a board holding the project without it.
export const getMusicVideoProductionReadiness = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/readiness`, options);
export const checkMusicVideoOverlayText = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/text-check`, { method: 'POST', ...options });
export const reverifyMusicVideoAlignment = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/alignment`, { method: 'POST', body: JSON.stringify(body), ...options });
export const saveMusicVideoProductionDraft = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review`, { method: 'PUT', body: JSON.stringify(body), ...options });
export const prepareMusicVideoProductionReview = (id, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/prepare`, { method: 'POST', body: JSON.stringify(body), ...options });
export const approveMusicVideoProductionReview = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/approve`, { method: 'POST', body: JSON.stringify(body), ...options });
export const renderMusicVideoProductionProof = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/proof`, { method: 'POST', body: JSON.stringify(body), ...options });
export const importMusicVideoProductionPlanning = (id, source, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/import`, { method: 'POST', body: JSON.stringify({ source }), ...options });
export const bindMusicVideoProductionShot = (id, shotId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/shots/${encodeURIComponent(shotId)}/bind`, { method: 'POST', ...options });

export const addMusicVideoProductionFeedback = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/feedback`, { method: 'POST', body: JSON.stringify(body), ...options });
// Write one changed input of a stale approval back to its approved value (#10241). `stage` is art | storyboard | proof | castAndSets.
export const revertMusicVideoProductionInput = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/revert`, { method: 'POST', body: JSON.stringify(body), ...options });
export const reviseMusicVideoProductionFromFeedback = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/revise`, { method: 'POST', body: JSON.stringify(body), ...options });
export const syncMusicVideoLyricAnchors = (id, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/lyric-anchors`, { method: 'POST', body: JSON.stringify(body), ...options });
// Remove the storyboard rows left from deleted shots.
export const removeMusicVideoStaleStoryboardRows = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/stale-rows`, { method: 'DELETE', ...options });
export const resolveMusicVideoProductionFeedback = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/feedback/resolve`, { method: 'POST', body: JSON.stringify(body), ...options });
// Drafting is free; generation and candidate selection are separate explicit actions.
export const saveMusicVideoSongRevision = (id, fields, options = {}) => request(`/music-video/${encodeURIComponent(id)}/song-revision`, { method: 'POST', body: JSON.stringify(fields), ...options });
export const actOnMusicVideoSongRevision = (id, action, data, options = {}) => {
  const config = { method: 'POST', body: JSON.stringify(data), ...options };
  if (action === 'generate') return request(`/music-video/${encodeURIComponent(id)}/song-revision/generate`, config);
  if (action === 'cancel') return request(`/music-video/${encodeURIComponent(id)}/song-revision/cancel`, config);
  if (action === 'select') return request(`/music-video/${encodeURIComponent(id)}/song-revision/select`, config);
  return Promise.reject(new Error('Unknown song revision action'));
};

// Revise the song from a library track (an imported Suno link): forks a new version on it and starts its re-time job.
export const reviseMusicVideoSongFromTrack = (id, trackId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/song-revision/track`, { method: 'POST', body: JSON.stringify({ trackId }), ...options });
// Act on the shots a song revision flagged: `replan` (LLM), `remove` (cut shots) or `dismiss`.
export const actOnMusicVideoSongRevisionScenes = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/song-revision/scenes`, { method: 'POST', body: JSON.stringify(body), ...options });

export const importMusicVideoDocumentShots = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/document-shots`, { method: 'POST', body: JSON.stringify(body), ...options });

// Source-bound private sharing export; the server rejects stale download URLs.
export const getMusicVideoSharingCopy = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/sharing-copy`, options);
export const prepareMusicVideoSharingCopy = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/sharing-copy`, { method: 'POST', ...options });
export const musicVideoSharingCopyDownloadUrl = (id) => `/api/music-video/${encodeURIComponent(id)}/sharing-copy/download`;

export const getMusicVideoRenderCleanup = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/render-cleanup`, options);
export const cleanupMusicVideoRenders = (id, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/render-cleanup`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});

export const getMusicVideoFestivalPacket = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/festival-packet`, options);
export const previewMusicVideoFestivalPacket = (id, packet, options = {}) => request(`/music-video/${encodeURIComponent(id)}/festival-packet/preview`, { ...options, method: 'POST', body: JSON.stringify(packet) });

export const saveMusicVideoFestivalPacket = (id, packet, options = {}) => request(`/music-video/${encodeURIComponent(id)}/festival-packet`, { ...options, method: 'PUT', body: JSON.stringify(packet) });

export const inspectMusicVideoDcp = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/dcp/readiness`, { method: 'POST', ...options });
export const buildMusicVideoDcp = (id, input, options = {}) => request(`/music-video/${encodeURIComponent(id)}/dcp/build`, { method: 'POST', body: JSON.stringify(input), ...options });
export const musicVideoDcpEventsUrl = jobId => `/api/music-video/dcp/${encodeURIComponent(jobId)}/events`;
export const cancelMusicVideoDcp = (jobId, options = {}) => request(`/music-video/dcp/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });
export const getMusicVideoDcpLocation = (id, artifactId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/dcp/${encodeURIComponent(artifactId)}/location`, options);
export const musicVideoDcpReportUrl = (id, artifactId) => `/api/music-video/${encodeURIComponent(id)}/dcp/${encodeURIComponent(artifactId)}/report`;

const otioPath = (id) => `/music-video/${encodeURIComponent(id)}/otio`;
const otioJobPath = (id, jobId) => `${otioPath(id)}/${encodeURIComponent(jobId)}`;
export const getMusicVideoOtioPreflight = (id, options = {}) => request(`${otioPath(id)}/preflight`, options);
export const exportMusicVideoOtio = (id, inspection, options = {}) => request(`${otioPath(id)}/export`, {
  ...options, method: 'POST', body: JSON.stringify({ inspection }),
});
export const cancelMusicVideoOtio = (id, jobId, options = {}) => request(`${otioJobPath(id, jobId)}/cancel`, { ...options, method: 'POST' });
export const musicVideoOtioEventsUrl = (id, jobId) => `/api${otioJobPath(id, jobId)}/events`;
export const musicVideoOtioDownloadUrl = (id, jobId) => `/api${otioJobPath(id, jobId)}/download`;

// Cameos (#14821): every call answers `{ cameos, scenes, updatedAt }` (plus the
// cameos a create made), since a still change refills the shots linked to it.
const cameoJson = (method, body, options) => ({ method, ...(body ? { body: JSON.stringify(body) } : {}), ...options });
export const createMusicVideoCameos = (id, cameos, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cameos`, cameoJson('POST', { cameos }, options));
export const updateMusicVideoCameo = (id, cameoId, patch, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}`, cameoJson('PATCH', patch, options));
export const deleteMusicVideoCameo = (id, cameoId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}`, cameoJson('DELETE', null, options));
export const addMusicVideoCameoReferences = (id, cameoId, references, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/references`, cameoJson('POST', { references }, options));
export const removeMusicVideoCameoReference = (id, cameoId, imageId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/references/remove`, cameoJson('POST', { imageId }, options));
export const addMusicVideoCameoVariant = (id, cameoId, variant, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/variants`, cameoJson('POST', variant, options));
export const updateMusicVideoCameoVariant = (id, cameoId, variantId, patch, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/variants/${encodeURIComponent(variantId)}`, cameoJson('PATCH', patch, options));
export const deleteMusicVideoCameoVariant = (id, cameoId, variantId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/variants/${encodeURIComponent(variantId)}`, cameoJson('DELETE', null, options));
export const linkMusicVideoCameoShots = (id, cameoId, { sceneIds, variantId = null }, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/shots`, cameoJson('POST', { sceneIds, variantId }, options));
export const setMusicVideoCameoStillFromShot = (id, cameoId, { sceneId, variantId = null }, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/still-from-shot`, cameoJson('POST', { sceneId, variantId }, options));
export const unlinkMusicVideoCameoShots = (id, sceneIds, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameo-links/clear`, cameoJson('POST', { sceneIds }, options));

export const musicVideoFilmApi = createBlenderFilmApi(id => `/music-video/${encodeURIComponent(id)}/blender`);
export const { musicVideoBlenderMediaUrl } = musicVideoFilmApi;

export const verifyMusicVideoLyrics = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/lyrics/verify`, { method: 'POST', body: '{}', ...options });
export const musicVideoLyricVerifyEventsUrl = jobId => `/api/music-video/lyrics/verify/${encodeURIComponent(jobId)}/events`;
export const cancelMusicVideoLyricVerify = (jobId, options = {}) => request(`/music-video/lyrics/verify/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });

export const captureMusicVideoPublishFrame = (id, atSec, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/frame`, { method: 'POST', body: JSON.stringify({ atSec }), ...options });
// #16506: manual adjustments that true up a project's render spend (a project read carries the spend itself).
// An adjustment body is { lane, actualUsd } (what the lane really cost) or { lane, usd } (an amount to add), plus an optional note.
const spendPath = (id) => `/music-video/${encodeURIComponent(id)}/spend`;
export const addMusicVideoSpendAdjustment = (id, body, options = {}) => request(`${spendPath(id)}/adjustments`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const deleteMusicVideoSpendAdjustment = (id, adjustmentId, options = {}) => request(`${spendPath(id)}/adjustments/${encodeURIComponent(adjustmentId)}`, {
  method: 'DELETE', ...options,
});

// ---- Festival variants: per-festival title-card and credits lines, rendered beside the master and published for submission ----
export const getMusicVideoFestivalVariants = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/festival-variants`, options);
export const createMusicVideoFestivalVariant = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/festival-variants`, { ...options, method: 'POST', body: JSON.stringify(body) });
export const updateMusicVideoFestivalVariant = (id, variantId, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/festival-variants/${encodeURIComponent(variantId)}`, { ...options, method: 'PATCH', body: JSON.stringify(body) });
export const deleteMusicVideoFestivalVariant = (id, variantId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/festival-variants/${encodeURIComponent(variantId)}`, { ...options, method: 'DELETE' });
// Resolves { jobId }; progress streams on musicVideoRenderEventsUrl(jobId).
export const renderMusicVideoFestivalVariant = (id, variantId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/festival-variants/${encodeURIComponent(variantId)}/render`, { ...options, method: 'POST' });
export const publishMusicVideoFestivalVariant = (id, variantId, destination, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/festival-variants/${encodeURIComponent(variantId)}/publish/${encodeURIComponent(destination)}`, { ...options, method: 'POST', body: JSON.stringify(body) });
