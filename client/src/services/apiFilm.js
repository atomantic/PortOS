/**
 * Film API: Writers Room work routes for the Film area (cuts, OTIO export, stills and clips
 * batches, per-version soundtrack, voice lines, finishing, previz). Server: server/routes/film/filmWork.js.
 */

import { request } from './apiCore.js';

const enc = encodeURIComponent;

export const getFilmIngredients = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/ingredients`, options);
export const rateFilmIngredient = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/ingredients`, {
  ...options, method: 'PATCH', body: JSON.stringify(input),
});

export const saveFilmCreditsShot = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/credits-shot`, {
  ...options, method: 'PUT', body: JSON.stringify(input),
});

export const getFilmSpend = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/spend`, options);

export const renderFilm = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film-render`, {
  method: 'POST', body: JSON.stringify(input), ...options,
});

export const createFilmChapterCut = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film-chapter-cut?independent=true`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});

export const exportFilmOtio = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film-otio-export`, {
  ...options, method: 'POST', body: JSON.stringify(input), responseType: 'blob',
});

// Re-prepare a stale cut in place: `input` is the saved identity plus the row's `expectedUpdatedAt`; resolves `{ project, overlaysPastEnd, detached }`.
export const updateFilmCut = (id, projectId, input, options = {}) => request(`/writers-room/works/${enc(id)}/film-cuts/${enc(projectId)}/update`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});

export const listFilmCuts = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film-cuts`, options);

// Film start check (#27727): a local, read-only comparison, then an explicit save of a clip's first picture.
export const checkFilmStarts = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/start-check`, options);
export const saveFilmStartFrame = (id, shotId, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/start-frame`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});

// Join shots by their frames: end on the next shot's first picture, or trade the start and end frames. Both resolve `{ filename, work }`.
export const setFilmEndFrameFromNextShot = (id, shotId, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/end-from-next`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});

export const tradeFilmShotFrames = (id, shotId, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/trade-frames`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});

// A silent looping clip of the shot's stills or other saved pictures, encoded on this machine. Resolves `{ filename, seconds, work }`.
export const createFilmFrameLoop = (id, shotId, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/frame-loop`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});

// The shot's saved 3D blocking as a layout still or a rehearsal clip, drawn on this machine. Start resolves `{ jobId }`; the page re-reads the work when it is filed.
const blockingRenderPath = (id, shotId) => `/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/blocking-render`;
export const startFilmBlockingRender = (id, shotId, input, options = {}) => request(blockingRenderPath(id, shotId), {
  ...options, method: 'POST', body: JSON.stringify(input),
});
export const getFilmBlockingRender = (id, shotId, options = {}) => request(blockingRenderPath(id, shotId), options);
export const filmBlockingRenderEventsUrl = (id, shotId, jobId) => `/api${blockingRenderPath(id, shotId)}/${enc(jobId)}/events`;
export const cancelFilmBlockingRender = (id, shotId, jobId, options = {}) => request(`${blockingRenderPath(id, shotId)}/${enc(jobId)}`, { ...options, method: 'DELETE' });

// An image treatment such as a date stamp on one of the shot's stills. The copy is filed as another take: resolves `{ filename, work }`.
export const createFilmStillTreatment = (id, shotId, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/image-treatment`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});
export const filmStillTreatmentUrl = (id, shotId, treatment) => `/api/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/image-treatment?${new URLSearchParams({ treatment: JSON.stringify(treatment) })}`;

