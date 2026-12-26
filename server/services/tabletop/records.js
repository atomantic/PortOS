/**
 * Tabletop game record lifecycle: sanitize, CRUD, component and rulebook-section curation, and render bookkeeping.
 *
 * Every mutation runs through `mutateTabletop`, which serializes writes per
 * record (`queueTabletopWrite`), re-reads the stored record, applies the
 * change and re-sanitizes before writing, so overlapping PATCHes and a render
 * completion landing mid-edit cannot lose each other's changes.
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { sanitizeLlmRoutePin } from '../../lib/llmRoutePin.js';
import { persistedRenderPinFields } from '../../lib/renderTargets.js';
import { emitToOperators } from '../socketIo.js';
import {
  TABLETOP_COMPONENT_KIND, TABLETOP_COMPONENT_KINDS, TABLETOP_FORMAT, TABLETOP_FORMATS, TABLETOP_ITEM_STATUS,
  TABLETOP_ITEM_STATUSES, TABLETOP_LIMITS as L, TABLETOP_SIZE_MM_MAX, TABLETOP_SIZE_MM_MIN, tabletopCompletion,
} from '../../lib/tabletop/tabletopTemplates.js';
import { tabletopRulesSchema } from '../../lib/tabletop/tabletopValidation.js';
import {
  deleteRaw, isValidTabletopId, listRaw, listSummaries, listSummaryPage, queueTabletopWrite, readRaw, writeRaw,
} from './store.js';
import { GALLERY_FILENAME } from './summary.js';

const SCHEMA_VERSION = 1;
const RENDER_STATUSES = new Set(['queued', 'running', 'completed', 'failed', 'canceled']);

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isoOr = (v, fallback) => (typeof v === 'string' && v ? v : fallback);
const objects = (v) => (Array.isArray(v) ? v.filter((e) => e && typeof e === 'object') : []);
const intOrNull = (v, max) => (Number.isInteger(v) && v >= 1 && v <= max ? v : null);
const status = (v) => (TABLETOP_ITEM_STATUSES.includes(v) ? v : TABLETOP_ITEM_STATUS.DRAFT);
const notFound = () => new ServerError('Tabletop game not found', { status: 404, code: 'NOT_FOUND' });

function sanitizeSize(raw) {
  const widthMm = Number(raw?.widthMm);
  const heightMm = Number(raw?.heightMm);
  const ok = (n) => Number.isFinite(n) && n >= TABLETOP_SIZE_MM_MIN && n <= TABLETOP_SIZE_MM_MAX;
  return ok(widthMm) && ok(heightMm) ? { widthMm, heightMm } : null;
}

function sanitizeRender(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.jobId !== 'string' || !RENDER_STATUSES.has(raw.status)) return null;
  return {
    jobId: raw.jobId,
    status: raw.status,
    mode: typeof raw.mode === 'string' ? raw.mode : null,
    model: typeof raw.model === 'string' ? raw.model : null,
    error: typeof raw.error === 'string' ? raw.error.slice(0, 500) : null,
    queuedAt: typeof raw.queuedAt === 'string' ? raw.queuedAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

// Where an imported component came from (a Decks card), so a re-import
// updates it in place instead of adding a duplicate.
const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;
function sanitizeSource(raw) {
  return raw && SOURCE_ID.test(raw.deckId) && SOURCE_ID.test(raw.cardKey) ? { deckId: raw.deckId, cardKey: raw.cardKey } : null;
}

function sanitizeComponent(raw) {
  if (typeof raw?.id !== 'string' || !TABLETOP_COMPONENT_KINDS.includes(raw.kind)) return null;
  const name = str(raw.name, L.COMPONENT_NAME_MAX);
  if (!name) return null;
  const imageRefs = (Array.isArray(raw.imageRefs) ? raw.imageRefs : [])
    .filter((f) => typeof f === 'string' && GALLERY_FILENAME.test(f))
    .slice(-L.IMAGE_REFS_MAX);
  return {
    id: raw.id,
    kind: raw.kind,
    name,
    group: str(raw.group, L.COMPONENT_GROUP_MAX),
    quantity: intOrNull(raw.quantity, L.COMPONENT_QUANTITY_MAX) ?? 1,
    text: str(raw.text, L.COMPONENT_TEXT_MAX),
    notes: str(raw.notes, L.COMPONENT_NOTES_MAX),
    prompt: str(raw.prompt, L.COMPONENT_PROMPT_MAX),
    size: sanitizeSize(raw.size),
    status: status(raw.status),
    imageRefs,
    primaryImageRef: imageRefs.includes(raw.primaryImageRef) ? raw.primaryImageRef : (imageRefs.at(-1) || null),
    render: sanitizeRender(raw.render),
    cardBack: raw.kind === TABLETOP_COMPONENT_KIND.CARD && raw.cardBack === true,
    source: sanitizeSource(raw.source),
  };
}

function sanitizeSection(raw) {
  if (typeof raw?.id !== 'string') return null;
  const title = str(raw.title, L.SECTION_TITLE_MAX);
  if (!title) return null;
  return { id: raw.id, title, body: str(raw.body, L.SECTION_BODY_MAX), status: status(raw.status) };
}

function sanitizeWriterEntry(raw) {
  if (typeof raw?.id !== 'string' || typeof raw.createdAt !== 'string') return null;
  return {
    id: raw.id,
    target: ['rulebook', 'rules'].includes(raw.target) ? raw.target : 'components',
    kind: TABLETOP_COMPONENT_KINDS.includes(raw.kind) ? raw.kind : null,
    request: str(raw.request, L.WRITER_REQUEST_MAX),
    sentPrompt: typeof raw.sentPrompt === 'string' ? raw.sentPrompt.slice(0, 200000) : '',
    providerId: typeof raw.providerId === 'string' ? raw.providerId : null,
    model: typeof raw.model === 'string' ? raw.model : null,
    proposed: Number.isInteger(raw.proposed) ? raw.proposed : 0,
    createdAt: raw.createdAt,
  };
}

// A stored spec that no longer parses (a hand-edited record) reads as "no
// rules" rather than handing the engine a malformed spec. Every write re-saves
// this sanitized copy, so a field the strict schema has since retired must be
// dropped here, or the first save after an upgrade erases the whole spec.
function sanitizeRules(raw) {
  if (raw == null) return null;
  const parsed = tabletopRulesSchema.safeParse(withoutRetiredRuleFields(raw));
  return parsed.success ? parsed.data : null;
}

// `end.triggers[].finishRound` shipped briefly (let the round play out before
// a trigger ends the game) and was retired; the engine never reads it now.
function withoutRetiredRuleFields(raw) {
  const triggers = raw?.end?.triggers;
  if (!Array.isArray(triggers) || !triggers.some((t) => t && typeof t === 'object' && 'finishRound' in t)) return raw;
  return {
    ...raw,
    end: { ...raw.end, triggers: triggers.map((t) => {
      if (!t || typeof t !== 'object') return t;
      const { finishRound: _retired, ...rest } = t;
      return rest;
    }) },
  };
}

export function sanitizeTabletopGame(raw) {
  if (!raw || typeof raw !== 'object' || !isValidTabletopId(raw.id)) return null;
  const name = str(raw.name, L.NAME_MAX);
  if (!name) return null;
  const now = new Date().toISOString();
  const minPlayers = intOrNull(raw.players?.min, L.PLAYERS_MAX);
  const maxPlayers = intOrNull(raw.players?.max, L.PLAYERS_MAX);
  return {
    id: raw.id,
    schemaVersion: SCHEMA_VERSION,
    name,
    format: TABLETOP_FORMATS.includes(raw.format) ? raw.format : TABLETOP_FORMAT.BOARD,
    pitch: str(raw.pitch, L.PITCH_MAX),
    theme: str(raw.theme, L.STYLE_MAX),
    artStyle: str(raw.artStyle, L.STYLE_MAX),
    players: {
      min: minPlayers,
      // An inverted pair (only reachable from a hand-edited record) keeps the minimum.
      max: maxPlayers != null && minPlayers != null && maxPlayers < minPlayers ? null : maxPlayers,
    },
    playTimeMinutes: intOrNull(raw.playTimeMinutes, L.PLAY_TIME_MAX),
    minAge: intOrNull(raw.minAge, L.AGE_MAX),
    ...persistedRenderPinFields(raw),
    writerLlm: sanitizeLlmRoutePin(raw.writerLlm),
    components: objects(raw.components).map(sanitizeComponent).filter(Boolean).slice(0, L.COMPONENTS_MAX),
    rulebook: objects(raw.rulebook).map(sanitizeSection).filter(Boolean).slice(0, L.SECTIONS_MAX),
    rules: sanitizeRules(raw.rules),
    writerHistory: objects(raw.writerHistory).map(sanitizeWriterEntry).filter(Boolean).slice(-L.WRITER_HISTORY_MAX),
    createdAt: isoOr(raw.createdAt, now),
    updatedAt: isoOr(raw.updatedAt, now),
  };
}

const newId = (prefix) => `${prefix}-${randomUUID()}`;

export function summarizeTabletopGame(game) {
  if (!game || typeof game !== 'object') return null;
  return {
    id: game.id,
    name: game.name,
    format: game.format,
    pitch: game.pitch,
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
    completion: tabletopCompletion(game),
  };
}

export async function listTabletopGames() {
  const records = (await listRaw()).map(sanitizeTabletopGame).filter(Boolean);
  return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name));
}

export async function listTabletopGameSummaries() {
  return listSummaries();
}

export async function listTabletopGameSummaryPage(page) {
  return listSummaryPage(page);
}

export async function getTabletopGame(id) {
  if (!isValidTabletopId(id)) return null;
  return sanitizeTabletopGame(await readRaw(id));
}

export async function requireTabletopGame(id) {
  const game = await getTabletopGame(id);
  if (!game) throw notFound();
  return game;
}

export async function createTabletopGame({ name, pitch = '', format = TABLETOP_FORMAT.BOARD }) {
  const now = new Date().toISOString();
  const game = sanitizeTabletopGame({
    id: newId('tabletop'), name, pitch, format, components: [], rulebook: [], writerHistory: [], createdAt: now, updatedAt: now,
  });
  await writeRaw(game.id, game);
  emitToOperators('tabletop:changed', { id: game.id });
  console.log(`🎲 tabletop ${game.format} game created "${game.name}" (${game.id})`);
  return game;
}

/**
 * Serialized read-modify-write. The mutator returns the next record, or a
 * falsy value for "no change" (nothing is written and the current record is
 * returned). `touch: false` keeps `updatedAt` for pure render bookkeeping.
 */
