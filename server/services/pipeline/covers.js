/**
 * Pipeline — Comic + volume cover renders (#2531)
 *
 * Front/back covers for issues and volumes (seasons): prompt composers,
 * enqueue helpers, and the enqueue+persist entry points behind the route and
 * the CDO orchestrator. Extracted from the former monolithic `visualStages.js`;
 * shares style/prompt/enqueue plumbing via `./visualStageHelpers.js`.
 */

import { getSettings } from '../settings.js';
import { getSeries, updateSeasonOnSeries } from './series.js';
import { getUniverse } from '../universeBuilder.js';
import { ServerError } from '../../lib/errorHandler.js';
import { assertStageUnlocked, updateStageWithLatest } from './issues.js';
import { buildComicPagesOwner, buildSeasonCoverOwner, slotKeyForVariant } from './owners.js';
import { buildRenderSlot } from '../../lib/renderSlot.js';
import {
  stackStyle, buildMastheadClause, buildAuthorClause, applyWorldStyle,
  loadBibleContext, resolveMode, resolveVariant, resolveProofInitImage,
  PROOF_AS_BASE_DEFAULT_STRENGTH, enqueueImageJob,
  persistRenderOrCancel,
} from './visualStageHelpers.js';

// Scope descriptors capturing the wording differences between single-issue
// comic covers and collected-volume (season) trade-paperback covers. Both the
// front-cover and back-cover prompt composers read from these descriptors so
// typography, style stacking, and layout structure stay in one place.
const COVER_SCOPES = {
  comic: {
    formatNumberBlock: (n) =>
      `Include a clearly legible issue-number tag reading "#${n}" in the top-left corner — small but readable.`,
    titleLabel: 'issue title',
    frontFallbackWithTitle: (title) => `A single dramatic hero image evoking "${title}".`,
    frontFallbackGeneric: 'A single dramatic hero image of the protagonist mid-action.',
    frontOpening: 'A single full printable comic-book front cover for a serialized issue.',
    frontHeroClause: 'The rest of the cover is one bold hero image (no panel borders, no multi-panel layout — this is the cover, not an interior page).',
    frontConceptPrefix: 'Cover concept',
    backFallbackWithTitle: (title) => `A quiet companion image evoking "${title}" — atmospheric, single subject.`,
    backOpening: 'A single full printable comic-book BACK cover for a serialized issue.',
    backTagNoun: 'issue-number tag',
    backConceptPrefix: 'Back-cover concept',
  },
  volume: {
    formatNumberBlock: (n) =>
      `Include a clearly legible volume tag reading "VOL. ${n}" in the top-left corner — small but readable.`,
    titleLabel: 'volume title',
    frontFallbackWithTitle: (title) =>
      `A single dramatic hero image evoking the volume "${title}" — the collected arc, not any single issue.`,
    frontFallbackGeneric: 'A single dramatic hero image of the protagonist that embodies the collected arc.',
    frontOpening: 'A single full printable comic-book trade-paperback FRONT cover collecting an entire volume of issues.',
    frontHeroClause: 'The rest of the cover is one bold hero image — bigger and more iconic than any single-issue cover (no panel borders, no multi-panel layout — this is a collected-edition cover).',
    frontConceptPrefix: 'Volume cover concept',
    backFallbackWithTitle: (title) =>
      `A quiet companion image evoking the volume "${title}" — atmospheric, single subject.`,
    backOpening: 'A single full printable comic-book trade-paperback BACK cover.',
    backTagNoun: 'volume tag',
    backConceptPrefix: 'Volume back-cover concept',
  },
};

/**
 * Shared front-cover prompt composer parameterized by a scope descriptor
 * (`COVER_SCOPES.comic` or `COVER_SCOPES.volume`). Always renders the series
 * masthead and canonical number tag, plus the user's cover concept (falling
 * back to the issue/volume title when no cover concept is written yet).
 *
 * Returns the full prompt string (with world style baked in when present).
 */
