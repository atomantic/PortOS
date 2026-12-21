/**
 * Writers Room (folders + works + drafts, live continuation + render-preview reservation, scene-image
 * attach).
 */

import { request, uploadBody } from './apiCore.js';

const enc = encodeURIComponent;
export const importFilmBundle = (file, options = {}) => request('/writers-room/works/import-film-bundle', { ...options, method: 'POST', body: uploadBody(file, file.name) });

export const createFilmChapterCut = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film-chapter-cut`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});

export const exportFilmOtio = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film-otio-export`, {
  ...options, method: 'POST', body: JSON.stringify(input), responseType: 'blob',
});

// Re-prepare a stale cut in place: `input` is the saved identity plus the row's `expectedUpdatedAt`; resolves `{ project, overlaysPastEnd }`.
export const updateFilmCut = (id, projectId, input, options = {}) => request(`/writers-room/works/${enc(id)}/film-cuts/${enc(projectId)}/update`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});

export const listFilmCuts = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film-cuts`, options);

// The work's bible merged with its linked Catalog cast: `{ characters, places }` as Film composes prompts from them.
export const getWorkCast = (id, options = {}) => request(`/writers-room/works/${enc(id)}/cast`, options);

// Film stills batch (#24606): `input` is { draftVersionId, expectedContentHash, shotIds?, mode?, model? }.
export const listFilmStills = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/stills`, options);
export const previewFilmStills = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/stills/preview`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});
export const queueFilmStills = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/stills`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});
// Only this work's queued stills are canceled; failed ones are re-queued as they ran (answers the new jobs).
export const cancelQueuedFilmStills = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/stills/cancel-queued`, { ...options, method: 'POST' });
export const retryFailedFilmStills = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/stills/retry-failed`, { ...options, method: 'POST' });
// Film clips batch (#24730): `input` is { draftVersionId, expectedContentHash, lane, model?, onlyApproved?, fromShot?, toShot?, acceptUnpriced? }.
export const listFilmClips = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/clips`, options);
export const previewFilmClips = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/clips/preview`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});
export const queueFilmClips = (id, input, options = {}) => request(`/writers-room/works/${enc(id)}/film/clips`, {
  ...options, method: 'POST', body: JSON.stringify(input),
});
export const cancelQueuedFilmClips = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/clips/cancel-queued`, { ...options, method: 'POST' });
export const retryFailedFilmClips = (id, options = {}) => request(`/writers-room/works/${enc(id)}/film/clips/retry-failed`, { ...options, method: 'POST' });

// Folders
export const listWritersRoomFolders = (options = {}) => request('/writers-room/folders', options);
export const createWritersRoomFolder = (data, options = {}) => request('/writers-room/folders', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});
export const deleteWritersRoomFolder = (id, options = {}) => request(`/writers-room/folders/${enc(id)}`, {
  method: 'DELETE',
  ...options,
});

// Works
export const listWritersRoomWorks = (query, options = {}) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) if (value != null) params.set(key, value);
  return request(`/writers-room/works${params.size ? `?${params}` : ''}`, options);
};
export const createWritersRoomWork = (data, options = {}) => request('/writers-room/works', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});
export const getWritersRoomWork = (id, options = {}) => request(`/writers-room/works/${enc(id)}`, options);
export const updateWritersRoomWork = (id, patch, options = {}) => request(`/writers-room/works/${enc(id)}`, {
  method: 'PATCH',
  body: JSON.stringify(patch),
  ...options,
});
export const deleteWritersRoomWork = (id, options = {}) => request(`/writers-room/works/${enc(id)}`, {
  method: 'DELETE',
  ...options,
});

// Pipeline bridge: create a pipeline series + first issue from this work
// (transfers prose, bibles, and the latest script-analysis scenes). Idempotent
// — if the work is already linked, returns the existing series + issue
// (reused=true) unless { force: true } is passed.
export const promoteWritersRoomWorkToPipeline = (id, { force } = {}, options = {}) =>
  request(`/writers-room/works/${enc(id)}/promote-to-pipeline`, {
    method: 'POST',
    body: JSON.stringify({ force }),
    ...options,
  });

// Drafts
export const saveWritersRoomDraft = (id, body, { baseDraft, ...options } = {}) => request(`/writers-room/works/${enc(id)}/draft`, {
  method: 'PUT',
  body: JSON.stringify({ body, baseDraft }),
  ...options,
});
export const snapshotWritersRoomDraft = (id, label, { baseDraft, ...options } = {}) => request(`/writers-room/works/${enc(id)}/versions`, {
  method: 'POST',
  body: JSON.stringify({ label: label || undefined, baseDraft }),
  ...options,
});
export const setWritersRoomActiveDraft = (id, draftId, options = {}) => request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}`, {
  method: 'PATCH',
  ...options,
});