export function mutateTabletop(id, mutator, { touch = true } = {}) {
  if (!isValidTabletopId(id)) throw notFound();
  return queueTabletopWrite(id, async () => {
    const current = sanitizeTabletopGame(await readRaw(id));
    if (!current) throw notFound();
    const changed = await mutator(current);
    if (!changed) return current;
    const next = sanitizeTabletopGame({ ...changed, id, updatedAt: touch ? new Date().toISOString() : current.updatedAt });
    if (!next) throw new ServerError('Invalid tabletop game record', { status: 400, code: 'VALIDATION_ERROR' });
    await writeRaw(id, next);
    // Open editors refetch on this, so a change made elsewhere (another tab, an API client, a render) shows up live.
    emitToOperators('tabletop:changed', { id });
    return next;
  });
}

// PATCH semantics: a present field is applied (null clears nullable fields),
// an absent field keeps the stored value.
const GAME_FIELDS = ['name', 'format', 'pitch', 'theme', 'artStyle', 'players', 'playTimeMinutes', 'minAge', 'imageMode', 'imageModelId', 'writerLlm'];

export function updateTabletopGame(id, patch) {
  return mutateTabletop(id, (current) => {
    const next = { ...current };
    for (const field of GAME_FIELDS) {
      if (Object.hasOwn(patch, field)) next[field] = patch[field];
    }
    return next;
  });
}