function composeFrontCoverPrompt(scope, {
  series, world, entity, coverScript = '', extraStyle = '',
}) {
  const number = Number.isFinite(entity?.number) ? Math.max(1, Math.floor(entity.number)) : 1;
  const title = (entity?.title || '').trim();
  const concept = (coverScript || '').trim();

  const styleStack = stackStyle(series, extraStyle);
  const styleClause = styleStack ? ` Art style: ${styleStack}.` : '';

  // Title-block requirements get spelled out explicitly because cover-art
  // typography is the part image-gen models get most wrong on the first
  // pass — without a hard cue the model often emits panels instead of
  // a cover, or skips the issue/volume number tag.
  const titleBlock = buildMastheadClause(series);
  const numberBlock = scope.formatNumberBlock(number);
  const titleLine = title
    ? ` Include the ${scope.titleLabel} "${title}" as a secondary banner below the masthead.`
    : '';
  const authorLine = buildAuthorClause(series);

  // Fall back to the entity title so a one-click render against a fresh cover
  // still produces something thematically on-target instead of a blank canvas.
  const sceneDescription = concept
    || (title ? scope.frontFallbackWithTitle(title) : scope.frontFallbackGeneric);

  const layout = `${scope.frontOpening} ${titleBlock} ${numberBlock}${titleLine}${authorLine} ${scope.frontHeroClause}${styleClause}`;
  const body = `${scope.frontConceptPrefix}: ${sceneDescription}`;
  return applyWorldStyle(`${layout}\n\n${body}`, world, series);
}

/**
 * Shared back-cover prompt composer parameterized by a scope descriptor
 * (`COVER_SCOPES.comic` or `COVER_SCOPES.volume`). Distinguishing constraints
 * vs. front cover: no masthead, no number tag, no title banner — back covers
 * are pure illustration in this app. The negative clause forbids typography
 * explicitly because diffusion models default to "helpfully" re-adding
 * logos/UPC blocks/credits typography when the canvas reads as a back cover.
 *
 * Returns the full prompt string (with world style baked in when present).
 */
function composeBackCoverPrompt(scope, {
  series, world, entity, backCoverScript = '', extraStyle = '',
}) {
  const title = (entity?.title || '').trim();
  const concept = (backCoverScript || '').trim();

  const styleStack = stackStyle(series, extraStyle);
  const styleClause = styleStack ? ` Art style: ${styleStack}.` : '';

  // Fallback when the user hasn't written a back-cover script yet — keep
  // it thematically on-target so a one-click render still produces
  // something meaningful instead of a blank canvas.
  const sceneDescription = concept
    || (title ? scope.backFallbackWithTitle(title) : 'A quiet companion image — atmospheric, single subject.');

  const layout = `${scope.backOpening} NO text of any kind — no masthead, no logo, no title, no ${scope.backTagNoun}, no UPC, no credits, no typography, no captions, no panel borders, no multi-panel layout. The entire cover is one bold illustrated hero image, edge-to-edge.${styleClause}`;
  const body = `${scope.backConceptPrefix}: ${sceneDescription}`;
  return applyWorldStyle(`${layout}\n\n${body}`, world, series);
}

/**
 * Shared enqueue path for both comic-issue and volume (season) front/back
 * covers. Handles target validation, context loading, script resolution,
 * variant + proof-as-base init image handling, mode resolution, prompt
 * dispatch, and `enqueueImageJob`.
 *
 * Returns `{ jobId, mode, prompt, script, variant, fromProof }` — `script` is
 * the resolved text (option override or persisted); callers rename it to
 * `coverScript` / `backCoverScript` for public API symmetry.
 */
async function enqueueCoverLike({
  scope, target, options = {}, loadContext, getRecord, proofLabel, buildOwner, buildLogLine,
}) {
  if (target !== 'cover' && target !== 'backCover') {
    throw new Error(`enqueueCoverLike: unknown target "${target}"`);
  }
  const { series, world, entity, settings } = await loadContext();
  const record = getRecord(entity, target);
  const scriptOptionKey = target === 'cover' ? 'coverScript' : 'backCoverScript';
  const script = typeof options[scriptOptionKey] === 'string'
    ? options[scriptOptionKey]
    : (record?.script || '');
  const variant = resolveVariant(options.target);
  const fromProof = variant === 'final' && options.useProofAsBase === true;
  const initImagePath = fromProof
    ? resolveProofInitImage(record?.proofImage, proofLabel)
    : null;
  // Resolved AFTER the init image so a proof-as-base render skips edit-incapable
  // backends instead of failing asynchronously in the queue (#3243).
  const mode = resolveMode(options, settings, series, { needsInputImages: Boolean(initImagePath) });
  const initImageStrength = fromProof
    ? (Number.isFinite(options.initImageStrength) ? options.initImageStrength : PROOF_AS_BASE_DEFAULT_STRENGTH)
    : undefined;
  const extraStyle = options.extraStyle || '';
  const prompt = target === 'cover'
    ? composeFrontCoverPrompt(scope, { series, world, entity, coverScript: script, extraStyle })
    : composeBackCoverPrompt(scope, { series, world, entity, backCoverScript: script, extraStyle });
  const logTarget = target === 'cover' ? 'cover' : 'back cover';
  const jobId = await enqueueImageJob({
    prompt, world, settings, mode, series,
    options: { ...options, initImagePath, initImageStrength },
    owner: buildOwner(variant),
    logLine: buildLogLine({ entity, logTarget, variant, fromProof }),
  });
  return { jobId, mode, prompt, script, variant, fromProof };
}

