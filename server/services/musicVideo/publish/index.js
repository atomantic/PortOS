/**
 * Prepare external platform drafts for manual review and publication.
 *
 * Draft preparation requires an existing authenticated session, including agents.
 * PortOS never submits a draft; the operator publishes in the destination
 * platform. Where a platform lands the filled tab on the new post's own page,
 * PortOS records that link itself; otherwise the operator pastes it. Adapter
 * preparation runs in a serialized, dedicated browser tab. Existing drafts can
 * be discarded or replaced.
 */
import { hasPublishReceipt } from '../../../lib/musicVideo/musicVideoPublishExports.js';
import { ACCOUNT_OPTION } from '../../../lib/musicVideo/musicVideoPublishAccount.js';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS, ensureDir } from '../../../lib/fileUtils.js';
import { findFfmpeg, probeVideoDuration, runFfmpegProcess } from '../../../lib/ffmpeg.js';
import { nativeRenderForTarget, nativeTargetUsesVideo, nativeRenderCurrent } from '../../../lib/musicVideo/releaseVariants.js';
import { getProject, mutateProjectRecord, requireProject } from '../../mediaPublish/owners.js';
import { buildPublishPayload, publishPreviewParts, publishSongUrl } from './payloads.js';
import { missingReleaseFile, resolvePublishFiles, withoutFilmingLocations } from './files.js';
import { getHistoryItem } from '../../videoGen/history.js';
import { activeTrackSunoUrl } from '../../../lib/sunoSong.js';
import { canonicalizeSunoUrl, isSunoShareLink, readSunoSongTitle } from '../../sunoShareLink.js';
import { connectPortosBrowser, serializeBrowserOperation as serialize } from './browser.js';
import { createDraftTabs } from './draftTabs.js';
import { assertAccount, assertPlatformEnabled, getPublishPlatforms, normalizePost } from './platforms.js';
import { PRIVATE_DRAFT_WARNING, youtubeAdapter, shortsAdapter } from './youtube.js';
import { tiktokAdapter } from './tiktok.js';
import { instagramAdapter } from './instagram.js';
import { xAdapter } from './x.js';
import { linkedinAdapter } from './linkedin.js';
import { facebookAdapter } from './facebook.js';
import { redditAdapter } from './reddit.js';
import { stackerNewsAdapter } from './stackerNews.js';
import { SUBSTACK_DRAFT_WARNING, substackAdapter } from './substack.js';
import { substackNotesAdapter } from './substackNotes.js';
import { sunoAdapter } from './suno.js';
import { sunoHookAdapter } from './sunoHook.js';
import { distrokidAdapter } from './distrokid.js';
import { musicVideoEvents } from '../events.js';
import { CROSS_LINK_ADAPTERS } from './crossLinkEdits.js';
import { carriedLinks, crossLinkBackfill, crossLinkVideoLabel, dropCarriedLink, mergeCarriedLinks } from '../../../lib/musicVideo/musicVideoCrossLinks.js';

const PUBLISH_ADAPTERS = Object.freeze({
  youtube: youtubeAdapter, shorts: shortsAdapter, tiktok: tiktokAdapter, instagram: instagramAdapter,
  x: xAdapter, linkedin: linkedinAdapter, facebook: facebookAdapter, reddit: redditAdapter, stackerNews: stackerNewsAdapter, substack: substackAdapter, substackNotes: substackNotesAdapter, suno: sunoAdapter, sunoHook: sunoHookAdapter, distrokid: distrokidAdapter,
});
const tabs = createDraftTabs({
  idPrefix: 'mvpub',
  emit: (draft, state = draft.state) => musicVideoEvents.emit('publish-draft', {
    projectId: draft.projectId, draftId: draft.id, target: draft.target, state,
  }),
  present: (draft) => ({
    draftId: draft.id, projectId: draft.projectId, target: draft.target, summary: draft.summary,
    screenshot: draft.screenshot, state: draft.state, createdAt: draft.createdAt, manualPublication: true,
    // The song page a Suno share link resolved to, so the form can show it.
    songUrl: draft.payload?.songUrl ?? null,
  }),
});
const { drafts } = tabs;

