/** Music Video publishing kit, posting and private sharing endpoints. */

import { request } from './apiCore.js';

// ---- Publishing kit (#9281) ----
// Build: platform encodes, thumbnails, captions and chapters from the final
// render → { jobId } (progress over its own SSE URL). Copy: one provider draft,
// then per-field edits; both resolve to { project }.
export const uploadMusicVideoVertical = (id, file, options = {}) => {
  const body = new FormData();
  body.append('video', file);
  return request(`/music-video/${encodeURIComponent(id)}/publish-kit/vertical`, { method: 'POST', body, ...options });
};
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
// What each model call would send (read-only, same builder as the run route): { prompt, promptAdditions }.
export const previewMusicVideoPublishCopy = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/copy/preview`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
export const previewMusicVideoPromotionPlan = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish/promotion-plan/preview`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
export const previewMusicVideoCoverDesign = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/cover-art/design/preview`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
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
// What "Make a new image" would send (read-only): exact prompt, labeled additions and the reference image.
export const previewMusicVideoCoverArt = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/cover-art/preview`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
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

// Source-bound private sharing export; the server rejects stale download URLs.
export const getMusicVideoSharingCopy = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/sharing-copy`, options);
export const prepareMusicVideoSharingCopy = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/sharing-copy`, { method: 'POST', ...options });
export const musicVideoSharingCopyDownloadUrl = (id) => `/api/music-video/${encodeURIComponent(id)}/sharing-copy/download`;

// `sceneId` takes the frame from that shot's selected clip (or still) instead of the final render.
export const captureMusicVideoPublishFrame = (id, atSec, sceneId = null, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/frame`, { method: 'POST', body: JSON.stringify({ atSec, ...(sceneId ? { sceneId } : {}) }), ...options });
// What the frame picker previews: { kind: 'final'|'clip'|'still', src, fps, durationSec }.
export const getMusicVideoPublishFrameSource = (id, sceneId = null, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/frame-source${sceneId ? `?sceneId=${encodeURIComponent(sceneId)}` : ''}`, options);

// A per-release, per-destination Review Hub reminder. No social account access.
export const getPostReminders = (planKey, options = {}) =>
  request(`/human-actions?planKey=${encodeURIComponent(planKey)}`, options);
export const schedulePostReminder = (plan, options = {}) =>
  request('/human-actions/plans', { method: 'POST', body: JSON.stringify(plan), ...options });
export const cancelPostReminder = (planKey, options = {}) =>
  request(`/human-actions/plans/${encodeURIComponent(planKey)}`, { method: 'DELETE', ...options });
