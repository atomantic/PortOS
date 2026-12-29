/**
 * Creative Commission style source — the universe and/or mood board a
 * commission is configured with, resolved at fire time into the art-direction
 * BASE the Creative Director works from.
 *
 * The same pickers Card Decks and Code Animation offer: a universe contributes
 * its style guide (embrace/avoid tokens, curated style references, style
 * notes, style images) and, by default, its linked mood board; a mood board
 * contributes its through-line (captions, notes, visual analyses) and pinned
 * images. The rendered text is folded into both the directive goal (the
 * planner never sees the project styleSpec) and the project's styleSpec (what
 * the treatment and evaluation stages judge against). Reference images are
 * listed by their served `/data/...` path — the same convention the treatment
 * prompt uses for a starting image — never by an absolute machine path. They
 * are also returned as structured `images` (kind + filename) so the CD project
 * can hand the pixels to the stages that build their own model calls (scene
 * evaluation) and to local image renders (#8724).
 *
 * Board selection on the stored brief (`brief.constraints.moodBoardId`):
 * absent / null follows the universe's linked board, '' means no board, any
 * other string names a board explicitly — matching Code Animation's wire
 * contract, where an absent id follows the universe and '' means none.
 */

import { isNonBlankStr, trimTo, trimToClause } from '../../lib/textUtils.js';
import { moodBoardSection, universeStyleLines } from '../../lib/styleSourcePrompt.js';
import { resolveMoodBoardStyleSource, resolveUniverseStyleSource } from '../creativeStyleSources.js';
import { COMMISSION_STYLE_SPEC_MAX } from '../../lib/creative/creativeBriefLimits.js';
import { MAX_STYLE_SOURCE_LEN, clamp } from './directive.js';

export const COMMISSION_STYLE_REFERENCE_IMAGES_MAX = 4;
const IMAGE_LABEL_MAX = 60;
export const COMMISSION_STYLE_MOOD_MAX = 300;
const STYLE_SOURCE_HEADER = "Art direction base (from the commission's universe / mood board — ground every render in it):";

// A universe or board deleted after the commission was configured must not
// kill every future fire: skip it with a warning and render from what is left.
// Any other failure (a DB outage) propagates — it is not evidence of deletion.
async function orSkipMissing(label, promise, fallback) {
  return promise.catch((error) => {
    if (error?.code !== 'NOT_FOUND') throw error;
    console.warn(`⚠️ Creative commission style source ${label} not found — firing without it`);
    return fallback;
  });
}

/** What the run history says when the look of a commission was gone, or null. */
export const missingLookNote = (styleSource) => (styleSource?.missing.length
  ? `The ${styleSource.missing.join(' and ')} of this commission no longer exist${styleSource.missing.length > 1 ? '' : 's'}, so this run did not get that look. Choose another one in the configuration.`
  : null);

/**
 * Render resolved style inputs into the bounded art-direction base. Pure.
 * Returns '' when there is nothing to say.
 */
function renderCommissionStyleSource({ universe = null, board = null, images = [] }) {
  const imageLines = images.map((image, index) => {
    const origin = image.origin === 'mood-board' ? 'mood board' : 'universe';
    return `${index + 1}. ${trimTo(image.label, IMAGE_LABEL_MAX)} [${origin}] ${image.url}`;
  });
  const imageBlock = imageLines.length
    ? `Reference images (served by PortOS at these paths — study them for palette, composition, texture, and lighting):\n${imageLines.join('\n')}`
    : '';
  // The image list is short and bounded; the free text gives way first.
  const textBudget = Math.max(0, MAX_STYLE_SOURCE_LEN - STYLE_SOURCE_HEADER.length - 1 - (imageBlock ? imageBlock.length + 2 : 0));
  const sections = [];
  let remainingBudget = textBudget;
  if (universe) {
    const lines = [`The look comes from the universe "${universe.name}" — match its established style so this work sits beside its other artwork.`];
    lines.push(...universeStyleLines(universe));
    if (isNonBlankStr(universe.styleNotes)) lines.push(`Tone and staging notes: ${universe.styleNotes}`);
    const universeSection = lines.join('\n');
    const bounded = board ? clamp(universeSection, Math.floor(textBudget / 2)) : universeSection;
    sections.push(bounded);
    remainingBudget = Math.max(0, remainingBudget - bounded.length - 2);
  }
  const boardText = moodBoardSection(board, { maxChars: remainingBudget });
  if (boardText) sections.push(boardText);
  if (!sections.length && !imageBlock) return '';
  const text = clamp(sections.join('\n\n'), textBudget);
  return `${STYLE_SOURCE_HEADER}\n${[text, imageBlock].filter(Boolean).join('\n\n')}`;
}

/**
 * The look's own short words, for a writer that takes no art direction (a music
 * engine): the universe's style tags (else its notes) and the board's feel (else
 * its composed style or description). Each source gets an equal share of the
 * bound, so a long one cannot push out the other. '' when the look has no such text.
 */
