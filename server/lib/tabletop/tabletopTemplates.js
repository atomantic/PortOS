/**
 * Tabletop (board game) studio — the pure half: component kinds, physical trims, render canvas, prompt composition, completion.
 *
 * A tabletop game is a set of physical components (board, cards, pieces,
 * tokens, dice, box faces, other bits) plus rulebook sections. This leaf owns
 * the kind alphabet and each kind's default physical trim in millimetres, the
 * mm → render-canvas conversion (`tabletopRenderSize`), render prompt
 * composition (game art style → kind layout clause → component subject) and
 * the curation completion counts the index and the editor both show. It is
 * import-free so `client/src/lib/tabletop.js` re-exports it verbatim and the
 * client never carries a second copy of the sizes or the prompt rule.
 *
 * Zod schemas live in `tabletopValidation.js` (same directory); persistence lives in
 * `services/tabletop/`.
 */

export const TABLETOP_COMPONENT_KIND = Object.freeze({
  BOARD: 'board',
  CARD: 'card',
  PIECE: 'piece',
  TOKEN: 'token',
  DIE: 'die',
  BOX: 'box',
  OTHER: 'other',
});
export const TABLETOP_COMPONENT_KINDS = Object.freeze(Object.values(TABLETOP_COMPONENT_KIND));

export const TABLETOP_COMPONENT_KIND_LABELS = Object.freeze({
  [TABLETOP_COMPONENT_KIND.BOARD]: 'Board',
  [TABLETOP_COMPONENT_KIND.CARD]: 'Card',
  [TABLETOP_COMPONENT_KIND.PIECE]: 'Piece',
  [TABLETOP_COMPONENT_KIND.TOKEN]: 'Token',
  [TABLETOP_COMPONENT_KIND.DIE]: 'Die',
  [TABLETOP_COMPONENT_KIND.BOX]: 'Box',
  [TABLETOP_COMPONENT_KIND.OTHER]: 'Other',
});

const TABLETOP_COMPONENT_KIND_PLURAL_LABELS = Object.freeze({
  [TABLETOP_COMPONENT_KIND.BOARD]: 'Boards',
  [TABLETOP_COMPONENT_KIND.CARD]: 'Cards',
  [TABLETOP_COMPONENT_KIND.PIECE]: 'Pieces',
  [TABLETOP_COMPONENT_KIND.TOKEN]: 'Tokens',
  [TABLETOP_COMPONENT_KIND.DIE]: 'Dice',
  [TABLETOP_COMPONENT_KIND.BOX]: 'Boxes',
  [TABLETOP_COMPONENT_KIND.OTHER]: 'Other',
});

// A game's format. A card game has no board: its "board" component is the
// play mat or table layout, the cards are the game, and the writer is told so.
export const TABLETOP_FORMAT = Object.freeze({ BOARD: 'board', CARD: 'card' });
export const TABLETOP_FORMATS = Object.freeze(Object.values(TABLETOP_FORMAT));
export const TABLETOP_FORMAT_LABELS = Object.freeze({
  [TABLETOP_FORMAT.BOARD]: 'Board game',
  [TABLETOP_FORMAT.CARD]: 'Card game',
});

/** A component kind's label in a game of `format` (a card game's board is its play mat). */
export function tabletopKindLabel(kind, format) {
  if (kind === TABLETOP_COMPONENT_KIND.BOARD && format === TABLETOP_FORMAT.CARD) return 'Play mat';
  return TABLETOP_COMPONENT_KIND_LABELS[kind] || TABLETOP_COMPONENT_KIND_LABELS[TABLETOP_COMPONENT_KIND.OTHER];
}

/** `tabletopKindLabel` for a group of components. */
export function tabletopKindPluralLabel(kind, format) {
  if (kind === TABLETOP_COMPONENT_KIND.BOARD && format === TABLETOP_FORMAT.CARD) return 'Play mats';
  return TABLETOP_COMPONENT_KIND_PLURAL_LABELS[kind] || TABLETOP_COMPONENT_KIND_PLURAL_LABELS[TABLETOP_COMPONENT_KIND.OTHER];
}

/**
 * Card backs: a card component marked `cardBack` is the back of every card
 * in its group (or, with no group, of every card whose group has no back of
 * its own). Backs print on the duplex side of the card sheets and are never
 * dealt as cards.
 */
export const isTabletopCardBack = (component) => component?.kind === TABLETOP_COMPONENT_KIND.CARD && component.cardBack === true;