export async function deleteTabletopGame(id) {
  if (!isValidTabletopId(id)) throw notFound();
  return queueTabletopWrite(id, async () => {
    if (!sanitizeTabletopGame(await readRaw(id))) throw notFound();
    await deleteRaw(id);
    emitToOperators('tabletop:changed', { id });
    console.log(`🎲 tabletop game deleted ${id}`);
    return { id };
  });
}

// ── Components ───────────────────────────────────────────────────────────────

export function addComponents(id, inputs) {
  return mutateTabletop(id, (current) => {
    if (current.components.length + inputs.length > L.COMPONENTS_MAX) {
      throw new ServerError(`A game holds at most ${L.COMPONENTS_MAX} components`, { status: 400, code: 'TABLETOP_COMPONENTS_FULL' });
    }
    const added = inputs.map((input) => ({ ...input, id: newId('cmp'), imageRefs: [], render: null }));
    return { ...current, components: [...current.components, ...added] };
  });
}

const COMPONENT_FIELDS = ['kind', 'name', 'group', 'quantity', 'text', 'notes', 'prompt', 'size', 'status', 'cardBack'];

function patchComponentIn(current, componentId, apply) {
  const index = current.components.findIndex((c) => c.id === componentId);
  if (index < 0) return null;
  const draft = { ...current.components[index] };
  if (apply(draft) === false) return null;
  const components = [...current.components];
  components[index] = draft;
  return { ...current, components };
}