// Film stills batch (#24606): `input` is { draftVersionId, expectedContentHash, shotIds?, mode?, model? }.
export const listFilmStills = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/stills`, options);
export const previewFilmStills = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/stills/preview`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});
export const queueFilmStills = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/stills`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});
// One vision check of a still against its prompt and references; nothing is saved.
export const checkFilmStill = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/stills/check`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});
// Only this work's queued stills are canceled; failed ones are re-queued as they ran (answers the new jobs).
export const cancelQueuedFilmStills = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/stills/cancel-queued`, { ...options, method: 'POST' });
export const retryFailedFilmStills = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/stills/retry-failed`, { ...options, method: 'POST' });
// Film clips batch (#24730): `input` is { draftVersionId, expectedContentHash, lane, model?, onlyApproved?, fromShot?, toShot?, acceptUnpriced? }.
export const listFilmClips = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/clips`, options);
export const getFilmClipProvenance = (id, shotId, source, options = {}) => request(`/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/clip-provenance?${new URLSearchParams({ source })}`, options);
export const previewFilmClips = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/clips/preview`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});
export const queueFilmClips = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/clips`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});
export const cancelQueuedFilmClips = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/clips/cancel-queued`, { ...options, method: 'POST' });
export const retryFailedFilmClips = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/clips/retry-failed`, { ...options, method: 'POST' });
// Film "Start from previous shot" (#24998): the gallery picture the cut shows last of the previous shot. Resolves `{ filename, atSec, fromShotId }`; a still has no `atSec`.
export const createFilmHandoffFrame = (id, shotId, options = {}) => request(`/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/handoff-frame`, { ...options, method: 'POST' });

// Film soundtrack bindings of one draft version → `{ revision, tracks, voices? }`. Omitted `voices` keeps the saved speaker voices.
export const saveWritersRoomSoundtrack = (id, draftId, { tracks, voices, baseRevision }, options = {}) =>
  request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}/soundtrack`, {
    method: 'PUT',
    body: JSON.stringify({ tracks, voices, baseRevision }),
    ...options,
  });

// The file each Follow shots track of a saved version plays, built now if its shots changed → `{ tracks: [{ key, source, layout, filename | error }] }`.
export const buildFilmFollowShots = (id, draftId, options = {}) =>
  request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}/soundtrack/follow-shots`, { method: 'POST', ...options });

// Speak the saved draft's lines with its speaker voices and bind the stem as Dialogue → `{ soundtrack, filename, lineCount, overruns }`.
// `respeak` is the index of one bound line to speak again as a new take.
export const renderFilmVoiceLines = (id, draftId, { contentHash, baseRevision, respeak }, options = {}) =>
  request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}/soundtrack/voice-lines`, {
    method: 'POST',
    body: JSON.stringify({ contentHash, baseRevision, respeak }),
    ...options,
  });

// Film finishing (film look, frame, per-shot looks & shot effects, camera setups) of one draft version → `{ revision, filmLook, frame, shots, cameras }`.
// The save replaces the whole slot, so every part is sent: an omitted frame or camera setups would be cleared.
export const saveWritersRoomFinishing = (id, draftId, { filmLook, frame, shots, cameras, baseRevision }, options = {}) =>
  request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}/finishing`, {
    method: 'PUT',
    body: JSON.stringify({ filmLook, frame, shots, cameras, baseRevision }),
    ...options,
  });

// Film 3D previz (blocking, sets and cameras by shot ID) for one draft version.
export const saveWritersRoomPreviz = (id, draftId, { previz, baseRevision, baseContentHash }, options = {}) =>
  request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}/previz`, {
    method: 'PUT',
    body: JSON.stringify({ previz, baseRevision, baseContentHash }),
    ...options,
  });

// Refine one saved clip take of a shot (#25120): options, a dry-run preview, then the explicit submit with the same body
// ({ source, draftVersionId, expectedContentHash, backend, intent, prompt | lighting, referenceImages, ... }).
const refinePath = (id, shotId) => `/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/refine`;
export const getFilmClipRefinementOptions = (id, shotId, source, options = {}) =>
  request(`${refinePath(id, shotId)}?source=${enc(source)}`, options);
export const previewFilmClipRefinement = (id, shotId, body, options = {}) => request(`${refinePath(id, shotId)}/preview`, {
  ...options, method: 'POST', body: JSON.stringify(body),
});
export const queueFilmClipRefinement = (id, shotId, body, options = {}) => request(refinePath(id, shotId), {
  ...options, method: 'POST', body: JSON.stringify(body),
});
// Borrow a take's motion with identity stills through Runway Creative (#25205): local choices, live models (free), a dry run,
// one paid submit with the previewed `expectedRevision` and `expectedCredits`, then `act` on its run ('check' | 'dismiss').
const referencePath = (id, shotId) => `${refinePath(id, shotId)}/reference`;
export const getFilmReferenceOptions = (id, shotId, source, options = {}) =>
  request(`${referencePath(id, shotId)}?source=${enc(source)}`, options);