// Partial fills, by project and target: false = draft may exist without an upload;
// true = upload may have begun. The guard survives retries within this session.
const partialFills = new Map();
const fillKey = (projectId, target) => `${projectId}:${target}`;
export const partialReleaseFills = id => [...partialFills.keys()].filter(key => key.startsWith(`${id}:`)).map(key => key.slice(id.length + 1));
export const clearPartialReleaseFill = (id, target) => partialFills.delete(fillKey(id, target));
const partialFillRefusal = (target, uploaded) => new ServerError(
  uploaded
    ? `${target === 'substack' ? `${SUBSTACK_DRAFT_WARNING} A video upload may already have started.` : PRIVATE_DRAFT_WARNING} Upload again anyway only if you want a second copy.`
    : `${SUBSTACK_DRAFT_WARNING} No video upload was started. Create another draft anyway only if you want a new one.`,
  { status: 409, code: 'PUBLISH_PARTIAL_FILL', context: { target, uploaded, retry: true } },
);

/**
 * Record the post the director just made by hand in a filled tab, and let the
 * tab go: it now shows their post, so it stays open with no session attached.
 */
async function recordDetectedPost(draft, url) {
  if (drafts.get(draft.id) !== draft) return;
  // Keep the draft available for replacement or manual recovery while the write is pending.
  const { project } = await recordPublishPost(draft.projectId, draft.target, { url, links: draft.payload?.crossLinks, expectedRenderHistoryId: draft.renderHistoryId, nativeRender: draft.payload?.nativeRender });
  if (drafts.get(draft.id) === draft) {
    drafts.delete(draft.id);
    await tabs.detach(draft);
  }
  musicVideoEvents.emit('publish-draft', { projectId: draft.projectId, draftId: draft.id, target: draft.target, state: 'posted', url, project });
  console.log(`🔗 ${draft.target} post recorded for music-video ${draft.projectId.slice(0, 8)}: ${url}`);
}

/**
 * Follow a filled tab while its session is attached: each time it navigates,
 * the adapter's `findPost` says whether it now shows the director's new post
 * (by URL and title). PortOS presses nothing: at most it types a first comment for the director to send (LinkedIn, Facebook).
 */
function watchForPost(draft, adapter) {
  const { page } = draft;
  if (typeof adapter.findPost !== 'function' || typeof page.on !== 'function') return;
  let checking = false;
  let again = false;
  const check = () => {
    if (draft.page !== page || !drafts.has(draft.id)) return;
    if (checking) { again = true; return; }
    checking = true;
    again = false;
    Promise.resolve()
      .then(() => adapter.findPost(page, draft.payload))
      .then((url) => (url ? recordDetectedPost(draft, url) : null))
      .catch((err) => console.warn(`⚠️ publish: ${adapter.label}: could not read the new post's link (${err?.message})`))
      .finally(() => { checking = false; if (again) check(); });
  };
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) check(); });
}

// Suno refuses files at the limit as well as above it (decimal MB).
const SUNO_HOOK_MAX_BYTES = 200_000_000;
async function checkedPublishPayload(target, project, options, { resolveMedia = false } = {}) {
  // A Hook needs song time: tell it how long the final's cold open is (never taken from the request).
  const entry = target === 'sunoHook' && project.renderHistoryId ? await getHistoryItem(project.renderHistoryId) : null;
  const draft = buildPublishPayload(target, project, { ...options, leadSec: entry?.songStartSec });
  if (draft.nativeRender && project.filmVersion && !nativeRenderCurrent(project, draft.nativeRender)) {
    throw new ServerError('That Film render changed. Select the current format.', { status: 409, code: 'FILM_RELEASE_NOT_CURRENT' });
  }
  const notesVideo = target === 'substackNotes' && draft.video;
  const nativeSubstack = target === 'substack' && draft.substackFormat === 'video';
  const payload = resolveMedia || target === 'sunoHook' || notesVideo || nativeSubstack ? resolvePublishFiles(draft) : draft;
  if (notesVideo) {
    const info = await stat(payload.video.path).catch(err => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (!info?.isFile() || info.size === 0) throw missingReleaseFile(payload.video.name);
    const duration = await probeVideoDuration(payload.video.path);
    if (!Number.isFinite(duration) || duration <= 0 || duration > 300) {
      throw new ServerError('Substack Notes needs a readable video no longer than 5 minutes. Choose another cut.', { status: 422, code: 'PUBLISH_ASSET_TOO_LARGE' });
    }
    return resolveMedia ? payload : draft;
  }
  if (target !== 'sunoHook' && !nativeSubstack) return payload;

  const { video } = payload;
  const info = await stat(video.path).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!info?.isFile() || (nativeSubstack && info.size === 0)) throw missingReleaseFile(video.name);
  if (nativeSubstack) {
    if (info.size > 20_000_000_000) throw new ServerError('Substack video uploads must be at most 20 GB. Re-encode the final video first.', { status: 422, code: 'PUBLISH_ASSET_TOO_LARGE' });
    return resolveMedia ? payload : draft;
  }
  if (info.size >= SUNO_HOOK_MAX_BYTES) {
    throw new ServerError('Suno Hook videos must be under 200 MB. Choose a shorter 9:16 cut or rebuild the publishing kit.', {
      status: 422, code: 'PUBLISH_ASSET_TOO_LARGE',
    });
  }
  return payload;
}