export function updateComponent(id, componentId, patch) {
  return mutateTabletop(id, (current) => {
    const next = patchComponentIn(current, componentId, (draft) => {
      for (const field of COMPONENT_FIELDS) {
        if (Object.hasOwn(patch, field)) draft[field] = patch[field];
      }
    });
    if (!next) throw new ServerError('Component not found', { status: 404, code: 'NOT_FOUND' });
    return next;
  });
}

const sourceKey = (source) => (source?.deckId && source?.cardKey ? `${source.deckId}\u0000${source.cardKey}` : null);

// Keep the designer's text, notes and an approval of the same image. A new
// active image is a different review: the incoming status (approved only when
// that exact image was signed off) replaces the stale one. The active image
// is placed last so a capped history cannot drop it.
function refreshImported(existing, entry) {
  const incoming = Array.isArray(entry.imageRefs) ? entry.imageRefs.filter((ref) => typeof ref === 'string' && ref) : [];
  const primary = typeof entry.primaryImageRef === 'string' && entry.primaryImageRef ? entry.primaryImageRef : null;
  const nextPrimary = primary || existing.primaryImageRef || null;
  const imageRefs = [...new Set([...existing.imageRefs, ...incoming].filter((ref) => ref && ref !== nextPrimary))];
  if (nextPrimary) imageRefs.push(nextPrimary);
  const imageChanged = nextPrimary !== (existing.primaryImageRef || null);
  return {
    ...existing,
    name: entry.name || existing.name,
    group: existing.group, // The display label can also be a saved game rule reference.
    cardBack: entry.cardBack === undefined ? existing.cardBack : entry.cardBack === true,
    imageRefs,
    primaryImageRef: nextPrimary,
    status: imageChanged && entry.status ? entry.status : existing.status,
  };
}

/**
 * Add or refresh imported components. An entry whose `source` matches an
 * existing component refreshes that component in place (so a second import
 * does not duplicate it, even twice in one batch) and keeps the designer's
 * rules text and notes. Returns `{ components, added, updated }`.
 */
export function mergeImportedComponents(components, entries, makeId = () => newId('cmp')) {
  const next = components.map((component) => ({ ...component }));
  const bySource = new Map();
  next.forEach((component, index) => {
    const key = sourceKey(component.source);
    if (!key) return;
    const at = bySource.get(key);
    if (at) at.push(index);
    else bySource.set(key, [index]);
  });
  let added = 0;
  let updated = 0;
  for (const entry of entries) {
    const key = sourceKey(entry.source);
    const indexes = key ? bySource.get(key) : undefined;
    if (!indexes) {
      next.push({ status: TABLETOP_ITEM_STATUS.DRAFT, ...entry, id: makeId(), render: null });
      if (key) bySource.set(key, [next.length - 1]);
      added += 1;
      continue;
    }
    for (const at of indexes) next[at] = refreshImported(next[at], entry);
    updated += 1;
  }
  return { components: next, added, updated };
}

/**
 * Add or refresh imported components on a saved game. See `mergeImportedComponents`.
 * Returns `{ game, added, updated }`.
 */
export async function importComponents(id, entries) {
  let added = 0;
  let updated = 0;
  const game = await mutateTabletop(id, (current) => {
    const merged = mergeImportedComponents(current.components, entries);
    added = merged.added;
    updated = merged.updated;
    if (!added && !updated) return null;
    if (merged.components.length > L.COMPONENTS_MAX) {
      throw new ServerError(`A game holds at most ${L.COMPONENTS_MAX} components`, { status: 400, code: 'TABLETOP_COMPONENTS_FULL' });
    }
    return { ...current, components: merged.components };
  });
  return { game, added, updated };
}

export function deleteComponent(id, componentId) {
  return mutateTabletop(id, (current) => {
    if (!current.components.some((c) => c.id === componentId)) {
      throw new ServerError('Component not found', { status: 404, code: 'NOT_FOUND' });
    }
    return { ...current, components: current.components.filter((c) => c.id !== componentId) };
  });
}

