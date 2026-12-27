/**
 * Music Video — cover art for the song's release (Spotify via DistroKid, Suno).
 *
 * `project.publishKit.coverArt` holds one composed square cover: a source
 * image (a kit thumbnail or any gallery image, Cast & Sets renders included)
 * cropped square with the title and artist set over it by code, in the song's
 * own design (coverArtCompose.js). The design is drafted per song by one
 * provider call from the song and the director's direction, and redrafted
 * from their adjustments (coverArtDesign.js). The install's default image generator
 * makes the cover photo from the design's image prompt; that job is tagged
 * `musicVideo: { projectId, coverArt: { requestId } }` and
 * musicVideoCoverArtImageHook.js composes the cover from it when it lands.
 * Nothing here runs without a director action (AI Provider Usage Policy).
 *
 *   coverArt: { filename, source: { kind, filename }, title, tag, focusX,
 *               lettering (false = a finished cover, used bare),
 *               design, imagePrompt, rationale, direction, designedAt,
 *               composedAt, generated: [galleryFilename…],
 *               pending: { requestId, jobId, mode, requestedAt } | null,
 *               lastError: string | null }
 */
import { defaultArtworkTitle } from '../../lib/musicVideo/artworkTitle.js';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { safeUnder } from '../../lib/ffmpeg.js';
import { resolveGalleryImage } from '../../lib/pathSafety.js';
import { trimTo } from '../../lib/textUtils.js';
import { promptAddition } from '../../lib/modelInput.js';
import { composeCoverArt, normalizeCoverDesign } from './coverArtCompose.js';
import { listCoverFonts, registerCoverFonts } from './coverFonts.js';
import { buildCoverDesignPrompt, parseCoverDesign } from './coverArtDesign.js';
import { artworkImageDefaults, createArtworkImageRequest, publishArtwork as publish } from './artworkImageRequest.js';
import { requireProject } from '../mediaPublish/owners.js';
import { releaseKitFiles } from './publishKit.js';
import { artistStyleFor, coverError, defaultImageRoute, defaultTag, projectCoverArt, songCoverDesign, sourcePath, writeCoverArt, __setCoverArtSharedDepsForTests } from './coverArtShared.js';

export { defaultImageRoute, projectCoverArt, songCoverDesign, sourcePath };

// Cover photos render square at 1024; the compose scales them to the store size.
const SOURCE_PX = 1024;
const DESIGN_DIRECTION_MAX = 1500;

const defaults = {
  compose: composeCoverArt,
  ...artworkImageDefaults,
  defaultRoute: defaultImageRoute,
  withStyle: async (...args) => (await import('./styleReferences.js')).withMusicVideoStyle(...args),
  styleReferencePaths: async (project) => (await import('./styleReferences.js')).musicVideoStyleReferencePaths(project),
  runner: async () => import('../promptRunner.js'),
  fonts: listCoverFonts,
  registerFonts: registerCoverFonts,
};
let deps = { ...defaults };
export function __setCoverArtDepsForTests(overrides) {
  deps = { ...defaults, ...overrides };
  __setCoverArtSharedDepsForTests(overrides);
}

const imageRequest = createArtworkImageRequest({
  key: 'coverArt',
  owner: 'music-video-cover-art',
  getDeps: () => deps,
  compose: (projectId, filename) => composeProjectCoverArt(projectId, { source: { kind: 'image', filename }, lettering: true }),
  logName: 'cover art',
  action: 'source image',
  errors: {
    inProgress: 'A cover image is already being made',
    inProgressCode: 'COVER_ART_IN_PROGRESS',
    routeCode: 'COVER_ART_ROUTE_UNAVAILABLE',
    queue: 'The cover image could not be queued',
    render: 'The cover image render was',
    compose: 'The cover could not be composed',
  },
});

export const reconcileInterruptedCoverArt = imageRequest.reconcileInterrupted;

/**
 * Compose the cover from `source` with the title and tag, and make it the
 * release's cover. Unset fields keep the last cover's (title defaults to the
 * project name, tag to the DistroKid artist). `lettering: false` uses the
 * image as a finished cover: squared and sized, with nothing set on it.
 */