// Square cover sizes: Suno shows 1500px; stores ask distributors for 3000px.
const SQUARE_COVER_PX = { suno: 1500, distrokid: 3000 };

/** Cut the frame a platform shows before play: TikTok's cover (9:16 frame), Suno's and DistroKid's (square). */
async function withCovers(target, payload, deps) {
  if (target !== 'tiktok' && !SQUARE_COVER_PX[target]) return payload;
  const source = target === 'tiktok' ? payload.video?.path : payload.cover?.path;
  if (!source) return payload;
  // Composed cover art is already a store-size square.
  if (target === 'distrokid' && payload.cover?.square) return payload;
  // A store rejects a non-square cover, so DistroKid gets no draft rather than the 16:9 frame.
  const uncut = () => {
    if (target === 'distrokid') throw new ServerError('Could not cut the square cover art: ffmpeg is unavailable or failed', { status: 422, code: 'PUBLISH_ASSET_MISSING' });
    return payload;
  };
  const ffmpeg = await (deps.findFfmpeg || findFfmpeg)();
  if (!ffmpeg) return uncut();
  await ensureDir(PATHS.videoThumbnails);
  const out = join(PATHS.videoThumbnails, `publish-cover-${target}-${Date.now()}.jpg`);
  const args = target === 'tiktok'
    ? ['-hide_banner', '-loglevel', 'error', '-ss', String(payload.coverAtSec || 0), '-i', source, '-frames:v', '1', '-q:v', '2', '-y', out]
    : ['-hide_banner', '-loglevel', 'error', '-i', source, '-vf', `crop='min(iw,ih)':'min(iw,ih)',scale=${SQUARE_COVER_PX[target]}:${SQUARE_COVER_PX[target]}:flags=lanczos`, '-frames:v', '1', '-q:v', '2', '-y', out];
  const result = await (deps.runFfmpegProcess || runFfmpegProcess)({ bin: ffmpeg, args });
  return result.ok ? { ...payload, cover: { dir: 'videoThumbnails', name: out.split(/[\\/]/).pop(), path: out } } : uncut();
}

/** Options named once under Where you post: DistroKid's artist, Substack's publication. */
function withPlatformDefaults(target, options, platforms) {
  if (target === 'substackNotes') return { ...options, expectedAccount: platforms?.substackNotes?.account || null };
  const key = ACCOUNT_OPTION[target];
  if (!key) return options;
  const platform = platforms?.[target];
  return {
    ...options, [key]: options?.[key] || platform?.account || '',
    ...(target === 'distrokid' ? { fillMandatoryChecks: platform?.fillMandatoryChecks === true } : {}),
  };
}

// The Suno targets find the song by the id in its page URL; a share link
// (suno.com/s/…, what Suno's Share button copies) carries none until followed.
const SUNO_SONG_TARGETS = new Set(['suno', 'sunoHook']);
async function withSongPage(target, project, options, deps) {
  if (!SUNO_SONG_TARGETS.has(target)) return options;
  const url = publishSongUrl(project, options);
  if (!url && project.trackId) {
    const { getTrack } = await import('../../tracks/index.js');
    const songUrl = activeTrackSunoUrl(await getTrack(project.trackId));
    return songUrl ? { ...options, songUrl } : options;
  }
  if (!isSunoShareLink(url)) return options;
  const songUrl = await canonicalizeSunoUrl(url, deps).catch(() => {
    throw new ServerError('That Suno share link did not open a song page. Open it in a browser and paste the suno.com/song/… address it lands on', { status: 422, code: 'PUBLISH_ASSET_MISSING' });
  });
  return { ...options, songUrl };
}