export const listFilmReferenceModels = (id, shotId, options = {}) => request(`${referencePath(id, shotId)}/models`, { ...options, method: 'POST', body: '{}' });
export const previewFilmReferenceTake = (id, shotId, body, options = {}) => request(`${referencePath(id, shotId)}/preview`, {
  ...options, method: 'POST', body: JSON.stringify(body),
});
export const submitFilmReferenceTake = (id, shotId, body, options = {}) => request(referencePath(id, shotId), {
  ...options, method: 'POST', body: JSON.stringify(body),
});
export const actOnFilmReferenceRun = (id, shotId, runId, action, options = {}) => request(`${referencePath(id, shotId)}/runs/${enc(runId)}`, {
  ...options, method: 'POST', body: JSON.stringify({ action }),
});
// Film "Test this shot first" (#25125): suggest the riskiest shot, preview one test (queues nothing), queue only it, record what was seen.
const filmShotTestsPath = (id) => `/writers-room/works/${enc(id)}/film/shot-tests`;
export const listFilmShotTests = (id, { draftVersionId, expectedContentHash }, options = {}) =>
  request(`${filmShotTestsPath(id)}?draftVersionId=${enc(draftVersionId)}&expectedContentHash=${enc(expectedContentHash)}`, options);
export const suggestFilmShotTest = (id, input, options = {}) => request(`${filmShotTestsPath(id)}/suggest`, { ...options, method: 'POST', body: JSON.stringify(input) });
export const previewFilmShotTest = (id, input, options = {}) => request(`${filmShotTestsPath(id)}/preview`, { ...options, method: 'POST', body: JSON.stringify(input) });
export const submitFilmShotTest = (id, input, options = {}) => request(filmShotTestsPath(id), { ...options, method: 'POST', body: JSON.stringify(input) });
export const recordFilmShotTest = (id, testId, input, options = {}) => request(`${filmShotTestsPath(id)}/${enc(testId)}/record`, { ...options, method: 'POST', body: JSON.stringify(input) });

// Runway audio candidates belong to one saved Film draft; preview prepares picture locally.
export const previewFilmAudioCue = (id, draftId, data, options = {}) =>
  request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}/soundtrack/audio-cue/preview`, { method: 'POST', body: JSON.stringify(data), ...options });
export const actOnFilmAudioCue = (id, draftId, data, options = {}) =>
  request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}/soundtrack/audio-cue/action`, { method: 'POST', body: JSON.stringify(data), ...options });
// Speak one line with a local voice into the audio library → a take `{ filename, label, origin, durationSec, generation }`. Binds nothing.
export const readFilmLine = (id, data, options = {}) =>
  request(`/writers-room/works/${enc(id)}/film/voice-read`, { method: 'POST', body: JSON.stringify(data), ...options });
// The operator's ElevenLabs account: `{ connected, voices, models, credits }`. Reading it spends nothing.
export const readElevenLabsAccount = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/elevenlabs`, options);
// One paid read of exactly `text` → a take, as `readFilmLine` returns. Binds nothing.
export const readFilmLineWithElevenLabs = (id, { text, voiceId, modelId }, options = {}) =>
  request(`/writers-room/works/${enc(id)}/film/elevenlabs/read`, { method: 'POST', body: JSON.stringify({ text, voiceId, modelId }), ...options });

// Titles an agent designs over a shot (server/lib/film/title/titleDesignValidation.js).
const titleDesignPath = (id, draftId) => `/writers-room/works/${enc(id)}/versions/${enc(draftId)}/title-design`;
export const listFilmTitleDesigns = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/title-designs`, options);
export const previewFilmTitleDesign = (id, draftId, input, options = {}) => request(`${titleDesignPath(id, draftId)}/preview`, { method: 'POST', body: JSON.stringify(input), ...options });
export const startFilmTitleDesign = (id, draftId, input, options = {}) => request(titleDesignPath(id, draftId), { method: 'POST', body: JSON.stringify(input), ...options });
export const cancelFilmTitleDesign = (id, draftId, shotId, options = {}) => request(`${titleDesignPath(id, draftId)}/cancel`, { method: 'POST', body: JSON.stringify({ shotId }), ...options });
export const dismissFilmTitleDesign = (id, draftId, shotId, options = {}) => request(`${titleDesignPath(id, draftId)}/dismiss`, { method: 'POST', body: JSON.stringify({ shotId }), ...options });