export async function composeProjectCoverArt(projectId, { source = null, title, tag, focusX, lettering } = {}) {
  const project = await requireProject(projectId);
  const art = projectCoverArt(project);
  const from = source || art.source;
  if (!from) throw coverError(422, 'VALIDATION_ERROR', 'Pick an image for the cover first');
  const path = sourcePath(project, from);
  const next = {
    source: { kind: from.kind, filename: basename(from.filename) },
    title: typeof title === 'string' ? title.trim() : defaultArtworkTitle(art.title || project.name || '').text,
    tag: typeof tag === 'string' ? tag.trim() : (art.tag ?? await defaultTag()),
    focusX: Number.isFinite(focusX) ? focusX : (Number.isFinite(art.focusX) ? art.focusX : 0.5),
    lettering: typeof lettering === 'boolean' ? lettering : art.lettering !== false,
  };
  if (next.lettering && !next.title) throw coverError(422, 'VALIDATION_ERROR', 'Give the cover a title');
  await ensureDir(PATHS.videoThumbnails);
  const fonts = await deps.fonts();
  await deps.registerFonts(fonts);
  const filename = `cover-${String(projectId).slice(3, 11)}-${randomUUID().slice(0, 8)}.jpg`;
  const design = next.lettering ? await songCoverDesign(projectId, art, { tag: next.tag }) : art.design || null;
  await deps.compose({ ...next, design, fonts, source: path, out: safeUnder(PATHS.videoThumbnails, filename) });
  // The JPEG is written in place; the row that first names it and any superseded-file GC commit under one backup lease (#9982).
  const out = await withBackupAssetPublication(async () => {
    let previous = art;
    const result = await writeCoverArt(projectId, (current) => {
      previous = current;
      return { ...next, filename, composedAt: new Date().toISOString(), lastError: null };
    });
    if (previous.filename && previous.filename !== filename) {
      await releaseKitFiles([previous.filename, ...(previous.source?.kind === 'thumbnail' ? [previous.source.filename] : [])], [filename], projectId);
    }
    return result;
  });
  console.log(`🖼️ Music Video cover art ${String(projectId).slice(3, 11)} ← ${next.source.filename}`);
  publish(projectId, out.project);
  return { project: out.project };
}

/** The one builder behind the cover design draft and its preview. An over-long direction is refused, never cut. */
async function composeCoverDesignRequest(project, art, direction) {
  if (direction.length > DESIGN_DIRECTION_MAX) throw coverError(422, 'VALIDATION_ERROR', `The direction is ${direction.length} characters; the limit is ${DESIGN_DIRECTION_MAX}.`);
  const previous = art.design ? { design: art.design, imagePrompt: art.imagePrompt || '' } : null;
  const fonts = await deps.fonts();
  // A fresh design starts from the artist's saved style, when they have one.
  const artistStyle = previous ? null : await artistStyleFor(art.tag ?? await defaultTag()).catch(() => null);
  const built = buildCoverDesignPrompt(project, { direction, previous, artistStyle: artistStyle?.design || null, fonts });
  return { ...built, previous, fonts };
}

/** What "Restyle the lettering" / the first design would send, read-only: the same builder, no provider call. */
export async function previewCoverDesignRequest(projectId, { direction = '' } = {}) {
  const project = await requireProject(projectId);
  const { prompt, promptAdditions } = await composeCoverDesignRequest(project, projectCoverArt(project), direction);
  return { prompt, promptAdditions };
}

/**
 * Draft this song's cover design (lettering and the photo to make) in one
 * provider call. With a design already in place, `direction` adjusts it. An
 * existing cover is recomposed in the new lettering at once; a new photo
 * waits for "Make a cover image". First-design callers use `onlyIfMissing`
 * so lettering set before or during their draft takes precedence.
 */
