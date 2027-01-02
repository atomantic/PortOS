/**
 * Music Video festival variants: per-festival lines, the variant render and publishing a variant's render to a submission destination.
 *
 * Music Video festival variants: the per-festival lines on the project, the
 * variant render (renderMusicVideoVariant beside the master final), and
 * publishing a variant's render to a festival submission destination.
 *
 * Destinations are a registry (`PUBLISHERS`, ids from FESTIVAL_DESTINATIONS):
 * each takes the project, the variant and its resolved render file and
 * resolves `{ url, title }`. `youtube-unlisted` uploads through the PortOS
 * Browser's signed-in YouTube Studio and saves the video as Unlisted, so the
 * link works for a festival's form but the video is not listed or searchable.
 * A password-protected screener (Vimeo) or another host is a new entry here.
 * The rendered file itself is always downloadable from /data/videos.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/fileUtils.js';
import { safeUnder } from '../../lib/ffmpeg.js';
import { removeSharedCopyDir } from '../../lib/sharing/sharedCopies.js';
import {
  FESTIVAL_DESTINATIONS, FESTIVAL_DESTINATION_IDS, applyFestivalVariant, festivalVariantBlocker, festivalVariantFingerprint,
  festivalVariantLines, festivalVariantPublishState, festivalVariantRenderState, normalizeFestivalVariant, normalizeFestivalVariants,
} from '../../lib/musicVideo/musicVideoFestivalVariants.js';
import { mutateProjectRecord } from './projects/projects.js';
import { requireProject } from './requireProject.js';

const notFound = () => new ServerError('Festival variant not found', { status: 404, code: 'NOT_FOUND' });
const blocked = (message) => new ServerError(message, { status: 422, code: 'FESTIVAL_VARIANT_NOT_READY' });

const findVariant = (project, variantId) => normalizeFestivalVariants(project.festivalVariants).find((variant) => variant.id === variantId) || null;

/** One variant as the Publish page shows it: its lines with defaults, whether its render and each publication are current, and the file to download. */
function presentVariant(project, variant) {
  const renderState = festivalVariantRenderState(project, variant);
  return {
    ...variant,
    lines: festivalVariantLines(variant),
    renderState,
    download: variant.render ? `/data/videos/${encodeURIComponent(variant.render.filename)}` : null,
    publications: Object.fromEntries(FESTIVAL_DESTINATION_IDS.map((id) => [id, {
      state: festivalVariantPublishState(project, variant, id), ...(variant.published[id] || {}),
    }])),
  };
}

/** The project's festival variants, what blocks rendering them (null when nothing does) and the destinations a variant can be published to. */
function presentFestivalVariants(project) {
  return {
    variants: normalizeFestivalVariants(project.festivalVariants).map((variant) => presentVariant(project, variant)),
    blocker: festivalVariantBlocker(project),
    destinations: FESTIVAL_DESTINATION_IDS.map((id) => ({ id, label: FESTIVAL_DESTINATIONS[id].label })),
  };
}

export async function listFestivalVariants(projectId) {
  return presentFestivalVariants(await requireProject(projectId));
}

async function mutateVariants(projectId, change) {
  const { project } = await mutateProjectRecord(projectId, (current) => {
    const next = change(normalizeFestivalVariants(current.festivalVariants), current);
    return { project: { ...current, festivalVariants: next } };
  });
  return presentFestivalVariants(project);
}

/** Add a festival (validated by festivalVariantCreateSchema). */
export async function createFestivalVariant(projectId, input) {
  return mutateVariants(projectId, (variants) => {
    if (variants.some((variant) => variant.festival.toLowerCase() === input.festival.toLowerCase())) {
      throw new ServerError(`${input.festival} already has a variant`, { status: 409, code: 'FESTIVAL_VARIANT_EXISTS' });
    }
    const variant = normalizeFestivalVariant({ ...input, id: `fv-${randomUUID()}`, createdAt: new Date().toISOString() });
    return [...variants, variant];
  });
}

/** Edit a variant's festival or lines; a changed line makes its render (and so its publications) stale. */
export async function updateFestivalVariant(projectId, variantId, patch) {
  return mutateVariants(projectId, (variants) => {
    if (!variants.some((variant) => variant.id === variantId)) throw notFound();
    return variants.map((variant) => (variant.id === variantId ? normalizeFestivalVariant({ ...variant, ...patch }) : variant));
  });
}

/** Drop a variant. Its render is no longer referenced, so the render cleanup retires the file like any superseded final. */
export async function deleteFestivalVariant(projectId, variantId) {
  return mutateVariants(projectId, (variants) => {
    if (!variants.some((variant) => variant.id === variantId)) throw notFound();
    return variants.filter((variant) => variant.id !== variantId);
  });
}

/**
 * Render the variant from the approved edit with the festival's lines on the
 * title card and the credits. Resolves `{ jobId }`; progress streams on the
 * final render's SSE URL and the record lands on the variant when it settles.
 */