// A Hook finds its song in Suno's picker by name, and a song renamed on Suno keeps only its id:
// search for the title Suno shows now. The project's name stands when the page gives none.
async function withSunoTitle(target, payload, deps) {
  if (target !== 'sunoHook' || !payload.songId) return payload;
  const title = await (deps.readSongTitle || readSunoSongTitle)(payload.songId).catch(() => '');
  return title ? { ...payload, title } : payload;
}

/** The release audio a distributor uploads: the project's own source song. */
async function withAudio(target, payload, project, deps) {
  if (target !== 'distrokid') return payload;
  const resolveAudio = deps.resolveAudio || (await import('../projects/projectAudio.js')).resolveProjectAudioPath;
  const noSong = (message) => new ServerError(message, { status: 422, code: 'PUBLISH_ASSET_MISSING' });
  // The resolver speaks in analysis terms (NO_AUDIO, a stale track link); say what publishing needs instead.
  const path = await resolveAudio(project).catch((err) => {
    throw err?.code === 'NO_AUDIO' ? noSong('Set the project\'s song (a track or an uploaded file) before sending it to DistroKid')
      : noSong(`The project's song can't be found (${err?.message || 'unknown error'}): set the project audio again`);
  });
  if (!path || !existsSync(path)) throw noSong('The song file is missing on disk: set the project audio again');
  return { ...payload, audio: { path } };
}

/**
 * Fill `target`'s post for this project and park it for the director's review.
 * Resolves `{ draftId, target, summary, screenshot }` (a data: URL).
 */
const preparingReleases = new Map();
export const hasOpenReleaseDrafts = id => preparingReleases.has(id) || [...drafts.values()].some(draft => draft.projectId === id) || [...partialFills.keys()].some(key => key.startsWith(`${id}:`));

export async function preparePublishDraft(projectId, target, options = {}, deps = {}) {
  preparingReleases.set(projectId, (preparingReleases.get(projectId) ?? 0) + 1);
  try { return await preparePublishDraftNow(projectId, target, options, deps); }
  finally {
    const count = preparingReleases.get(projectId) - 1;
    if (count) preparingReleases.set(projectId, count);
    else preparingReleases.delete(projectId);
  }
}