/** Stamp queued render jobs onto their components (render bookkeeping; does not touch `updatedAt`). */
export function markComponentsRenderQueued(id, stamps) {
  const byId = new Map(stamps.map((s) => [s.componentId, s.render]));
  return mutateTabletop(id, (current) => ({
    ...current,
    components: current.components.map((c) => {
      const render = byId.get(c.id);
      // A completion the hook already filed for this job keeps its record.
      if (!render || (c.render?.jobId === render.jobId && c.render.status === 'completed')) return c;
      return { ...c, render };
    }),
  }), { touch: false });
}

/**
 * File a finished render onto its component: append, promote to primary, settle
 * the in-flight record. A different active image has not been reviewed, so it
 * returns the component to draft.
 */
export async function attachComponentRender({ gameId, componentId, filename, jobId }) {
  if (!GALLERY_FILENAME.test(String(filename))) return null;
  let attached = null;
  await mutateTabletop(gameId, (current) => {
    const next = patchComponentIn(current, componentId, (draft) => {
      draft.imageRefs = [...draft.imageRefs.filter((f) => f !== filename), filename].slice(-L.IMAGE_REFS_MAX);
      if (draft.primaryImageRef !== filename) draft.status = TABLETOP_ITEM_STATUS.DRAFT;
      draft.primaryImageRef = filename;
      draft.render = { ...(draft.render || {}), jobId, status: 'completed', error: null, updatedAt: new Date().toISOString() };
      attached = draft;
    });
    return next;
  }).catch((err) => {
    // The game was deleted while the render ran: nothing to file it onto.
    if (err?.status === 404) return null;
    throw err;
  });
  return attached;
}

/** Record a render that ended without a file so the slot can offer a retry after a reload. */
export async function markComponentRenderTerminal({ gameId, componentId, jobId }, renderStatus, error = null) {
  await mutateTabletop(gameId, (current) => patchComponentIn(current, componentId, (draft) => {
    if (draft.render?.jobId !== jobId) return false;
    draft.render = { ...draft.render, status: renderStatus, error: error || null, updatedAt: new Date().toISOString() };
    return true;
  }), { touch: false }).catch((err) => {
    if (err?.status === 404) return null;
    throw err;
  });
}

// ── Rulebook ─────────────────────────────────────────────────────────────────

export function addSections(id, inputs) {
  return mutateTabletop(id, (current) => {
    if (current.rulebook.length + inputs.length > L.SECTIONS_MAX) {
      throw new ServerError(`A rulebook holds at most ${L.SECTIONS_MAX} sections`, { status: 400, code: 'TABLETOP_SECTIONS_FULL' });
    }
    return { ...current, rulebook: [...current.rulebook, ...inputs.map((s) => ({ ...s, id: newId('sec') }))] };
  });
}

export function updateSection(id, sectionId, patch) {
  return mutateTabletop(id, (current) => {
    const index = current.rulebook.findIndex((s) => s.id === sectionId);
    if (index < 0) throw new ServerError('Rulebook section not found', { status: 404, code: 'NOT_FOUND' });
    const section = { ...current.rulebook[index] };
    for (const field of ['title', 'body', 'status']) {
      if (Object.hasOwn(patch, field)) section[field] = patch[field];
    }
    const rulebook = current.rulebook.filter((s) => s.id !== sectionId);
    const position = Object.hasOwn(patch, 'position') ? Math.min(patch.position, rulebook.length) : index;
    rulebook.splice(position, 0, section);
    return { ...current, rulebook };
  });
}

export function deleteSection(id, sectionId) {
  return mutateTabletop(id, (current) => {
    if (!current.rulebook.some((s) => s.id === sectionId)) {
      throw new ServerError('Rulebook section not found', { status: 404, code: 'NOT_FOUND' });
    }
    return { ...current, rulebook: current.rulebook.filter((s) => s.id !== sectionId) };
  });
}

// ── Rules spec ───────────────────────────────────────────────────────────────

/** Replace the game's machine-playable rules spec (`null` clears it). */
export function setTabletopRules(id, rules) {
  return mutateTabletop(id, (current) => ({ ...current, rules }));
}

export function appendWriterHistory(id, entry) {
  return mutateTabletop(id, (current) => ({
    ...current,
    writerHistory: [...current.writerHistory, entry].slice(-L.WRITER_HISTORY_MAX),
  }), { touch: false });
}