// Film soundtrack bindings of one draft version → `{ revision, tracks, voices? }`. Omitted `voices` keeps the saved speaker voices.
export const saveWritersRoomSoundtrack = (id, draftId, { tracks, voices, baseRevision }, options = {}) =>
  request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}/soundtrack`, {
    method: 'PUT',
    body: JSON.stringify({ tracks, voices, baseRevision }),
    ...options,
  });

// Speak the saved draft's lines with its speaker voices and bind the stem as Dialogue → `{ soundtrack, filename, lineCount, overruns }`.
export const renderFilmVoiceLines = (id, draftId, { contentHash, baseRevision }, options = {}) =>
  request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}/soundtrack/voice-lines`, {
    method: 'POST',
    body: JSON.stringify({ contentHash, baseRevision }),
    ...options,
  });

// Film finishing (film look + per-shot looks & shot effects) of one draft version → `{ revision, filmLook, shots }`.
export const saveWritersRoomFinishing = (id, draftId, { filmLook, shots, baseRevision }, options = {}) =>
  request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}/finishing`, {
    method: 'PUT',
    body: JSON.stringify({ filmLook, shots, baseRevision }),
    ...options,
  });

// Film 3D previz (blocking, sets and cameras by shot ID) for one draft version.
export const saveWritersRoomPreviz = (id, draftId, { previz, baseRevision, baseContentHash }, options = {}) =>
  request(`/writers-room/works/${enc(id)}/versions/${enc(draftId)}/previz`, {
    method: 'PUT',
    body: JSON.stringify({ previz, baseRevision, baseContentHash }),
    ...options,
  });

// Analysis (AI passes — evaluate / format / script)
export const listWritersRoomAnalyses = (workId, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/analysis`, options);
export const runWritersRoomAnalysis = (workId, data, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/analysis`, {
    method: 'POST',
    body: JSON.stringify(data),
    ...options,
  });
export const getWritersRoomAnalysis = (workId, analysisId, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/analysis/${enc(analysisId)}`, options);

// Polish loop (#2173): autonomous cuts → revise → keep/revert, multi-pass.
// startWritersRoomPolish returns { runId, alreadyRunning, sseUrl }; subscribe to
// the sseUrl with useSseProgress for live per-cycle progress. Snapshots are the
// immutable revert points (the keep/revert gate + the manual revert control).
export const startWritersRoomPolish = (workId, opts = {}, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/polish/start`, {
    method: 'POST',
    body: JSON.stringify(opts),
    ...options,
  });
export const cancelWritersRoomPolish = (workId) =>
  request(`/writers-room/works/${enc(workId)}/polish/cancel`, { method: 'POST' });
export const getWritersRoomPolishStatus = (workId, options) =>
  request(`/writers-room/works/${enc(workId)}/polish/status`, options);
export const listWritersRoomPolishSnapshots = (workId, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/polish/snapshots`, options);
export const revertWritersRoomPolishSnapshot = (workId, snapshotId, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/polish/revert`, {
    method: 'POST',
    body: JSON.stringify({ snapshotId }),
    ...options,
  });

// Live continuation (Phase 5): opt-in, debounced Creative Director feedback
// from the prose around the cursor. Returns { options, usage, budget }. The
// server gates on the per-work live-mode toggle (409) and daily budget (429);
// callers own their own error UI, so pass { silent: true } to avoid a double
// toast.
export const suggestWritersRoomContinuation = (workId, context, options) =>
  request(`/writers-room/works/${enc(workId)}/live-suggest`, {
    method: 'POST',
    body: JSON.stringify(context || {}),
    ...(options || {}),
  });
// Persist a scene→generated-image link on the analysis snapshot (and mirror it
// into the work's media collection). Returns { analysis, collectionId } — the
// analysis carries the merged sceneImages map so callers can update reactively.
// Pass { silent: true } when you own the error UI (e.g. a console.warn).
export const attachWritersRoomSceneImage = (workId, analysisId, payload, options) =>
  request(`/writers-room/works/${enc(workId)}/analysis/${enc(analysisId)}/scene-image`, {
    method: 'POST',
    body: JSON.stringify(payload),
    ...(options || {}),
  });

// Reserve one live render preview (Phase 5) against the per-work render budget.
// Call this BEFORE kicking off the render via the existing image-gen route —
// the server gates on the live-mode toggle (409) and the distinct daily render
// budget (429). Returns { renderUsage, renderBudget }. Callers own their own
// error UI, so pass { silent: true } to avoid a double toast.
export const reserveWritersRoomRenderPreview = (workId, options) =>
  request(`/writers-room/works/${enc(workId)}/live-render-preview`, {
    method: 'POST',
    ...(options || {}),
  });

// CD bridge (Phase 5): propose a Creative Director treatment from the cursor
// context. Draws on the SAME daily call budget as live continuation (both text
// calls); the server gates on the live-mode toggle (409) and that budget (429).
// Returns { proposal, usage, budget } — proposal is null when no usable
// treatment came back. Callers own their own error UI, so pass { silent: true }.
export const suggestWritersRoomCdBridge = (workId, context, options) =>
  request(`/writers-room/works/${enc(workId)}/cd-bridge/suggest`, {
    method: 'POST',
    body: JSON.stringify(context || {}),
    ...(options || {}),
  });

// Send a reviewed CD-bridge proposal into a NEW Creative Director project
// (non-destructive). Returns { project } — the seeded CD project with its
// treatment applied. Callers own their own error UI, so pass { silent: true }.
export const sendWritersRoomCdBridge = (workId, proposal, options) =>
  request(`/writers-room/works/${enc(workId)}/cd-bridge/send`, {
    method: 'POST',
    body: JSON.stringify({ proposal }),
    ...(options || {}),
  });

// Synced review (Phase 4): a read-model that maps prose segments ↔ script
// scenes ↔ generated media with provenance + stale detection. Derived on the
// server from the active draft's segment index and the `script` analysis
// snapshot — no separate persistence.
export const getWritersRoomSyncedReview = (workId, options) =>
  request(`/writers-room/works/${enc(workId)}/synced-review`, options);

// Characters (editable bible — separate from immutable analysis snapshots)
export const listWritersRoomCharacters = (workId) =>
  request(`/writers-room/works/${enc(workId)}/characters`);
export const createWritersRoomCharacter = (workId, data, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/characters`, {
    method: 'POST',
    body: JSON.stringify(data),
    ...options,
  });
