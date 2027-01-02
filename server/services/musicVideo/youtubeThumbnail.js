/**
 * Music Video — the YouTube thumbnail.
 *
 * `project.publishKit.youtubeThumbnail` holds one composed 16:9 image: a
 * source (a video frame the kit kept, or any gallery image: a shot's still,
 * a cover photo, a Cast & Sets render) cropped 16:9, with the song title set
 * over it by code in the song's cover lettering, laid out for a feed (large,
 * to one side, clear of the duration badge; lib/musicVideo/musicVideoCoverOverlay.js).
 * The YouTube post uploads it in place of a bare frame. No AI call: the
 * lettering is the cover's design (the artist's saved style for a song with
 * none of its own), and a new design re-sets this too.
 *
 *   youtubeThumbnail: { filename, source: { kind, filename }, title,
 *                       focusX, focusY, lettering, composedAt }
 *                       generated: [galleryFilename…],
 *                       pending: { requestId, jobId, mode, requestedAt } | null,
 *                       lastError }
 *   youtubeThumbnailTests: [{ filename, source, title, … }] (at most 3)
 *
 * "Paint the title" asks the install's image generator to restyle a chosen
 * frame with the title drawn into it as display lettering (an image model
 * draws far livelier type than code can set). The job is tagged
 * `musicVideo: { projectId, youtubeThumbnail: { requestId } }`; its completion
 * hook (musicVideoCoverArtImageHook.js) makes the result the thumbnail, bare.
 * What PortOS adds to the director's words is one labeled addition, previewed
 * by the same builder before the send.
 *
 * The test set is the variants kept for YouTube's Test & Compare, which runs
 * up to three thumbnails on a published video. Adding one keeps the made
 * thumbnail as it is now; making the next one leaves it in place.
 */
import { defaultArtworkTitle } from '../../lib/musicVideo/artworkTitle.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { ServerError } from '../../lib/errorHandler.js';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { safeUnder } from '../../lib/ffmpeg.js';
import { composeYoutubeThumbnail } from './coverArtCompose.js';
import { listCoverFonts, registerCoverFonts } from './coverFonts.js';
import { defaultImageRoute, projectCoverArt, songCoverDesign, sourcePath } from './coverArtShared.js';
import { promptAddition } from '../../lib/modelInput.js';
import { THUMBNAIL_MADE_FIELDS } from '../../lib/musicVideo/publishKitFields.js';
import { trimTo } from '../../lib/textUtils.js';
import { musicVideoEvents } from './events.js';
import { getSettings, updateSettingsWith } from '../settings.js';
import { getProject, mutateProjectRecord, requireProject } from '../mediaPublish/owners.js';
import { projectPublishKit, releaseKitFiles } from './publishKit.js';
import { artworkImageDefaults, createArtworkImageRequest, readArtwork } from './artworkImageRequest.js';

const MAX_THUMBNAIL_TESTS = 3;
// Asked for 16:9; the compose crops whatever size the backend returns to 1280x720.
const PAINT_SIZE = { width: 1536, height: 864 };
// The fields a thumbnail (or a test variant) is: what was made, from what.
const MADE_FIELDS = [...THUMBNAIL_MADE_FIELDS, 'source'];
const madeOf = (thumb) => Object.fromEntries(MADE_FIELDS.filter((k) => thumb[k] !== undefined).map((k) => [k, thumb[k]]));

const defaults = { ...artworkImageDefaults, defaultRoute: defaultImageRoute };
let deps = { ...defaults };
export function __setYoutubeThumbnailDepsForTests(overrides) { deps = { ...defaults, ...overrides }; }

const imageRequest = createArtworkImageRequest({
  key: 'youtubeThumbnail',
  owner: 'music-video-youtube-thumbnail',
  getDeps: () => deps,
  compose: (projectId, filename) => composeProjectYoutubeThumbnail(projectId, {
    source: { kind: 'image', filename }, lettering: false, focusX: 0.5, focusY: 0.5,
  }),
  logName: 'YouTube thumbnail',
  action: 'painting',
  errors: {
    inProgress: 'A thumbnail is already being painted',
    inProgressCode: 'THUMBNAIL_IN_PROGRESS',
    routeCode: 'THUMBNAIL_ROUTE_UNAVAILABLE',
    queue: 'The thumbnail could not be queued',
    render: 'The thumbnail render was',
    compose: 'The thumbnail could not be made',
  },
});

export const reconcileInterruptedYoutubeThumbnail = imageRequest.reconcileInterrupted;

const thumbError = (status, code, message) => new ServerError(message, { status, code });

const projectYoutubeThumbnail = (project) => readArtwork(project, 'youtubeThumbnail');

// A kit frame the made thumbnail was cut from stays usable after a rebuild drops it from the
// kit (releaseKitFiles keeps its file), so new lettering and re-crops still find it.
function thumbnailSourcePath(project, from, thumb) {
  const name = basename(String(from?.filename || ''));
  const kept = from?.kind === 'thumbnail' && thumb.source?.kind === 'thumbnail' && thumb.source.filename === name
    && !(projectPublishKit(project).thumbnails || []).includes(name) ? safeUnder(PATHS.videoThumbnails, name) : null;
  return kept && existsSync(kept) ? kept : sourcePath(project, from);
}