/**
 * Shared enqueue + persist orchestrator for comic-issue and volume covers
 * (#2220). Enqueues the job, builds the in-flight render slot, applies the
 * script-gate (only overwrite `script` when the option is a string — absent
 * preserves, empty clears), and wraps persistence in `persistRenderOrCancel`
 * so a rejected write cancels the queued job instead of orphaning it (#3413).
 */
async function renderCoverLike({
  enqueueArgs, target, options = {}, persistSlot, persistLabel, shapeResult,
}) {
  const scriptField = target === 'cover' ? 'coverScript' : 'backCoverScript';
  const { script, ...rest } = await enqueueCoverLike({ ...enqueueArgs, target, options });
  const slotKey = slotKeyForVariant(rest.variant);
  const slotRecord = buildRenderSlot({
    slotKey, jobId: rest.jobId, prompt: rest.prompt,
    width: options.width, height: options.height, fromProof: rest.fromProof,
  });
  const applySlotPatch = (current) => {
    const currentSlot = current?.[target] || {};
    const nextSlot = { ...currentSlot, [slotKey]: slotRecord };
    if (typeof options[scriptField] === 'string') nextSlot.script = options[scriptField];
    return { [target]: nextSlot };
  };
  // The job is already queued; a rejected slot write would orphan it (#3413).
  const persisted = await persistRenderOrCancel(
    rest.jobId,
    () => persistSlot(applySlotPatch),
    persistLabel,
  );
  return { ...rest, [scriptField]: script, ...shapeResult(persisted) };
}

// ---- Comic issue covers --------------------------------------------------

const buildComicEnqueueArgs = (issueId, target) => ({
  scope: COVER_SCOPES.comic,
  loadContext: async () => {
    const { issue, settings, series, world } = await loadBibleContext(issueId);
    assertStageUnlocked(issue, 'comicPages');
    return { series, world, entity: issue, settings };
  },
  getRecord: (issue, coverTarget) => issue.stages?.comicPages?.[coverTarget] || null,
  proofLabel: target,
  buildOwner: (variant) => buildComicPagesOwner({ issueId, target, variant }),
  buildLogLine: ({ entity, logTarget, variant, fromProof }) =>
    `🎨 Pipeline comic ${logTarget} — issue=${issueId.slice(0, 8)} number=${entity.number || 1} variant=${variant}${fromProof ? ' (from proof)' : ''}`,
});

/**
 * Compose a comic-book front-cover prompt. The cover always renders the
 * series masthead (logo-style title) and the issue number tag in the
 * canonical top-of-cover position, plus the user's cover concept as the
 * scene content. Falls back to the issue title when the user has not
 * written a cover concept yet.
 *
 * Returns the full prompt string (with world style baked in when present).
 */
export function composeComicCoverPrompt({
  series, world, issue, coverScript = '', extraStyle = '',
}) {
  return composeFrontCoverPrompt(COVER_SCOPES.comic, {
    series, world, entity: issue, coverScript, extraStyle,
  });
}

/**
 * Enqueue a comic-issue front-cover image render. Builds a cover-art
 * prompt (series masthead + issue-number tag + user's cover concept) and
 * hands it to the image-gen queue. Caller records the returned jobId on
 * the appropriate variant slot (cover.proofImage / cover.finalImage)
 * based on `options.target` ('proof' | 'final', default 'proof').
 *
 * When `options.useProofAsBase` is set and target='final', resolves the
 * existing proof image to an absolute path under PATHS.images and passes
 * it through as `initImagePath` so the local i2i runner can preserve
 * the proof's composition while rendering at the larger size.
 *
 * Returns { jobId, mode, prompt, coverScript, variant, fromProof } so the
 * route can construct the slot record without re-reading the issue file.
 */
export async function enqueueComicCover(issueId, options = {}) {
  const { script, ...rest } = await enqueueCoverLike({
    ...buildComicEnqueueArgs(issueId, 'cover'),
    target: 'cover',
    options,
  });
  return { ...rest, coverScript: script };
}