function renderStyleMood({ universe, board }) {
  const parts = [
    universe && (universe.embrace?.join(', ') || universe.styleNotes),
    board && [board.taste?.feels, board.stylePrompt, board.description].find(isNonBlankStr),
  ].filter(isNonBlankStr);
  const share = Math.floor(COMMISSION_STYLE_MOOD_MAX / parts.length) - 2;
  return parts.map((part) => trimToClause(part.replace(/\s+/g, ' '), share).replace(/[.;,\s]+$/, '')).join('; ');
}

/**
 * Resolve a commission's configured universe / mood board. Returns null when
 * neither is configured, else
 * `{ universeId, universeName, moodBoardId, moodBoardName, universeMissing, missing, text, mood, images }`.
 * `images` is `[{ kind: 'image' | 'image-ref', filename, label, origin }]` —
 * filenames only, never absolute paths, since it is persisted on the project.
 * `universeMissing` is true when the configured universe no longer exists, so
 * the directive drops it from the planner's scope instead of pointing a series
 * at a deleted universe. `missing` names each source that no longer exists.
 *
 * `lookOnly` is for a writer that gets text alone and must find its own subjects: no
 * image list, and a board with a composed style sends that instead of its item notes,
 * which pull new ideas back to the pinned pictures.
 */
export async function resolveCommissionStyleSource(commission, { lookOnly = false } = {}) {
  const constraints = commission?.brief?.constraints || {};
  const universeId = isNonBlankStr(constraints.universeId) ? constraints.universeId : null;
  const slots = lookOnly ? 0 : COMMISSION_STYLE_REFERENCE_IMAGES_MAX;
  const narrative = commission?.brief?.production?.fileInUniverse;
  const universe = universeId
    ? await orSkipMissing(`universe ${universeId}`, resolveUniverseStyleSource(universeId, { imageSlots: slots, ...(narrative ? { narrative: true } : {}) }), null)
    : null;
  const boardChoice = constraints.moodBoardId;
  const explicitBoard = isNonBlankStr(boardChoice) ? boardChoice : null;
  const moodBoardId = boardChoice == null ? universe?.moodBoardId || null : explicitBoard;
  // A universe with many style studies must leave room for the chosen board.
  const universeImages = (universe?.images || []).slice(0, moodBoardId && slots ? slots - 1 : slots);
  const noBoard = { board: null, images: [] };
  const { board, images: boardImages } = moodBoardId
    ? await orSkipMissing(
      `mood board ${moodBoardId}`,
      resolveMoodBoardStyleSource(moodBoardId, { imageSlots: Math.max(0, slots - universeImages.length) }),
      noBoard,
    )
    : noBoard;
  const universeMissing = !!universeId && !universe;
  const missing = [...(universeMissing ? ['universe'] : []), ...(moodBoardId && !board ? ['mood board'] : [])];
  if (!universe && !board && !missing.length) return null;
  const images = [...(boardImages.length ? universeImages : universe?.images || []), ...boardImages];
  let canon;
  if (narrative && universe) {
    const { renderStoryCanonDigest } = await import('../../lib/universe/universePromptRenderers.js');
    canon = [universe.logline, universe.premise, renderStoryCanonDigest(universe)].filter(Boolean).join('\n');
  }
  const look = lookOnly && isNonBlankStr(board?.stylePrompt)
    ? { name: board.name, stylePrompt: board.stylePrompt, styleNegative: board.styleNegative } : board;
  const text = renderCommissionStyleSource({ universe, board: look, images });
  return {
    universeId: universe ? universeId : null,
    universeName: universe?.name || null,
    ...(canon ? { canon } : {}),
    moodBoardId: board ? moodBoardId : null,
    moodBoardName: board?.name || null,
    universeMissing,
    missing,
    text,
    mood: renderStyleMood({ universe, board }),
    images: images.map(({ kind, filename, label, origin }) => ({ kind, filename, label, origin })),
  };
}

/**
 * The CD project's styleSpec: the style-source base, then the commission's own
 * style notes as refinements on top. The user's words are never cut for the
 * base — the base shrinks to fit the project's styleSpec cap instead.
 */
export function composeCommissionStyleSpec(userStyleSpec, styleSource) {
  const own = typeof userStyleSpec === 'string' ? userStyleSpec.trim() : '';
  const base = styleSource?.text || '';
  if (!base) return clamp(own, COMMISSION_STYLE_SPEC_MAX);
  if (!own) return clamp(base, COMMISSION_STYLE_SPEC_MAX);
  const label = 'Refinements for this commission (apply on top of the base above):';
  const room = COMMISSION_STYLE_SPEC_MAX - own.length - label.length - 3;
  if (room <= 0) return clamp(own, COMMISSION_STYLE_SPEC_MAX);
  return `${clamp(base, room)}\n\n${label}\n${own}`;
}