const unitOr = (value, fallback) => (Number.isFinite(value) ? value : (Number.isFinite(fallback) ? fallback : 0.5));

/** Whether the director last set a title on a thumbnail, for a release with no choice of its own. */
async function rememberedLettering() {
  const settings = await getSettings().catch(() => ({}));
  return settings?.musicVideoPublishing?.thumbnailLettering !== false;
}

/** Save the choice; an unchanged one writes nothing, so no settings change is announced. */
async function rememberLettering(lettering) {
  const saved = (await getSettings().catch(() => ({})))?.musicVideoPublishing?.thumbnailLettering;
  if (saved === lettering) return;
  await updateSettingsWith((current) => ({
    ...current, musicVideoPublishing: { ...current?.musicVideoPublishing, thumbnailLettering: lettering },
  })).catch((err) => console.warn(`⚠️ Music Video thumbnail lettering choice not saved: ${err.message}`));
}

/**
 * Compose the thumbnail from `source` and make it the one the YouTube post
 * uploads. Unset fields keep the last thumbnail's (the title defaults to the
 * cover's title, else the song's name; `lettering` on a first thumbnail to the
 * last choice made on any release). `lettering: false` uses the image bare.
 */
export async function composeProjectYoutubeThumbnail(projectId, { source = null, title, focusX, focusY, lettering } = {}) {
  const project = await requireProject(projectId);
  const thumb = projectYoutubeThumbnail(project);
  const art = projectCoverArt(project);
  const from = source || thumb.source;
  if (!from) throw thumbError(422, 'VALIDATION_ERROR', 'Pick an image for the thumbnail first');
  const path = thumbnailSourcePath(project, from, thumb);
  const next = {
    source: { kind: from.kind, filename: String(from.filename).split(/[\\/]/).pop() },
    title: typeof title === 'string' ? title.trim() : defaultArtworkTitle(thumb.title ?? art.title ?? project.name ?? '').text,
    focusX: unitOr(focusX, thumb.focusX),
    focusY: unitOr(focusY, thumb.focusY),
    lettering: lettering ?? thumb.lettering ?? (thumb.filename ? true : await rememberedLettering()),
  };
  if (next.lettering && !next.title) throw thumbError(422, 'VALIDATION_ERROR', 'Give the thumbnail a title');
  await ensureDir(PATHS.videoThumbnails);
  const fonts = await listCoverFonts();
  await registerCoverFonts(fonts);
  const filename = `youtube-thumb-${String(projectId).slice(3, 11)}-${randomUUID().slice(0, 8)}.jpg`;
  const design = next.lettering ? await songCoverDesign(projectId, art) : art.design || null;
  await composeYoutubeThumbnail({ ...next, design, fonts, source: path, out: safeUnder(PATHS.videoThumbnails, filename) });
  // The JPEG is written in place; the row that first names it and any superseded-file GC commit under one backup lease (#9982).
  const out = await withBackupAssetPublication(async () => {
    let previous = thumb;
    const result = await mutateProjectRecord(projectId, (current) => {
      const kit = projectPublishKit(current);
      previous = projectYoutubeThumbnail(current);
      return { project: { ...current, publishKit: { ...kit, youtubeThumbnail: { ...previous, ...next, filename, composedAt: new Date().toISOString(), lastError: null } } } };
    });
    if (previous.filename && previous.filename !== filename) {
      await releaseKitFiles([previous.filename, ...(previous.source?.kind === 'thumbnail' ? [previous.source.filename] : [])], [filename], projectId);
    }
    return result;
  });
  // A painted image already carries its title, so using it bare says nothing about the director's habit.
  const bareOnPainted = !next.lettering && (thumb.generated || []).includes(next.source.filename);
  if (typeof lettering === 'boolean' && !bareOnPainted) await rememberLettering(lettering);
  console.log(`🖼️ Music Video YouTube thumbnail ${String(projectId).slice(3, 11)} ← ${next.source.filename}`);
  musicVideoEvents.emit('cover-art', { projectId, project: out.project });
  return { project: out.project };
}

/** Re-set a lettered thumbnail in the cover's current design. Null when there is none to re-set. */
export async function recomposeYoutubeThumbnail(projectId) {
  const project = await getProject(projectId);
  const thumb = projectYoutubeThumbnail(project);
  if (!thumb.source || thumb.lettering === false) return null;
  return (await composeProjectYoutubeThumbnail(projectId, {})).project;
}

