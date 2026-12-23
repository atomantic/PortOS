/**
 * Prepare Making-Of X thread drafts in the PortOS Browser for manual review and posting.
 *
 * Shares the publish drafts' tab lifecycle (`publish/draftTabs.js`): opens a
 * dedicated tab in the operator's signed-in PortOS Browser, fills each thread
 * part's text and its per-part image/video
 * attachments (up to 4 mixed media items per X post), captures a review
 * screenshot, and stops. PortOS never presses Post — the director reviews and
 * publishes in X, then records the top-level post link back on the Making-Of card.
 */

import { existsSync } from 'node:fs';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/fileUtils.js';
import { safeUnder } from '../../lib/ffmpeg.js';
import {
  MAKING_OF_X_MAX_MEDIA_PER_POST,
  MAKING_OF_X_PLATFORMS,
  buildMakingOfVideoLinkPost,
  normalizeMakingOfStory,
  resolveMakingOfPostParts,
} from '../../lib/musicVideo/musicVideoMakingOfStory.js';
import { getHistoryItem } from '../videoGen/history.js';
import { musicVideoEvents } from './events.js';
import { requireProject } from './requireProject.js';
import { createDraftTabs } from './publish/draftTabs.js';
import { withoutFilmingLocations } from './publish/files.js';
import { assertAccount, getPublishPlatforms } from './publish/platforms.js';
import { xAdapter } from './publish/x.js';

const tabs = createDraftTabs({
  idPrefix: 'mvmof',
  emit: (draft, state = draft.state) => musicVideoEvents.emit('making-of-draft', {
    projectId: draft.projectId,
    postId: draft.postId,
    draftId: draft.id,
    state,
  }),
  present: (draft) => ({
    draftId: draft.id,
    projectId: draft.projectId,
    postId: draft.postId,
    summary: draft.summary,
    screenshot: draft.screenshot,
    state: draft.state,
    createdAt: draft.createdAt,
    manualPublication: true,
  }),
});
const { drafts } = tabs;

async function resolveItemFilePath(item, deps = {}) {
  const missing = (detail) => new ServerError(`An attached Making-Of file is missing on disk (${detail})`, {
    status: 422,
    code: 'MAKING_OF_ASSET_MISSING',
  });
  if (item.kind === 'video') {
    const lookup = deps.getVideoHistoryItem || getHistoryItem;
    const entry = await lookup(item.assetId);
    if (!entry?.filename) throw missing(item.label || item.assetId);
    const resolved = safeUnder(PATHS.videos, entry.filename);
    if (!resolved || !existsSync(resolved)) throw missing(entry.filename);
    return { kind: 'video', name: entry.filename, path: resolved };
  }
  const resolved = safeUnder(PATHS.images, item.assetId);
  if (!resolved || !existsSync(resolved)) throw missing(item.assetId);
  return { kind: 'image', name: item.assetId, path: resolved };
}

