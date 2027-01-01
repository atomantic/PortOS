/** Music Video production runs, review, treatment, ingredients and Cast & Sets endpoints. */

import { request } from './apiCore.js';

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
// One project's list card, as the project list returns it.
export const getMusicVideoProjectCard = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}?view=card`, options);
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
// `{ size: 'thumb' }` asks for a small preview (image or video poster) for tiles.
export const musicVideoDevArtifactFileUrl = (id, artifactId, version = null, { size = null } = {}) => {
  const params = new URLSearchParams();
  if (version) params.set('version', String(version));
  if (size) params.set('size', size);
  return `/api/music-video/${encodeURIComponent(id)}/dev-artifacts/${encodeURIComponent(artifactId)}/file${params.size ? `?${params}` : ''}`;
};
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

export const getMusicVideoDependencyImpact = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/dependency-impact`, options);
export const startMusicVideoDependencyRepair = (id, basis, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/dependency-repairs`, { method: 'POST', body: JSON.stringify({ basis }), ...options });

// Human-reviewed production planning and proof. These never accept approval state in a project PATCH.
export const getMusicVideoProductionReview = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review`, options);
// `{ reviewedRevisions, approvalHistory }`: the archived evidence the open-project read leaves out.
export const getMusicVideoReviewHistory = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/review-history`, options);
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

export const importMusicVideoDocumentShots = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/document-shots`, { method: 'POST', body: JSON.stringify(body), ...options });

// #16506: manual adjustments that true up a project's render spend (a project read carries the spend itself).
// An adjustment body is { lane, actualUsd } (what the lane really cost) or { lane, usd } (an amount to add), plus an optional note.
const spendPath = (id) => `/music-video/${encodeURIComponent(id)}/spend`;
export const addMusicVideoSpendAdjustment = (id, body, options = {}) => request(`${spendPath(id)}/adjustments`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const deleteMusicVideoSpendAdjustment = (id, adjustmentId, options = {}) => request(`${spendPath(id)}/adjustments/${encodeURIComponent(adjustmentId)}`, {
  method: 'DELETE', ...options,
});