/** The back component for `card` among `components`, or null. */
export function tabletopCardBackFor(card, components) {
  const backs = (Array.isArray(components) ? components : []).filter(isTabletopCardBack);
  const deckId = card?.source?.deckId;
  const grouped = backs.filter((b) => b.group && b.group === card?.group);
  return grouped.find((b) => deckId && b.source?.deckId === deckId)
    || grouped.find((b) => !deckId || !b.source?.deckId)
    || backs.find((b) => !b.group)
    || null;
}

// Curation state: a component or rulebook section starts as a draft (AI- or
// hand-written) and is approved once the designer is happy with it. The print
// sheet can be limited to approved items.
export const TABLETOP_ITEM_STATUS = Object.freeze({ DRAFT: 'draft', APPROVED: 'approved' });
export const TABLETOP_ITEM_STATUSES = Object.freeze(Object.values(TABLETOP_ITEM_STATUS));

// Default physical trim per kind, in millimetres. Cards are poker size
// (63×88), the board a common square quad-fold, pieces and tokens one inch,
// dice standard 16mm, the box lid a square 300mm retail box top.
export const TABLETOP_DEFAULT_SIZE_MM = Object.freeze({
  [TABLETOP_COMPONENT_KIND.BOARD]: Object.freeze({ widthMm: 500, heightMm: 500 }),
  [TABLETOP_COMPONENT_KIND.CARD]: Object.freeze({ widthMm: 63, heightMm: 88 }),
  [TABLETOP_COMPONENT_KIND.PIECE]: Object.freeze({ widthMm: 25, heightMm: 25 }),
  [TABLETOP_COMPONENT_KIND.TOKEN]: Object.freeze({ widthMm: 25, heightMm: 25 }),
  [TABLETOP_COMPONENT_KIND.DIE]: Object.freeze({ widthMm: 16, heightMm: 16 }),
  [TABLETOP_COMPONENT_KIND.BOX]: Object.freeze({ widthMm: 300, heightMm: 300 }),
  [TABLETOP_COMPONENT_KIND.OTHER]: Object.freeze({ widthMm: 100, heightMm: 100 }),
});

export const TABLETOP_SIZE_MM_MIN = 5;
export const TABLETOP_SIZE_MM_MAX = 1200;

// Field limits shared by the zod schemas and the sanitizer.
export const TABLETOP_LIMITS = Object.freeze({
  NAME_MAX: 120,
  PITCH_MAX: 4000,
  STYLE_MAX: 2000,
  COMPONENT_NAME_MAX: 120,
  COMPONENT_GROUP_MAX: 80,
  COMPONENT_TEXT_MAX: 2000,
  COMPONENT_NOTES_MAX: 2000,
  COMPONENT_PROMPT_MAX: 2000,
  COMPONENT_QUANTITY_MAX: 500,
  COMPONENTS_MAX: 600,
  COMPONENTS_PER_REQUEST_MAX: 100,
  IMAGE_REFS_MAX: 12,
  SECTION_TITLE_MAX: 160,
  SECTION_BODY_MAX: 20000,
  SECTIONS_MAX: 80,
  WRITER_REQUEST_MAX: 4000,
  WRITER_HISTORY_MAX: 30,
  PLAYERS_MAX: 99,
  PLAY_TIME_MAX: 1440,
  AGE_MAX: 99,
});

// Render canvas: the trim's aspect ratio at a fixed long edge, rounded to a
// multiple of 16 (local diffusion backends need edges divisible by 8/16) and
// clamped to the per-edge bounds every queueable backend accepts.
export const TABLETOP_RENDER_LONG_EDGE = 1536;
const RENDER_EDGE_MIN = 256;
const RENDER_EDGE_MAX = 4096;
const roundTo16 = (n) => Math.max(RENDER_EDGE_MIN, Math.min(RENDER_EDGE_MAX, Math.round(n / 16) * 16));

const isPositive = (v) => Number.isFinite(v) && v > 0;
const trimmed = (v) => (typeof v === 'string' ? v.trim() : '');

/** The effective physical trim of a component: its own size, else its kind's default. */
export function tabletopComponentSizeMm(component) {
  const widthMm = Number(component?.size?.widthMm);
  const heightMm = Number(component?.size?.heightMm);
  if (isPositive(widthMm) && isPositive(heightMm)) return { widthMm, heightMm };
  return { ...(TABLETOP_DEFAULT_SIZE_MM[component?.kind] || TABLETOP_DEFAULT_SIZE_MM[TABLETOP_COMPONENT_KIND.OTHER]) };
}