async function preparePublishDraftNow(projectId, target, options = {}, deps = {}) {
  const adapter = (deps.adapters || PUBLISH_ADAPTERS)[target];
  if (!adapter) throw new ServerError(`Unknown publish target: ${target}`, { status: 400, code: 'VALIDATION_ERROR' });
  const platforms = deps.platforms || await getPublishPlatforms();
  assertPlatformEnabled(platforms, target);
  const project = await requireProject(projectId);
  if (project.publishKit?.skippedTargets?.includes(target)) {
    throw new ServerError(`${adapter.label} is skipped for this release — click Undo under "Skipped for this release" to post there`, { status: 409, code: 'PUBLISH_TARGET_SKIPPED', context: { target } });
  }
  // A platform already posted to gets a second draft only when the director says so:
  // otherwise one stray click is one duplicate post.
  const existing = project.publishKit?.posts?.[target];
  if (hasPublishReceipt(existing) && options.again !== true) {
    const urls = existing.url ? [existing.url] : [];
    throw new ServerError(`Already posted to ${adapter.label}. Confirm "Post again" to fill another draft`, { status: 409, code: 'PUBLISH_ALREADY_POSTED', context: { target, urls } });
  }
  // A fill that failed after the platform kept the upload (a YouTube Private draft) is not repeated
  // until the director says so: each retry would add another video to the channel.
  const assertUploadAllowed = () => {
    const key = fillKey(projectId, target);
    if (partialFills.has(key) && options.uploadAgain !== true) throw partialFillRefusal(target, partialFills.get(key));
  };
  assertUploadAllowed();
  const effective = project.filmVersion ? { releaseRenderId: project.publishKit?.postOptions?.[target]?.releaseRenderId, ...options } : options;
  const resolved = await withSongPage(target, project, withPlatformDefaults(target, effective, platforms), deps);
  let payload = await checkedPublishPayload(target, project, resolved, { resolveMedia: true });
  payload = await withAudio(target, payload, project, deps);
  payload = await withCovers(target, payload, deps);
  payload = await withSunoTitle(target, payload, deps);
  const shared = await withoutFilmingLocations(payload);
  payload = shared.payload;
  const progress = (state, message) => musicVideoEvents.emit('publish-draft', { projectId, target, state, message });
  return tabs.open({
    deps, label: adapter.label, stepLabel: adapter.label, opening: `Opening ${adapter.label} in the PortOS Browser`, progress, mediaDir: shared.mediaDir,
    // Requests can pass the first check together while a previous browser fill
    // is still running. Recheck inside the serialized lane before opening a tab.
    beforeOpen: async () => {
      assertUploadAllowed();
      if (projectId.startsWith('mp-')) {
        const current = await requireProject(projectId);
        if (current.renderHistoryId !== project.renderHistoryId || (payload.nativeRender && !nativeRenderCurrent(current, payload.nativeRender))) throw new ServerError('The release render changed. Review the current render before filling.', { status: 409, code: 'FILM_RELEASE_NOT_CURRENT' });
      }
    },
    replaces: (previous) => previous.projectId === projectId && previous.target === target,
  }, async (page) => {
    if (projectId.startsWith('mp-')) {
      const current = await requireProject(projectId);
      if (current.renderHistoryId !== project.renderHistoryId || (payload.nativeRender && !nativeRenderCurrent(current, payload.nativeRender))) throw new ServerError('The release render changed. Review it before filling.', { status: 409, code: 'FILM_RELEASE_NOT_CURRENT' });
    }
    const summary = await adapter.prepare(page, payload).catch((err) => {
      if (err?.code === 'PUBLISH_PARTIAL_FILL') {
        const key = fillKey(projectId, target);
        const previousUpload = partialFills.get(key) === true;
        // Only an explicit false proves this attempt never began uploading.
        // An earlier ambiguous upload is not erased by another failed retry.
        partialFills.set(key, previousUpload || err.context?.uploaded !== false);
        if (previousUpload && err.context?.uploaded === false) {
          throw new ServerError(`${err.message} An earlier attempt may already have started an upload.`, {
            status: 409, code: err.code, context: { ...err.context, uploaded: true },
          });
        }
      }
      throw err;
    });
    partialFills.delete(fillKey(projectId, target));
    // A dedicated account for this content must be the one signed in (where the adapter can tell).
    assertAccount(platforms, target, summary?.account);
    return { projectId, target, payload, summary, renderHistoryId: project.renderHistoryId };
  }, (draft) => {
    watchForPost(draft, adapter);
    tabs.emit(draft);
    console.log(`📝 ${adapter.label} draft filled for music-video ${projectId.slice(0, 8)} [${draft.id.slice(6, 14)}]`);
    return tabs.present(draft);
  });
}

/**
 * What Fill draft would post for `target` with these options, without opening
 * anything: `{ ready: true, parts }` (the rows the director reads), or
 * `{ ready: false, problem }` naming what is missing, in the words Fill draft
 * would refuse with.
 */
export async function previewPublishPost(projectId, target, options = {}, deps = {}) {
  const adapter = (deps.adapters || PUBLISH_ADAPTERS)[target];
  if (!adapter) throw new ServerError(`Unknown publish target: ${target}`, { status: 400, code: 'VALIDATION_ERROR' });
  const project = await requireProject(projectId);
  if (project.publishKit?.skippedTargets?.includes(target)) {
    return { ready: false, problem: `${adapter.label} is skipped for this release — click Undo under "Skipped for this release" to post there` };
  }
  const platforms = deps.platforms || await getPublishPlatforms();
  const effective = project.filmVersion ? { releaseRenderId: project.publishKit?.postOptions?.[target]?.releaseRenderId, ...options } : options;
  return withSongPage(target, project, withPlatformDefaults(target, effective, platforms), deps)
    .then((resolved) => checkedPublishPayload(target, project, resolved))
    .then((payload) => ({ ready: true, parts: publishPreviewParts(target, project, payload) }), (err) => {
      if (err?.status === 422 || err?.status === 409) return { ready: false, problem: err.message };
      throw err;
    });
}