export async function renderFestivalVariant(projectId, variantId, options = {}, deps = {}) {
  const project = await requireProject(projectId);
  const variant = findVariant(project, variantId);
  if (!variant) throw notFound();
  const blocker = festivalVariantBlocker(project);
  if (blocker) throw blocked(blocker);
  const render = deps.renderMusicVideoVariant || (await import('./render/render.js')).renderMusicVideoVariant;
  // The lines the render draws, read from the row it starts from; a later edit leaves the render stale.
  let drawn = variant;
  return render(projectId, {
    label: 'festival variant',
    // Re-checked on the row the render starts from: the variant may have been edited or removed since.
    check: (current) => {
      if (!findVariant(current, variantId)) throw notFound();
      const reason = festivalVariantBlocker(current);
      if (reason) throw blocked(reason);
    },
    apply: (current) => {
      drawn = findVariant(current, variantId);
      return applyFestivalVariant(current, drawn);
    },
    historyFields: { prompt: `Music Video: ${project.name} (${variant.festival})`, festivalVariantId: variantId },
    // Applied on the freshest row: the master and the lines it was made from, or nothing when the variant is gone.
    record: (current, { jobId, filename, renderedAt }) => {
      const stored = normalizeFestivalVariants(current.festivalVariants);
      const started = stored.find((entry) => entry.id === variantId);
      if (!started) return {};
      return { festivalVariants: stored.map((entry) => (entry.id === variantId ? {
        ...entry,
        render: { historyId: jobId, filename, renderedAt, masterHistoryId: current.renderHistoryId ?? null, fingerprint: festivalVariantFingerprint(drawn) },
      } : entry)) };
    },
  }, options);
}

const truncate = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);

/** Upload through YouTube Studio in the PortOS Browser and save it Unlisted. */
async function publishYoutubeUnlisted({ project, variant, videoPath }, deps) {
  const disclosure = project.publishKit?.postOptions?.youtube?.youtubeAiDisclosure;
  if (disclosure !== 'yes' && disclosure !== 'no') {
    throw blocked('Choose the release’s truthful YouTube AI disclosure under Posting before automatic Unlisted publishing.');
  }
  const [{ buildPublishPayload }, { resolvePublishFiles, withoutFilmingLocations }, { youtubeAdapter }, browser] = await Promise.all([
    import('./publish/payloads.js'), import('./publish/files.js'), import('./publish/youtube.js'), import('./publish/browser.js'),
  ]);
  // The kit's copy, thumbnail and captions; the festival's own render as the video.
  const { video: _master, ...kit } = buildPublishPayload('youtube', project, {
    youtubeAiDisclosure: disclosure,
  });
  const { payload, mediaDir } = await withoutFilmingLocations({
    ...resolvePublishFiles(kit),
    video: { path: videoPath },
    title: truncate(`${kit.title} (${variant.festival})`, 100),
    visibility: 'unlisted',
  });
  const adapter = deps.youtubeAdapter || youtubeAdapter;
  let page = null;
  return (deps.serialize || browser.serializeBrowserOperation)(async () => {
    const { browser: session, context } = await (deps.connect || browser.connectPortosBrowser)();
    try {
      page = await context.newPage();
      await page.bringToFront();
      const summary = await adapter.prepare(page, payload);
      if (summary?.aiDisclosureNeedsReview) throw blocked('YouTube’s AI disclosure needs your review. Check the open Studio draft before publishing; do not start another upload.');
      if (summary?.visibility !== 'unlisted') throw new ServerError('YouTube did not confirm Unlisted visibility; nothing was saved', { status: 502, code: 'FESTIVAL_PUBLISH_FAILED' });
      const { url } = await adapter.submit(page, payload);
      const link = url || summary.link;
      if (!link) throw new ServerError('YouTube saved the video but showed no link: copy it from YouTube Studio', { status: 502, code: 'FESTIVAL_PUBLISH_FAILED' });
      return { url: link, title: payload.title };
    } finally {
      await session.close().catch(() => {}); // disconnects; the PortOS Browser and the tab keep running
    }
  }, { label: `YouTube Unlisted upload (${variant.festival})` }).catch(async (err) => {
    // The tab outlives this call and can still be reading the copy, which then waits for `sharedCopyGc.js`.
    if (!page) await removeSharedCopyDir(mediaDir);
    throw err;
  });
}

const PUBLISHERS = Object.freeze({ 'youtube-unlisted': publishYoutubeUnlisted });

/**
 * Publish the variant's current render to `destination` and record the link
 * on the variant. A destination already holding a current publication needs
 * `again: true`, so one stray click is not a duplicate upload.
 */
export async function publishFestivalVariant(projectId, variantId, destination, options = {}, deps = {}) {
  const publish = (deps.publishers || PUBLISHERS)[destination];
  if (!publish || !FESTIVAL_DESTINATIONS[destination]) throw new ServerError(`Unknown festival destination: ${destination}`, { status: 400, code: 'VALIDATION_ERROR' });
  const project = await requireProject(projectId);
  const variant = findVariant(project, variantId);
  if (!variant) throw notFound();
  if (festivalVariantRenderState(project, variant) !== 'current') throw blocked(`Render the ${variant.festival} variant first: it has no render of the current final and lines`);
  if (festivalVariantPublishState(project, variant, destination) === 'current' && options.again !== true) {
    throw new ServerError(`Already published for ${variant.festival}. Confirm "Publish again" to upload another copy`, {
      status: 409, code: 'FESTIVAL_ALREADY_PUBLISHED', context: { url: variant.published[destination].url },
    });
  }
  const videoPath = safeUnder(PATHS.videos, variant.render.filename);
  if (!videoPath || !existsSync(videoPath)) throw blocked(`The ${variant.festival} render is missing on disk: render the variant again`);
  const { url, title } = await publish({ project, variant, videoPath }, deps);
  const historyId = variant.render.historyId;
  console.log(`🎟️ ${FESTIVAL_DESTINATIONS[destination].label} published for music-video ${projectId.slice(0, 8)} festival variant ${variantId.slice(3, 11)}`);
  return mutateVariants(projectId, (variants) => variants.map((entry) => (entry.id === variantId ? {
    ...entry, published: { ...entry.published, [destination]: { url, title, uploadedAt: new Date().toISOString(), historyId } },
  } : entry)));
}
