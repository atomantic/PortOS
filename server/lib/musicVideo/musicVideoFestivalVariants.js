/**
 * Festival variants of a music video: per-festival title-card and credits lines, the project overlay a variant renders from, and whether its render and unlisted link are current.
 *
 * A festival variant is the project's own film with the festival named twice:
 * on the opening title card (its extra line, under artist and title) and as a
 * line on the credits ending. It renders from the same approved edit as the
 * master, into its own file that never replaces `project.renderHistoryId`, and
 * is published to a submission destination for the festival's form. Each
 * destination is pluggable (`FESTIVAL_DESTINATIONS`): an Unlisted (link-only)
 * YouTube upload first; a festival that wants a password-protected screener
 * (Vimeo) or a file adds a destination id and its publisher, without changing
 * the variant record. The rendered file is always downloadable as is.
 *
 * Stored on the project as `festivalVariants` (null/absent = none), each
 * `{ id, festival, titleCardLine, creditsRole, creditsLine, createdAt,
 * render: null | { historyId, filename, renderedAt, masterHistoryId, fingerprint },
 * published: { [destinationId]: { url, title, uploadedAt, historyId } },
 * pendingPublication?: { [destinationId]: { historyId, startedAt, attemptId } } }`.
 * A render is current while the master it was made beside is still the
 * project's final and its lines are unchanged; an upload is current while it
 * carried the variant's current render. Browser-safe.
 */

import { z } from '../schema/index.js';
import { normalizeTitleCard, titleCardVisible } from './musicVideoTitleCard.js';
import { CREDITS_OUTRO_LIMITS, creditsOutroSeconds, normalizeCreditsOutro } from './musicVideoCreditsOutro.js';

const FESTIVAL_VARIANT_LIMITS = Object.freeze({ max: 50, festivalMax: 80, titleCardLineMax: 120, creditsRoleMax: CREDITS_OUTRO_LIMITS.textMax, creditsLineMax: CREDITS_OUTRO_LIMITS.textMax });
const FESTIVAL_VARIANT_DEFAULT_ROLE = 'Official submission';
const ID_PATTERN = /^fv-[a-z0-9-]{6,64}$/;

const line = (max) => z.string().max(max * 4).transform((value) => value.replace(/\s+/g, ' ').trim().slice(0, max));