/** The pixel canvas a component's art renders at (same aspect ratio as its trim). */
export function tabletopRenderSize(component) {
  const { widthMm, heightMm } = tabletopComponentSizeMm(component);
  const scale = TABLETOP_RENDER_LONG_EDGE / Math.max(widthMm, heightMm);
  return { width: roundTo16(widthMm * scale), height: roundTo16(heightMm * scale) };
}

/** Inline `style.aspectRatio` for a component thumbnail, derived from its trim. */
export function tabletopAspectStyle(component) {
  const { widthMm, heightMm } = tabletopComponentSizeMm(component);
  return { aspectRatio: `${widthMm} / ${heightMm}` };
}

// What each kind's art is, said to the image model. Kept short and literal:
// the component's own subject carries the creative content.
const KIND_LAYOUT_CLAUSES = Object.freeze({
  [TABLETOP_COMPONENT_KIND.BOARD]: 'Flat top-down board game board artwork filling the whole frame, printed game board surface with clear play areas',
  [TABLETOP_COMPONENT_KIND.CARD]: 'Single board game card face filling the whole frame, illustration area with a clean border, no hands or table visible',
  [TABLETOP_COMPONENT_KIND.PIECE]: 'Single board game playing piece, front view, centered on a plain background, product shot',
  [TABLETOP_COMPONENT_KIND.TOKEN]: 'Single round board game token face, top-down, centered, filling most of the frame',
  [TABLETOP_COMPONENT_KIND.DIE]: 'Single die face design, flat top-down, centered, filling most of the frame',
  [TABLETOP_COMPONENT_KIND.BOX]: 'Board game box face artwork filling the whole frame, flat front-on print layout, no 3D box perspective',
  [TABLETOP_COMPONENT_KIND.OTHER]: 'Board game component artwork, flat top-down print layout, centered',
});

// Rendered text from image models is unreliable, so the printed rules text
// is laid out by the print sheet, not baked into the art.
const BASE_NEGATIVE = 'blurry, photo of a table, hands, perspective distortion, watermark, garbled text';

/**
 * Compose the image prompt for one component. Returns the exact text sent
 * plus `promptAdditions` naming every clause PortOS added to the user's own
 * subject, so the UI can show them as labelled chips.
 *
 * @returns {{ prompt: string, negativePrompt: string, promptAdditions: Array<{ id: string, label: string, text: string }> }}
 */
export function composeTabletopRenderPrompt(game, component) {
  const subject = [trimmed(component?.name), trimmed(component?.prompt)].filter(Boolean).join(': ');
  const style = trimmed(game?.artStyle);
  const layout = KIND_LAYOUT_CLAUSES[component?.kind] || KIND_LAYOUT_CLAUSES[TABLETOP_COMPONENT_KIND.OTHER];
  const promptAdditions = [
    ['tabletop-style', 'Game art style', style],
    ['tabletop-layout', 'Component layout', layout],
    ['tabletop-negatives', 'Component negatives (negative prompt)', BASE_NEGATIVE],
  ].filter(([, , text]) => text).map(([id, label, text]) => ({ id, label, text }));
  return {
    prompt: [style, layout, subject].filter(Boolean).join('. '),
    negativePrompt: BASE_NEGATIVE,
    promptAdditions,
  };
}

/** A component's in-flight render job id, or null. */
export function tabletopComponentInFlightJobId(component) {
  const render = component?.render;
  return render?.jobId && (render.status === 'queued' || render.status === 'running') ? render.jobId : null;
}

/**
 * Curation counts across a game: components (approved / with art / total
 * physical pieces counting quantity) and rulebook sections (approved / total).
 */
export function tabletopCompletion(game) {
  const components = Array.isArray(game?.components) ? game.components : [];
  const sections = Array.isArray(game?.rulebook) ? game.rulebook : [];
  const byKind = {};
  for (const kind of TABLETOP_COMPONENT_KINDS) byKind[kind] = 0;
  let pieces = 0;
  for (const c of components) {
    if (byKind[c.kind] != null) byKind[c.kind] += 1;
    pieces += Number.isInteger(c.quantity) && c.quantity > 0 ? c.quantity : 1;
  }
  return {
    components: components.length,
    approved: components.filter((c) => c.status === TABLETOP_ITEM_STATUS.APPROVED).length,
    withArt: components.filter((c) => Array.isArray(c.imageRefs) && c.imageRefs.length > 0).length,
    pieces,
    byKind,
    sections: sections.length,
    sectionsApproved: sections.filter((s) => s.status === TABLETOP_ITEM_STATUS.APPROVED).length,
  };
}