/**
 * Enqueue a comic-issue back-cover image render. Same flow as
 * `enqueueComicCover` but with a back-cover-specific prompt (no
 * masthead / issue-number / title; explicit no-text negative) and the
 * job lands on `stages.comicPages.backCover.{proofImage|finalImage}`.
 *
 * Returns { jobId, mode, prompt, backCoverScript, variant, fromProof }.
 */
export async function enqueueComicBackCover(issueId, options = {}) {
  const { script, ...rest } = await enqueueCoverLike({
    ...buildComicEnqueueArgs(issueId, 'backCover'),
    target: 'backCover',
    options,
  });
  return { ...rest, backCoverScript: script };
}

const renderComicCoverTarget = (issueId, target, options = {}) => renderCoverLike({
  enqueueArgs: buildComicEnqueueArgs(issueId, target),
  target,
  options,
  persistSlot: (applySlotPatch) => updateStageWithLatest(issueId, 'comicPages', applySlotPatch),
  persistLabel: `comic ${target}`,
  shapeResult: ({ issue, stage }) => ({ issue, stage }),
});

/**
 * Enqueue + persist a comic-issue FRONT cover render. Wraps `enqueueComicCover`
 * plus the slot persist the filename hook depends on.
 */
export const renderComicCover = (issueId, options = {}) =>
  renderComicCoverTarget(issueId, 'cover', options);

/**
 * Enqueue + persist a comic-issue BACK cover render. Lands on
 * `stages.comicPages.backCover`.
 */
export const renderComicBackCover = (issueId, options = {}) =>
  renderComicCoverTarget(issueId, 'backCover', options);

// ---- Volume (season) covers ---------------------------------------------

const loadSeasonContext = async (seriesId, seasonId) => {
  const seriesChain = (async () => {
    const series = await getSeries(seriesId);
    const world = await getUniverse(series.universeId).catch(() => null);
    return { series, world };
  })();
  const [chain, settings] = await Promise.all([seriesChain, getSettings()]);
  const season = (chain.series.seasons || []).find((s) => s.id === seasonId);
  if (!season) {
    throw new ServerError(`Season not found: ${seasonId}`, {
      status: 404, code: 'PIPELINE_SEASON_NOT_FOUND',
    });
  }
  return { ...chain, season, settings };
};

const buildVolumeEnqueueArgs = (seriesId, seasonId, target) => ({
  scope: COVER_SCOPES.volume,
  loadContext: async () => {
    const { series, world, season, settings } = await loadSeasonContext(seriesId, seasonId);
    return { series, world, entity: season, settings };
  },
  getRecord: (season, coverTarget) => season[coverTarget] || null,
  proofLabel: `volume ${target}`,
  buildOwner: (variant) => buildSeasonCoverOwner({ seriesId, seasonId, target, variant }),
  buildLogLine: ({ entity, logTarget, variant, fromProof }) =>
    `🎨 Pipeline volume ${logTarget} — series=${seriesId.slice(0, 8)} season=${seasonId.slice(0, 8)} vol=${entity.number || 1} variant=${variant}${fromProof ? ' (from proof)' : ''}`,
});

export function composeVolumeCoverPrompt({
  series, world, season, coverScript = '', extraStyle = '',
}) {
  return composeFrontCoverPrompt(COVER_SCOPES.volume, {
    series, world, entity: season, coverScript, extraStyle,
  });
}

const renderVolumeCoverTarget = (seriesId, seasonId, target, options = {}) => renderCoverLike({
  enqueueArgs: buildVolumeEnqueueArgs(seriesId, seasonId, target),
  target,
  options,
  persistSlot: (applySlotPatch) => updateSeasonOnSeries(seriesId, seasonId, applySlotPatch),
  persistLabel: `volume ${target}`,
  shapeResult: (series) => ({
    season: (series.seasons || []).find((s) => s.id === seasonId),
    series,
  }),
});

/**
 * Enqueue + persist a volume (season) FRONT cover render.
 */
export const renderVolumeCover = (seriesId, seasonId, options = {}) =>
  renderVolumeCoverTarget(seriesId, seasonId, 'cover', options);

/**
 * Enqueue + persist a volume (season) BACK cover render.
 */
export const renderVolumeBackCover = (seriesId, seasonId, options = {}) =>
  renderVolumeCoverTarget(seriesId, seasonId, 'backCover', options);