/** A new variant: the festival's name, and optionally the exact lines it shows (defaults to the name and the default role). */
export const festivalVariantCreateSchema = z.object({
  festival: line(FESTIVAL_VARIANT_LIMITS.festivalMax).refine((value) => value.length > 0, 'Name the festival'),
  titleCardLine: line(FESTIVAL_VARIANT_LIMITS.titleCardLineMax).optional(),
  creditsRole: line(FESTIVAL_VARIANT_LIMITS.creditsRoleMax).optional(),
  creditsLine: line(FESTIVAL_VARIANT_LIMITS.creditsLineMax).optional(),
}).strict();
export const festivalVariantUpdateSchema = festivalVariantCreateSchema.partial().strict();
/** Where a variant can be published for a festival's form; the publisher for each lives in services/musicVideo/festivalVariants.js. */
export const FESTIVAL_DESTINATIONS = Object.freeze({
  'youtube-unlisted': Object.freeze({ label: 'YouTube (Unlisted)', urlPattern: /^https:\/\/(youtu\.be|(www\.)?youtube\.com)\// }),
});
export const FESTIVAL_DESTINATION_IDS = Object.freeze(Object.keys(FESTIVAL_DESTINATIONS));
export const festivalVariantDestinationSchema = z.enum(FESTIVAL_DESTINATION_IDS);
export const festivalVariantPublishSchema = z.object({ again: z.boolean().optional(), uploadAgain: z.boolean().optional() }).strict();

const cleanText = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const cleanString = (value, max = 512) => (typeof value === 'string' && value.length <= max ? value : null);

/** A variant's lines with the defaults filled in: the title card and credits name the festival when left blank. */
export function festivalVariantLines(variant) {
  const festival = cleanText(variant?.festival, FESTIVAL_VARIANT_LIMITS.festivalMax);
  return {
    titleCardLine: cleanText(variant?.titleCardLine, FESTIVAL_VARIANT_LIMITS.titleCardLineMax) || festival,
    creditsRole: cleanText(variant?.creditsRole, FESTIVAL_VARIANT_LIMITS.creditsRoleMax) || FESTIVAL_VARIANT_DEFAULT_ROLE,
    creditsLine: cleanText(variant?.creditsLine, FESTIVAL_VARIANT_LIMITS.creditsLineMax) || festival,
  };
}

/** The identity of what a variant draws: a render or upload made from other lines is stale. */
export const festivalVariantFingerprint = (variant) => JSON.stringify(festivalVariantLines(variant));

function normalizeRender(input) {
  if (!input || typeof input !== 'object') return null;
  const historyId = cleanString(input.historyId, 128);
  const filename = cleanString(input.filename, 256);
  if (!historyId || !filename) return null;
  return { historyId, filename, renderedAt: cleanString(input.renderedAt, 64), masterHistoryId: cleanString(input.masterHistoryId, 128), fingerprint: cleanString(input.fingerprint, 2048) };
}
function normalizePublication(destination, input) {
  if (!input || typeof input !== 'object') return null;
  const url = cleanString(input.url, 512);
  if (!url || !FESTIVAL_DESTINATIONS[destination].urlPattern.test(url)) return null;
  return { url, title: cleanText(input.title, 200), uploadedAt: cleanString(input.uploadedAt, 64), historyId: cleanString(input.historyId, 128) };
}
// Unknown destinations (from a newer install) are dropped: their publisher is not here.
const normalizePublished = (input) => Object.fromEntries(FESTIVAL_DESTINATION_IDS
  .map((destination) => [destination, normalizePublication(destination, input?.[destination])]).filter(([, entry]) => entry));

// A local reservation remains until a confirmed publication, or a deliberate
// retry after the operator reviews the possibly uploaded draft.
function normalizePendingPublication(input) {
  return Object.fromEntries(FESTIVAL_DESTINATION_IDS.flatMap(destination => {
    const historyId = cleanString(input?.[destination]?.historyId, 128);
    const startedAt = cleanString(input?.[destination]?.startedAt, 64);
    const attemptId = cleanString(input?.[destination]?.attemptId, 128);
    return historyId && startedAt ? [[destination, { historyId, startedAt, ...(attemptId && { attemptId }) }]] : [];
  }));
}

/** One stored variant from any input (null when it has no id or festival). */
export function normalizeFestivalVariant(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const festival = cleanText(input.festival, FESTIVAL_VARIANT_LIMITS.festivalMax);
  if (typeof input.id !== 'string' || !ID_PATTERN.test(input.id) || !festival) return null;
  const pendingPublication = normalizePendingPublication(input.pendingPublication);
  return {
    id: input.id,
    festival,
    titleCardLine: cleanText(input.titleCardLine, FESTIVAL_VARIANT_LIMITS.titleCardLineMax),
    creditsRole: cleanText(input.creditsRole, FESTIVAL_VARIANT_LIMITS.creditsRoleMax),
    creditsLine: cleanText(input.creditsLine, FESTIVAL_VARIANT_LIMITS.creditsLineMax),
    createdAt: cleanString(input.createdAt, 64),
    render: normalizeRender(input.render),
    published: normalizePublished(input.published),
    ...(Object.keys(pendingPublication).length ? { pendingPublication } : {}),
  };
}

/** The stored list from any input, deduplicated by id and capped. */
export function normalizeFestivalVariants(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  return input.map(normalizeFestivalVariant).filter((variant) => {
    if (!variant || seen.has(variant.id)) return false;
    seen.add(variant.id);
    return true;
  }).slice(0, FESTIVAL_VARIANT_LIMITS.max);
}

/**
 * What stops `project` rendering festival variants, in the words the UI shows,
 * or null when it can: a final render to stand beside, a visible title card
 * and a credits ending to carry the festival's name.
 */
export function festivalVariantBlocker(project) {
  if (!project?.renderHistoryId) return 'Render the final video first: festival variants are made from the approved edit';
  if (!titleCardVisible(normalizeTitleCard(project.titleCard))) return 'Turn on the opening title card: the festival name goes on its extra line';
  if (!creditsOutroSeconds(project.creditsOutro)) return 'Turn on the credits ending: the festival name is added as a credits line';
  return null;
}

/**
 * The project a variant renders from: the same film with the title card's
 * extra line replaced by the festival line and one credits line added (the
 * last line is replaced when the credits are already full). Pure.
 */
export function applyFestivalVariant(project, variant) {
  const { titleCardLine, creditsRole, creditsLine } = festivalVariantLines(variant);
  const card = normalizeTitleCard(project.titleCard);
  const credits = normalizeCreditsOutro(project.creditsOutro);
  const lines = [...(credits?.lines || [])].slice(0, CREDITS_OUTRO_LIMITS.linesMax - 1);
  return {
    ...project,
    titleCard: card ? { ...card, extra: titleCardLine } : project.titleCard,
    creditsOutro: credits ? { ...credits, lines: [...lines, { role: creditsRole, name: creditsLine }] } : project.creditsOutro,
  };
}

/** `current` | `stale` | `none`: whether the variant's render matches the project's final and the variant's lines. */
export function festivalVariantRenderState(project, variant) {
  if (!variant?.render) return 'none';
  return variant.render.masterHistoryId === (project?.renderHistoryId ?? null) && variant.render.fingerprint === festivalVariantFingerprint(variant)
    ? 'current' : 'stale';
}

/** `current` | `stale` | `none`: whether the variant's publication at `destination` carried its current render. */
export function festivalVariantPublishState(project, variant, destination) {
  const entry = variant?.published?.[destination];
  if (!entry) return 'none';
  return festivalVariantRenderState(project, variant) === 'current' && entry.historyId === variant.render.historyId ? 'current' : 'stale';
}