export const updateWritersRoomCharacter = (workId, characterId, patch, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/characters/${enc(characterId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    ...options,
  });
export const deleteWritersRoomCharacter = (workId, characterId, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/characters/${enc(characterId)}`, {
    method: 'DELETE',
    ...options,
  });

// Selective cast augmentation (#6417) — the write half of the synced review's
// Cast pane. Propose sharpens POPULATED framework fields and writes NOTHING,
// returning `{ proposals: [{ field, before, after, rationale }], fingerprint }`;
// apply takes back only the fields the author ticked. The `fingerprint` is the
// character state the preview was reviewed against — a mismatch is a 409 rather
// than an overwrite of an edit that landed while the model was thinking.
export const proposeWritersRoomCharacterAugmentation = (workId, characterId, { fields, providerId, model } = {}, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/characters/${enc(characterId)}/augment`, {
    method: 'POST',
    body: JSON.stringify({ fields, providerId, model }),
    ...options,
  });
export const applyWritersRoomCharacterAugmentation = (workId, characterId, { fields, fingerprint } = {}, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/characters/${enc(characterId)}/augment/apply`, {
    method: 'POST',
    body: JSON.stringify({ fields, fingerprint }),
    ...options,
  });

// Places / world bible (editable, persists across analysis runs, drives
// scene image gen via slugline match in SceneCard)
export const listWritersRoomPlaces = (workId) =>
  request(`/writers-room/works/${enc(workId)}/places`);
export const createWritersRoomPlace = (workId, data, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/places`, {
    method: 'POST',
    body: JSON.stringify(data),
    ...options,
  });
export const updateWritersRoomPlace = (workId, placeId, patch, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/places/${enc(placeId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    ...options,
  });
export const deleteWritersRoomPlace = (workId, placeId, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/places/${enc(placeId)}`, {
    method: 'DELETE',
    ...options,
  });

// Objects bible (editable; recurring symbolic / physical items extracted by
// the Adapt+Objects pass — letters, hats, keepsakes, McGuffins).
export const listWritersRoomObjects = (workId) =>
  request(`/writers-room/works/${enc(workId)}/objects`);
export const createWritersRoomObject = (workId, data, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/objects`, {
    method: 'POST',
    body: JSON.stringify(data),
    ...options,
  });
export const updateWritersRoomObject = (workId, objectId, patch, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/objects/${enc(objectId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    ...options,
  });
export const deleteWritersRoomObject = (workId, objectId, options = {}) =>
  request(`/writers-room/works/${enc(workId)}/objects/${enc(objectId)}`, {
    method: 'DELETE',
    ...options,
  });

// Exercises
export const listWritersRoomExercises = (workId, options = {}) => {
  const qs = workId ? `?workId=${enc(workId)}` : '';
  return request(`/writers-room/exercises${qs}`, options);
};
export const createWritersRoomExercise = (data, options = {}) => request('/writers-room/exercises', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});
export const finishWritersRoomExercise = (id, data, options = {}) => request(`/writers-room/exercises/${enc(id)}/finish`, {
  method: 'POST',
  body: JSON.stringify(data || {}),
  ...options,
});
export const discardWritersRoomExercise = (id, options = {}) => request(`/writers-room/exercises/${enc(id)}/discard`, {
  method: 'POST',
  ...options,
});
export const promoteWritersRoomExercise = (id, options = {}) => request(`/writers-room/exercises/${enc(id)}/promote`, {
  method: 'POST',
  ...options,
});