export async function designCoverArt(projectId, { direction = '', providerId = null, model = null, onlyIfMissing = false } = {}) {
  const project = await requireProject(projectId);
  const art = projectCoverArt(project);
  if (onlyIfMissing && art.design) return { project, skipped: true };
  const { resolveProviderAndModel, runPromptThroughProvider } = await deps.runner();
  const { provider, selectedModel } = await resolveProviderAndModel({ providerId, model });
  if (!provider) throw coverError(503, 'NO_PROVIDER', 'No AI provider is available to design the cover');
  const { prompt, previous, fonts } = await composeCoverDesignRequest(project, art, direction);
  const { text } = await runPromptThroughProvider({ provider, model: selectedModel, prompt, source: 'music-video-cover-design' });
  const drafted = parseCoverDesign(text, { fonts });
  if (!drafted) throw coverError(502, 'COVER_DESIGN_UNPARSEABLE', 'The cover design came back without a usable design. Try again or another model');
  const out = await writeCoverArt(projectId, (current) => {
    if (onlyIfMissing && current.design) return null;
    if (!isDeepStrictEqual(current.design, art.design)) {
      throw coverError(409, 'COVER_DESIGN_CHANGED', 'The cover lettering changed while the design was being drafted');
    }
    return {
      design: drafted.design,
      imagePrompt: drafted.imagePrompt || current.imagePrompt || '',
      rationale: drafted.rationale,
      direction,
      designedAt: new Date().toISOString(),
      lastError: null,
    };
  });
  if (!out.updated) return { project: out.project, skipped: true };
  console.log(`🖼️ Music Video cover art ${String(projectId).slice(3, 11)}: design ${previous ? 'adjusted' : 'drafted'} (${drafted.design.layout}, ${drafted.design.typeface})`);
  const refreshed = await refreshYoutubeThumbnail(projectId);
  // Restyling the lettering puts it back on a cover that was used bare.
  if (projectCoverArt(out.project).source) return composeProjectCoverArt(projectId, { lettering: true });
  const latest = refreshed || out.project;
  publish(projectId, latest);
  return { project: latest };
}

/**
 * Set the song's lettering from the Lettering controls (or an artist style):
 * `patch` is any subset of the design, merged over the current one, with no AI
 * call. A song with a cover is recomposed at once, so the saved JPEG matches
 * what the preview showed.
 */
export async function saveCoverDesign(projectId, patch = {}) {
  const fonts = await deps.fonts();
  const out = await writeCoverArt(projectId, (current) => ({
    design: normalizeCoverDesign({ ...normalizeCoverDesign(current.design, { fonts }), ...patch }, { fonts }),
    lastError: null,
  }));
  const { design, source } = projectCoverArt(out.project);
  console.log(`🖼️ Music Video cover art ${String(projectId).slice(3, 11)}: lettering set (${design.layout}, ${design.typeface}, ${design.titleStyle})`);
  const refreshed = await refreshYoutubeThumbnail(projectId);
  // Like a restyle, setting the lettering puts it back on a cover that was used bare.
  if (source) return composeProjectCoverArt(projectId, { lettering: true });
  const latest = refreshed || out.project;
  publish(projectId, latest);
  return { project: latest };
}

// The YouTube thumbnail is set in the same lettering, so a new design re-sets it too.
// A failure there leaves the old thumbnail and never fails the cover's change.
// Returns the updated project, or null when nothing changed.
async function refreshYoutubeThumbnail(projectId) {
  const { recomposeYoutubeThumbnail } = await import('./youtubeThumbnail.js');
  return recomposeYoutubeThumbnail(projectId).catch((err) => {
    console.warn(`⚠️ Music Video thumbnail ${String(projectId).slice(3, 11)}: not re-set in the new lettering (${err.message})`);
    return null;
  });
}

// Where the photo should stay calm, so the title reads over it.
const QUIET_AREA = {
  'bottom-left': 'the lower left', 'bottom-center': 'the bottom', 'top-left': 'the upper left',
  'top-center': 'the top', center: 'the middle', 'vertical-left': 'the left edge',
};

/**
 * The one builder behind both the cover-image request and its preview: the
 * exact prompt, the labeled blocks PortOS adds around the director's notes,
 * and the reference image that rides along. `notes` are the director's own
 * words and stay out of the additions.
 */