/** Close a draft without posting it. */
export function discardPublishDraft(projectId, draftId, deps = {}) {
  return tabs.discard(projectId, draftId, deps);
}

/** A project's live drafts, each with whether its tab is still open (so a reloaded card can rehydrate). */
export function listPublishDrafts(projectId, deps = {}) {
  return tabs.list(projectId, deps);
}

/**
 * Record or update one platform's post by hand: its link, reception
 * (good/mixed/poor) and notes, and `links`, the release's other posts it now
 * links to (added to what it linked already). A link pasted for a post filled
 * here takes the links that draft carried.
 */
export async function recordPublishPost(projectId, target, input = {}, deps = {}) {
  // The Suno post's link is the song the Hook plays: keep its song page, not a share link.
  if (target === 'suno' && isSunoShareLink(input.url)) input = { ...input, url: await canonicalizeSunoUrl(input.url, deps).catch(() => input.url) };
  if ((input.url || input.posted === true) && !input.expectedRenderHistoryId) {
    const filled = [...drafts.values()].filter((d) => d.projectId === projectId && d.target === target).at(-1);
    if (input.releaseRenderId && filled?.payload?.nativeRender && input.releaseRenderId !== filled.payload.nativeRender.renderHistoryId) {
      throw new ServerError('The open draft uses a different Film format. Discard it or record its exact render before recording this selection.', { status: 409, code: 'FILM_RELEASE_NOT_CURRENT' });
    }
    if (!input.links && filled?.payload?.crossLinks) input = { ...input, links: filled.payload.crossLinks };
    if (filled?.renderHistoryId) input = { ...input, expectedRenderHistoryId: filled.renderHistoryId, nativeRender: filled.payload?.nativeRender };
  }
  // An old Film draft already filled in the browser may still be recorded
  // against its exact earlier source, but a new manual done mark must not
  // turn a stale Film release into a newly published one.
  const historicalReceipt = Boolean(input.expectedRenderHistoryId);
  if (projectId.startsWith('mp-') && (input.url || input.posted === true) && !historicalReceipt) {
    const current = await getProject(projectId);
    if (current?.filmVersion && !current.filmVersion.canPublish
        && (!hasPublishReceipt(current.publishKit?.posts?.[target]) || current.publishKit?.posts?.[target]?.url !== input.url)) {
      throw new ServerError('Open the current Film release before recording a new post.', { status: 409, code: 'FILM_RELEASE_NOT_CURRENT' });
    }
  }
  // Recording the post means the director finished that upload by hand.
  if (input.url) partialFills.delete(fillKey(projectId, target));
  const { project } = await mutateProjectRecord(projectId, (current) => {
    if (input.expectedRenderHistoryId && current.renderHistoryId !== input.expectedRenderHistoryId) throw new ServerError('This draft belongs to an earlier render. Its link cannot be recorded against this release version.', { status: 409, code: 'FILM_RELEASE_NOT_CURRENT' });
    const kit = current.publishKit && typeof current.publishKit === 'object' ? current.publishKit : {};
    let posts = { ...(kit.posts || {}) };
    const before = posts[target];
    const recording = Boolean(input.url || input.posted === true);
    if (current.filmVersion && recording && !input.nativeRender) {
      const options = { ...kit.postOptions?.[target], ...(input.releaseRenderId && { releaseRenderId: input.releaseRenderId }) };
      if (nativeTargetUsesVideo(target, options)) {
        const selected = nativeRenderForTarget(current, target, options);
        if (!selected) throw new ServerError('Choose a current native Film render before recording a post.', { status: 409, code: 'FILM_RELEASE_NOT_CURRENT' });
        input = { ...input, nativeRender: selected };
      }
    }
    const hasBefore = hasPublishReceipt(before);
    const beforeRenderId = before?.preparedRender?.renderHistoryId ?? current.renderHistoryId;
    const otherRender = Boolean(current.filmVersion && recording && input.nativeRender && hasBefore && input.nativeRender.renderHistoryId !== beforeRenderId);
    if (otherRender && input.url && before.url === input.url) {
      throw new ServerError('That link is already recorded for the earlier render. Record the new post’s own link or mark it done separately.', { status: 409, code: 'FILM_RELEASE_NOT_CURRENT' });
    }
    const replaced = otherRender || (!!before?.url && typeof input.url === 'string' && input.url.trim() !== before.url);
    const receiptChanged = recording && (!hasBefore || replaced || Boolean(input.url && !before.url));
    // A replacement post starts over: only the links its own draft carried.
    if (replaced) input = { ...input, links: mergeCarriedLinks([], input.links) };
    else if (Array.isArray(input.links) && before) input = { ...input, links: mergeCarriedLinks(carriedLinks(kit, target), input.links) };
    const next = normalizePost(replaced && current.filmVersion ? undefined : before, input);
    if (receiptChanged && input.nativeRender) next.preparedRender = input.nativeRender;
    const postHistory = replaced && current.filmVersion ? [...(kit.postHistory || []), { target, receipt: before }] : kit.postHistory;
    // Other posts that linked the old URL no longer link this post.
    if (replaced) posts = dropCarriedLink(kit, posts, target);
    posts[target] = next;
    return { project: { ...current, publishKit: { ...kit, posts, postHistory } } };
  }, { historicalReceipt: true });
  return { project, post: project.publishKit.posts[target] };
}