/** Build the X thread payload (`{ posts: [{ text, mediaFiles }] }`) with disk-verified media paths. */
export async function buildMakingOfXThreadPayload(post, items, deps = {}) {
  if (!MAKING_OF_X_PLATFORMS.has(post.platform)) {
    throw new ServerError('Only X (or multi-platform) Making-Of posts can fill an X thread draft', {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }
  const parts = resolveMakingOfPostParts(post, items);
  if (!parts.length) {
    throw new ServerError('Add post text before filling an X draft', {
      status: 422,
      code: 'MAKING_OF_EMPTY_POST',
    });
  }
  const posts = [];
  let attachments = 0;
  for (const part of parts) {
    if (part.items.length > MAKING_OF_X_MAX_MEDIA_PER_POST) {
      throw new ServerError(`X allows at most ${MAKING_OF_X_MAX_MEDIA_PER_POST} media items per post (Part ${part.index + 1} has ${part.items.length})`, {
        status: 422,
        code: 'VALIDATION_ERROR',
      });
    }
    const mediaFiles = [];
    for (const item of part.items) {
      mediaFiles.push(await resolveItemFilePath(item, deps));
    }
    attachments += mediaFiles.length;
    posts.push(mediaFiles.length ? { text: part.text, mediaFiles } : { text: part.text });
  }
  let videoLink = null;
  if (deps.includeVideoLink && deps.videoXUrl) {
    const trimmedUrl = String(deps.videoXUrl).trim();
    const alreadyLinked = posts.some((entry) => entry.text.includes(trimmedUrl));
    const closingText = alreadyLinked ? null : buildMakingOfVideoLinkPost(deps.projectName, trimmedUrl);
    if (closingText) {
      posts.push({ text: closingText });
      videoLink = trimmedUrl;
    }
  }
  return { posts, attachments, videoLink };
}

/**
 * Open a new PortOS Browser tab on X, type every part of the Making-Of thread,
 * attach each part's chosen images/videos, and pause for human review & posting.
 */
export async function prepareMakingOfXDraft(projectId, postId, options = {}, deps = {}) {
  const project = await requireProject(projectId);
  const story = normalizeMakingOfStory(project.makingOfStory);
  const post = story.posts.find((entry) => entry.id === postId);
  if (!post) throw new ServerError('Making-of post not found', { status: 404, code: 'NOT_FOUND' });

  if (post.status === 'posted' && options.again !== true) {
    throw new ServerError('Already posted to X. Confirm "Post again" to fill another draft', {
      status: 409,
      code: 'PUBLISH_ALREADY_POSTED',
      context: { postId, urls: post.publishedUrl ? [post.publishedUrl] : [] },
    });
  }

  const platforms = deps.platforms || await getPublishPlatforms();
  const { payload, mediaDir } = await withoutFilmingLocations(await buildMakingOfXThreadPayload(post, story.items, {
    ...deps,
    includeVideoLink: options.includeVideoLink === true,
    projectName: project.name,
    videoXUrl: project.publishKit?.posts?.x?.url || '',
  }));
  const adapter = deps.adapter || xAdapter;

  const progress = (state, message) => musicVideoEvents.emit('making-of-draft', { projectId, postId, state, message });
  return tabs.open({
    deps,
    label: `Making Of (${post.title.slice(0, 32)})`,
    stepLabel: 'X',
    opening: 'Opening X in the PortOS Browser',
    progress,
    mediaDir,
    replaces: (previous) => previous.projectId === projectId && previous.postId === postId,
  }, async (page) => {
    const adapterSummary = await adapter.prepare(page, payload);
    // Guard against filling into the wrong signed-in X account when one is configured.
    assertAccount(platforms, 'x', adapterSummary?.account);
    const summary = {
      ...adapterSummary,
      attachments: payload.attachments,
      mediaPerPost: payload.posts.map((entry) => entry.mediaFiles?.length || 0),
      ...(payload.videoLink ? { videoLink: payload.videoLink } : {}),
    };
    return { projectId, postId, payload, summary };
  }, (draft) => {
    tabs.emit(draft);
    console.log(`📝 Making-Of X draft filled for music-video ${projectId.slice(0, 8)} post ${postId} [${draft.id.slice(6, 14)}] (${payload.posts.length} parts, ${payload.attachments} files)`);
    return tabs.present(draft);
  });
}

/** List live Making-Of X drafts for `projectId`, re-checking detached tabs. */
export function listMakingOfXDrafts(projectId, deps = {}) {
  return tabs.list(projectId, deps);
}

/** Close and discard an open Making-Of X draft without posting it. */
export function discardMakingOfXDraft(projectId, draftId, deps = {}) {
  return tabs.discard(projectId, draftId, deps);
}

/**
 * Detach any open drafts for `postId` after the director records the published post.
 * Leaves the browser tab untouched so the newly posted X thread stays open.
 */
export async function detachMakingOfXDraftsForPost(projectId, postId) {
  for (const draft of [...drafts.values()]) {
    if (draft.projectId !== projectId || draft.postId !== postId) continue;
    drafts.delete(draft.id);
    await tabs.detach(draft);
    tabs.emit(draft, 'posted');
  }
}

export function __resetMakingOfXDrafts() {
  for (const draft of drafts.values()) clearTimeout(draft.timer);
  drafts.clear();
}