function composeCoverArtRequest(project, art, { notes = '', reference = null } = {}) {
  const direction = project?.castAndSets?.direction || {};
  const p = direction.protagonist || {};
  const subject = trimTo([p.face, p.hair, p.signature].filter(Boolean).join('; '), 600);
  const look = trimTo(direction.look || project?.concept?.style, 600);
  const layout = normalizeCoverDesign(art.design).layout;
  const brief = [
    `Square single cover photograph for the song "${trimTo(project?.name || 'Untitled', 120)}".`,
    art.imagePrompt || [`A close-up portrait of the lead singer${subject ? `: ${subject}` : ''}.`, look ? `Look: ${look}.` : ''].filter(Boolean).join(' '),
  ].filter(Boolean).join(' ');
  const framing = [
    `Keep ${QUIET_AREA[layout]} of the frame calm, since the title is set there later.`,
    'No text, letters, logos, or watermark anywhere in the image.',
  ].join(' ');
  const adjustment = String(notes || '').trim() ? `Adjustment from the artist: ${trimTo(notes, 1500)}` : '';
  const chosen = reference?.filename || null;
  const refName = chosen || project.castAndSets?.images?.character?.imageId || null;
  const referencePath = refName ? resolveGalleryImage(refName) : null;
  if (chosen && !referencePath) throw coverError(422, 'PUBLISH_ASSET_MISSING', `The reference image is missing (${basename(chosen)})`);
  return {
    prompt: [brief, adjustment, framing].filter(Boolean).join(' '),
    promptAdditions: [
      promptAddition('cover-art-brief', 'Cover photo brief', brief),
      promptAddition('cover-art-framing', 'Title framing', framing),
    ].filter(Boolean),
    referencePath,
    referenceImage: referencePath ? {
      filename: basename(refName),
      source: chosen ? 'chosen' : 'cast-and-sets',
      label: chosen ? 'The current cover image' : 'The Cast & Sets character sheet',
    } : null,
    needsInitialDesign: !art.design,
  };
}

/**
 * What "Make a new image" would send, read-only: the same builder and style
 * additions the request applies, on the default route. With no design yet the
 * request drafts one first and its photo prompt replaces the plain portrait
 * line, so the preview shows the plain look and flags `needsInitialDesign`.
 */
export async function previewCoverArtRequest(projectId, { notes = '', reference = null } = {}) {
  const project = await requireProject(projectId);
  const built = composeCoverArtRequest(project, projectCoverArt(project), { notes, reference });
  // Notes steer the design draft, not the photo prompt, while a design is still to be made.
  const sent = built.needsInitialDesign ? composeCoverArtRequest(project, projectCoverArt(project), { reference }) : built;
  let params = { prompt: sent.prompt, promptAdditions: sent.promptAdditions, ...(sent.referencePath ? { referenceImagePaths: [sent.referencePath] } : {}) };
  const settings = await deps.getSettings();
  const styleImages = deps.styleReferencePaths ? (await deps.styleReferencePaths(project)).length : 0;
  const route = await deps.defaultRoute(settings, { needsInputImages: Boolean(sent.referencePath) || styleImages > 0 }).catch(() => null);
  if (route && deps.withStyle) params = await deps.withStyle(project, params, route.mode, route.model, settings);
  return {
    prompt: params.prompt,
    promptAdditions: params.promptAdditions || [],
    referenceImage: sent.referenceImage,
    needsInitialDesign: built.needsInitialDesign,
  };
}

/**
 * Ask the install's default image generator for a new cover source. The
 * completion hook composes the cover from it with the current title and tag.
 * `reference` (a gallery image) keeps the singer's likeness, or is the image
 * `notes` adjusts; it defaults to the Cast & Sets character sheet. A song with
 * no design yet gets one first, steered by `notes`.
 */
export async function generateCoverArtSource(projectId, { notes = '', reference = null } = {}) {
  let project = await requireProject(projectId);
  const previous = await imageRequest.checkPending(project);
  if (!projectCoverArt(project).design) {
    const designed = await designCoverArt(projectId, { direction: notes, onlyIfMissing: true }).catch((err) => {
      console.warn(`⚠️ Music Video cover art ${String(projectId).slice(3, 11)}: no design drafted (${err.message}); using the plain look`);
      return false;
    });
    if (designed) {
      project = await requireProject(projectId);
      if (!designed.skipped) notes = '';
    }
  }
  return imageRequest.request(project, previous, () => {
    const { prompt, promptAdditions, referencePath } = composeCoverArtRequest(project, projectCoverArt(project), { notes, reference });
    return { common: {
      prompt,
      promptAdditions,
      width: SOURCE_PX,
      height: SOURCE_PX,
      ...(referencePath ? { referenceImagePaths: [referencePath], referenceImageStrengths: [1] } : {}),
    } };
  });
}

/** Keep a finished source image and compose it if its request is still current. */
export const onCoverArtImageSettled = imageRequest.settle;