/** Turn on or off whether new drafts list the release's other posts. */
export async function setPublishCrossLinks(projectId, enabled) {
  const { project } = await mutateProjectRecord(projectId, (current) => {
    const kit = current.publishKit && typeof current.publishKit === 'object' ? current.publishKit : {};
    return { project: { ...current, publishKit: { ...kit, crossLinks: enabled === true } } };
  });
  return { project };
}

/**
 * Open a posted platform's edit form (or a reply under it) in the PortOS
 * Browser and add the links to the release's posts it lacks. Nothing is
 * saved or posted: the director reviews the tab and saves it, then marks it
 * linked here. Resolves `{ target, links, summary, screenshot }`.
 */
export async function prepareCrossLinkEdit(projectId, target, deps = {}) {
  const adapter = (deps.crossLinkAdapters || CROSS_LINK_ADAPTERS)[target];
  if (!adapter) throw new ServerError(`No cross-link edit for ${target}`, { status: 400, code: 'VALIDATION_ERROR' });
  const project = await requireProject(projectId);
  const row = crossLinkBackfill(project.publishKit, { videoLabel: crossLinkVideoLabel(project) }).find((r) => r.target === target);
  if (!row) throw new ServerError(`Record the ${adapter.label} post's link first`, { status: 422, code: 'PUBLISH_ASSET_MISSING' });
  if (!row.missing.length) throw new ServerError(`The ${adapter.label} post already links every other post`, { status: 409, code: 'PUBLISH_CROSS_LINKS_CURRENT' });
  let tab = null;
  return serialize(async () => {
    if (projectId.startsWith('mp-')) {
      const current = await requireProject(projectId);
      if (current.renderHistoryId !== project.renderHistoryId) throw new ServerError('The release render changed. Review the current render before editing a post.', { status: 409, code: 'FILM_RELEASE_NOT_CURRENT' });
    }
    const { browser, context } = await (deps.connect || connectPortosBrowser)();
    try {
      const page = await context.newPage();
      tab = page;
      await page.bringToFront();
      const summary = await adapter.prepare(page, row);
      const shot = await page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => null);
      console.log(`🔗 ${adapter.label} cross-link edit filled for music-video ${projectId.slice(0, 8)}`);
      return { target, links: row.missing.map((l) => l.target), summary, screenshot: shot ? `data:image/jpeg;base64,${shot.toString('base64')}` : null };
    } catch (err) {
      if (err?.code !== 'PUBLISH_EDIT_INTERRUPTED') await tab?.close().catch(() => {});
      throw err;
    } finally {
      await browser.close().catch(() => {}); // disconnects; the tab stays open for the director
    }
  }, { label: `${adapter.label} links edit`, focus: () => tab?.bringToFront() });
}

/** Undo a platform's "done": drop its post record (a mistaken mark, or a post taken down). */
export async function removePublishPost(projectId, target) {
  const { project } = await mutateProjectRecord(projectId, (current) => {
    const kit = current.publishKit && typeof current.publishKit === 'object' ? current.publishKit : {};
    if (!kit.posts?.[target]) return { project: current };
    const { [target]: _removed, ...rest } = kit.posts;
    return { project: { ...current, publishKit: { ...kit, posts: dropCarriedLink(kit, rest, target) } } };
  });
  return { project };
}