/** Stop using the made thumbnail: the YouTube post goes back to the best video frame. */
export async function clearProjectYoutubeThumbnail(projectId) {
  await requireProject(projectId);
  const out = await withBackupAssetPublication(async () => {
    let previous = null;
    const result = await mutateProjectRecord(projectId, (current) => {
      previous = projectYoutubeThumbnail(current);
      const { youtubeThumbnail, ...kit } = projectPublishKit(current);
      // Painted images stay pickable; only the made thumbnail goes.
      const generated = Array.isArray(youtubeThumbnail?.generated) ? youtubeThumbnail.generated : [];
      return { project: { ...current, publishKit: generated.length ? { ...kit, youtubeThumbnail: { generated } } : kit } };
    });
    if (previous?.filename) {
      await releaseKitFiles([previous.filename, ...(previous.source?.kind === 'thumbnail' ? [previous.source.filename] : [])], [], projectId);
    }
    return result;
  });
  musicVideoEvents.emit('cover-art', { projectId, project: out.project });
  return { project: out.project };
}

const testsOf = (project) => {
  const list = projectPublishKit(project).youtubeThumbnailTests;
  return Array.isArray(list) ? list.filter((t) => t?.filename) : [];
};

/** Keep the made thumbnail, as it is now, as one of the Test & Compare variants. */
export async function addYoutubeThumbnailTest(projectId) {
  await requireProject(projectId);
  const out = await mutateProjectRecord(projectId, (current) => {
    const kit = projectPublishKit(current);
    const thumb = projectYoutubeThumbnail(current);
    if (!thumb.filename) throw thumbError(422, 'VALIDATION_ERROR', 'Make a thumbnail first');
    const tests = testsOf(current);
    if (tests.some((t) => t.filename === thumb.filename)) return { project: current };
    if (tests.length >= MAX_THUMBNAIL_TESTS) throw thumbError(422, 'VALIDATION_ERROR', `YouTube tests up to ${MAX_THUMBNAIL_TESTS} thumbnails. Remove one first`);
    return { project: { ...current, publishKit: { ...kit, youtubeThumbnailTests: [...tests, madeOf(thumb)] } } };
  });
  musicVideoEvents.emit('cover-art', { projectId, project: out.project });
  return { project: out.project };
}

/** Drop a variant from the test set (its file goes once nothing names it). */
export async function removeYoutubeThumbnailTest(projectId, filename) {
  await requireProject(projectId);
  const out = await withBackupAssetPublication(async () => {
    let held = null;
    const result = await mutateProjectRecord(projectId, (current) => {
      const kit = projectPublishKit(current);
      const tests = testsOf(current);
      held = tests.find((t) => t.filename === filename);
      return { project: { ...current, publishKit: { ...kit, youtubeThumbnailTests: tests.filter((t) => t.filename !== filename) } } };
    });
    // Only a file this set held: the name comes from the request, and the folder holds other renders' images too.
    if (held) await releaseKitFiles([filename, ...(held.source?.kind === 'thumbnail' ? [held.source.filename] : [])], [], projectId);
    return result;
  });
  musicVideoEvents.emit('cover-art', { projectId, project: out.project });
  return { project: out.project };
}

/**
 * What "Paint the title" sends the image model: PortOS's thumbnail brief (one
 * labeled addition), then the director's own words as written. The preview
 * and the queued job both come from here, so the chips match the send.
 */
export function buildThumbnailPaintPrompt({ title, notes = '' }) {
  const brief = [
    'Turn the attached frame into a YouTube thumbnail, 16:9.',
    'Keep its people, faces, wardrobe, set, light and film look exactly as they are.',
    `Paint the title "${trimTo(title, 60)}" into the picture as big, bold display lettering with real character (painted, chrome, neon or film-title type that belongs to this world), readable at a glance on a phone.`,
    'Spell it exactly. Put it on one side, never over a face, and keep the bottom-right corner clear.',
    'No other text, no logos.',
  ].join(' ');
  const direction = trimTo(String(notes || '').trim(), 1500);
  return {
    prompt: [brief, direction].filter(Boolean).join('\n\n'),
    promptAdditions: [promptAddition('youtube-thumbnail-brief', 'YouTube thumbnail brief', brief)],
  };
}

/**
 * Ask the install's image generator to paint `title` into `source` (a kit
 * frame or a gallery image). The completion hook makes the result the
 * thumbnail when it lands.
 */
export async function paintYoutubeThumbnail(projectId, { source, title, notes = '' } = {}) {
  const project = await requireProject(projectId);
  const previous = await imageRequest.checkPending(project);
  const name = String(title || '').trim();
  if (!name) throw thumbError(422, 'VALIDATION_ERROR', 'Give the thumbnail a title');
  const path = thumbnailSourcePath(project, source, projectYoutubeThumbnail(project));
  return imageRequest.request(project, previous, () => ({
    reservation: { title: name },
    common: {
      ...buildThumbnailPaintPrompt({ title: name, notes }),
      ...PAINT_SIZE,
      referenceImagePaths: [path],
      referenceImageStrengths: [1],
    },
  }));
}

/** Keep a painted image and, for the current request, make it the thumbnail. */
export async function onThumbnailImageSettled({ filename = null, ...settlement }) {
  return imageRequest.settle({ ...settlement, filename: filename ? basename(filename) : null });
}
