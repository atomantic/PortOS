/** Scene editing, take management and performance repair for the Music Video board. */

import { request } from './apiCore.js';

const clipRefinementPath = (id, sceneId, sourceId) =>
  `/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/clips/${encodeURIComponent(sourceId)}/refine`;
export const getClipRefinementOptions = (id, sceneId, sourceId, options = {}) => request(clipRefinementPath(id, sceneId, sourceId), options);
export const refineMusicVideoClip = (id, sceneId, sourceId, body, options = {}) => request(clipRefinementPath(id, sceneId, sourceId), {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Dry run of refineMusicVideoClip with the same body (#25120): nothing is uploaded or queued.
export const previewMusicVideoClipRefinement = (id, sceneId, sourceId, body, options = {}) => request(`${clipRefinementPath(id, sceneId, sourceId)}/preview`, {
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

export const updateMusicVideoTakeColorMatch = (id, sceneId, takeId, patch, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/takes/${encodeURIComponent(takeId)}/color-match`, {
  method: 'PATCH', body: JSON.stringify(patch), ...options,
});

// ---- Director scene board ----
export const addMusicVideoScene = (id, scene, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes`, {
  method: 'POST', body: JSON.stringify(scene), ...options,
});
// The shot card's frame and clip (#15583). The server resolves the shot's references.
export const renderMusicVideoSceneFrame = (id, sceneId, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/frame`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// What these shots' start frames would cost → { service, costUsd, unpriced }; `service` is null when they cost no money.
export const priceMusicVideoFrames = (id, sceneIds, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes/frame-price`, {
  method: 'POST', body: JSON.stringify({ sceneIds }), ...options,
});
export const renderMusicVideoSceneClip = (id, sceneId, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/clip`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// #14241: queue one planned sequence run (`sceneIds` in timeline order) as a single timed request. `dryRun: true` returns its prompt only.
export const renderMusicVideoSequence = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/sequence-coverage/render`, {
  method: 'POST', body: JSON.stringify(body), ...options,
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

// ---- Scene takes (#8965) ----
// Every render/import for a scene slot is an immutable take; the scene's
// referenceImageId / videoHistoryId is the explicit selection among them.
// addMusicVideoSceneTake body: { kind: 'image'|'video', assetId, source?, provider?, originalName? }
// → { scene, take }. select / review resolve to the updated scene.
const takesPath = (id, sceneId) => `/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/takes`;
// A shot's takes in full → { takes }; the open project leaves out the prompt of takes the shot does not use (`promptOmitted`).
export const getMusicVideoSceneTakes = (id, sceneId, options = {}) => request(takesPath(id, sceneId), options);
export const addMusicVideoSceneTake = (id, sceneId, body, options = {}) => request(takesPath(id, sceneId), {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const selectMusicVideoSceneTake = (id, sceneId, takeId, options = {}) => {
  const { expectedSelectedAssetId, ...rest } = options;
  return request(`${takesPath(id, sceneId)}/${encodeURIComponent(takeId)}/select`, {
    method: 'POST', ...(expectedSelectedAssetId !== undefined ? { body: JSON.stringify({ expectedSelectedAssetId }) } : {}), ...rest,
  });
};
// The project's stills and clips (the shot card's "Swap" and the Assets step) → { collectionId, items }.
// Prompts come cut short for labels; searchMusicVideoMediaPool searches whole ones.
export const getMusicVideoMediaPool = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/media-pool?prompts=short`, options);
/** Swap's prompt search: `{ items: [{ kind, assetId }] }`, the pool items whose prompts hold every word. */
export const searchMusicVideoMediaPool = (id, q, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/media-pool/search?q=${encodeURIComponent(q)}`, options);
/** The credits ending's suggested lines for a video (song, artist, director, album): `{ credits }`. */
export const getMusicVideoCreditsPrefill = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/credits-prefill`, options);
/** The cutting room floor outro's tally for a video: `{ stats }`. */
export const getMusicVideoOutroStats = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/stats-outro`, options);
// Asset manager: mark unused pool items ★ 'ingredient' / ✕ 'bad' (null clears) → { assetMarks }.
export const markMusicVideoPoolAssets = (id, items, mark, options = {}) => {
  const { keepInUse, expectedMark, reasons, ...rest } = options;
  return request(`/music-video/${encodeURIComponent(id)}/media-pool/marks`, {
    method: 'PATCH',
    body: JSON.stringify({ items, mark, ...(keepInUse !== undefined ? { keepInUse } : {}), ...(expectedMark !== undefined ? { expectedMark } : {}), ...(reasons ? { reasons } : {}) }),
    ...rest,
  });
};
// Asset manager: delete unused pool items from the media library → { deleted }.
// Media other records use is refused with 409 MEDIA_IN_USE unless `force` (the user's Delete anyway).
export const deleteMusicVideoPoolAssets = (id, items, { force = false, ...options } = {}) => request(`/music-video/${encodeURIComponent(id)}/media-pool/delete${force ? '?force=1' : ''}`, {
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
// Delete a take's file from the media library → the delete status, with { scene, edit } once the take is off the shot.
// A file in use (this shot included) is refused with 409 MEDIA_IN_USE unless `force`.
export const deleteMusicVideoSceneTake = (id, sceneId, takeId, { force = false, ...options } = {}) =>
  request(`${takesPath(id, sceneId)}/${encodeURIComponent(takeId)}${force ? '?force=1' : ''}`, { method: 'DELETE', ...options });
export const rejectUnusedMusicVideoSceneTakes = (id, sceneId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/takes/reject-unused`, { method: 'POST', ...options });
export const reviewMusicVideoSceneTake = (id, sceneId, takeId, review, options = {}) =>
  request(`${takesPath(id, sceneId)}/${encodeURIComponent(takeId)}`, {
    method: 'PATCH', body: JSON.stringify(review), ...options,
  });

// A vision model checks one frame take against its shot → the scene.
export const checkMusicVideoSceneTake = (id, sceneId, takeId, options = {}) =>
  request(`${takesPath(id, sceneId)}/${encodeURIComponent(takeId)}/check`, { method: 'POST', ...options });

// Read-only: resolves { jobs: [{ jobId, lane: 'image'|'video', sceneId, status }] }
// — the project's in-flight scene frame/clip renders on this install — so a
// reloaded board restores its spinners instead of allowing duplicate submits (#10154).
// `includeFailed` adds `failed: [{ jobId, lane, sceneId, slot, status, error, at }]`,
// the archive's failed and canceled renders, for the board's Renders strip (#24583).
export const getMusicVideoSceneJobs = (id, { includeFailed = false, ...options } = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scene-jobs${includeFailed ? '?include=failed' : ''}`, options);

// Cancel only this project's queued renders; resolves { canceled }.
export const cancelQueuedMusicVideoSceneJobs = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scene-jobs/cancel-queued`, { method: 'POST', ...options });

// Re-queue this project's failed renders exactly as they ran; resolves { retried, skipped, failed }.
export const retryFailedMusicVideoSceneJobs = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scene-jobs/retry-failed`, { method: 'POST', ...options });

export const repairMusicVideoPerformance = (id, sceneId, input, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/performance-repair`, {
    method: 'POST', body: JSON.stringify(input), ...options,
  });

// "Test this shot first" (#25125): suggest the riskiest shot, preview one test (queues nothing), queue only it, record what was seen.
const shotTestsPath = (id) => `/music-video/${encodeURIComponent(id)}/shot-tests`;
export const listMusicVideoShotTests = (id, options = {}) => request(shotTestsPath(id), options);
export const suggestMusicVideoShotTest = (id, input, options = {}) => request(`${shotTestsPath(id)}/suggest`, { ...options, method: 'POST', body: JSON.stringify(input) });
export const previewMusicVideoShotTest = (id, input, options = {}) => request(`${shotTestsPath(id)}/preview`, { ...options, method: 'POST', body: JSON.stringify(input) });
export const submitMusicVideoShotTest = (id, input, options = {}) => request(shotTestsPath(id), { ...options, method: 'POST', body: JSON.stringify(input) });
export const recordMusicVideoShotTest = (id, testId, input, options = {}) => request(`${shotTestsPath(id)}/${encodeURIComponent(testId)}/record`, { ...options, method: 'POST', body: JSON.stringify(input) });
