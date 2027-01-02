/**
 * Writers Room — the one cast a Film work composes prompts from.
 *
 * A work's cast lives in two stores: the per-work Writers Room bible (characters.json / places.json)
 * and the Catalog ingredients linked in the Film Cast tab (`catalog_ingredient_refs`, refKind 'work').
 * Takes & Prompt, the Stills batch and the Clips batch all read it here, so the three compose the
 * same prompt and attach the same reference sheets.
 */

import { rejectedReferenceKeys } from '../../lib/catalog/catalogMediaLibrary.js';
import { ServerError } from '../../lib/errorHandler.js';
import { explicitSheetFile } from '../../lib/film/filmShotPrompt.js';
import { FILM_PICTURE_FILE } from '../../lib/film/shotFrames.js';
import { musicVideoLinkedCastReferences } from '../../lib/musicVideo/musicVideoConditioning.js';
import { isEmptyScalar, isPlainObject } from '../../lib/objects.js';
import { resolveGalleryImage, resolveImageInputPath } from '../../lib/pathSafety.js';
import { listSheetPointers, PHOTOGRAPHIC_SHEET_VARIANT_LABELS } from '../../lib/sheetPointers.js';
import { normalizeBibleName } from '../../lib/story/storyBible.js';
import { normalizeSlugline } from '../../lib/scenePrompt.js';
import * as catalogDB from '../catalog/catalogDB.js';
import { listCharacters } from './characters.js';
import { listObjects } from './objects.js';
import { listPlaces } from './places.js';

const isEmpty = (value) => isEmptyScalar(value) || (isPlainObject(value) && Object.keys(value).length === 0);

const characterKey = (entry) => normalizeBibleName(entry?.name);
const placeKey = (entry) => normalizeSlugline(entry?.slugline || entry?.name);

/** A linked Catalog record as the flat bible-shaped entry the prompt composer reads. */
const flatten = (ingredient) => ({ ...ingredient.payload, id: ingredient.id, name: ingredient.name, type: ingredient.type });

/** The bible entry, with the Catalog record filling every field the bible leaves empty. */
const fill = (entry, linked) => {
  const merged = { ...entry };
  for (const [field, value] of Object.entries(linked)) {
    if (field === 'id' || field === 'type') continue;
    if (isEmpty(merged[field]) && !isEmpty(value)) merged[field] = value;
  }
  return merged;
};

/** Bible entries first (they win), then each Catalog record the bible does not already name. */
function mergeKind(bible, linked, keyOf) {
  const out = bible.map((entry) => ({ ...entry }));
  const indexByKey = new Map();
  out.forEach((entry, index) => { const key = keyOf(entry); if (key && !indexByKey.has(key)) indexByKey.set(key, index); });
  for (const item of linked) {
    const key = keyOf(item);
    const index = key ? indexByKey.get(key) : undefined;
    if (index === undefined) {
      if (key) indexByKey.set(key, out.length);
      out.push(item);
    } else out[index] = fill(out[index], item);
  }
  return out;
}

/** Pure merge of the bible and the work's linked Catalog rows (`[{ ingredient }]`) into `{ characters, places }`. */
export function mergeWorkCast({ characters = [], places = [], linked = [] }) {
  const ingredients = linked.map((row) => row?.ingredient).filter(Boolean);
  return {
    characters: mergeKind(characters, ingredients.filter((item) => item.type === 'character').map(flatten), characterKey),
    places: mergeKind(places, ingredients.filter((item) => item.type === 'place').map(flatten), placeKey),
  };
}

// A sheet of the canonical form only: `sheet:<variant>@<formId>` shows another age or look.
const guideSheetVariant = (row) => {
  const variant = /^sheet:([^@]+)$/.exec(row.role || '')?.[1];
  return variant && Object.hasOwn(PHOTOGRAPHIC_SHEET_VARIANT_LABELS, variant) ? variant : null;
};

/** The photographic sheets a record currently marks as render guides, as choices to send. */
function guideSheetsOf(ingredientId, media) {
  const rejected = rejectedReferenceKeys(media);
  return media.flatMap((row) => {
    const variant = guideSheetVariant(row);
    const eligible = variant && ['portrait', 'reference'].includes(row.kind) && row.library?.guide === true
      && !row.library.variant?.formId && !rejected.has(row.mediaKey);
    return eligible ? [{ ingredientId, filename: row.mediaKey, variant, label: PHOTOGRAPHIC_SHEET_VARIANT_LABELS[variant] }] : [];
  });
}

const fileExists = ({ filename }) => Boolean(resolveGalleryImage(filename) || resolveImageInputPath(filename));

/**
 * Give each character without an explicit sheet its `guideSheets` from the linked Catalog records of the same
 * name. Files gone from this machine are offered only when none is left, so the render reports them as missing.
 */
async function withGuideSheets(characters, ingredients) {
  const linked = ingredients.filter((item) => item.type === 'character');
  const idsFor = (character) => (explicitSheetFile(character) ? []
    : [...new Set(linked.filter((item) => item.id === character.id || (characterKey(character) && characterKey(item) === characterKey(character))).map((item) => item.id))]);
  const wanted = characters.map(idsFor);
  const ids = [...new Set(wanted.flat())];
  const media = ids.length ? await catalogDB.listMediaForIngredients(ids) : new Map();
  return characters.map(({ guideSheets: _stored, ...character }, index) => {
    const found = wanted[index].flatMap((id) => guideSheetsOf(id, media.get(id) ?? []));
    const unique = found.filter((sheet, at) => found.findIndex((other) => other.filename === sheet.filename) === at);
    const present = unique.filter(fileExists);
    const guideSheets = present.length ? present : unique;
    return guideSheets.length ? { ...character, guideSheets } : character;
  });
}

/**
 * Give each character their approved Voice Studio voice (`studioVoice`), found through the universe character their
 * linked Catalog record is filed as. `studioVoiceWarning` says when that voice cannot speak and the catalog one will.
 */
async function withStudioVoices(characters, ingredients) {
  const linked = ingredients.filter((item) => item.type === 'character');
  if (!linked.length) return characters;
  const [{ getUniverse }, { resolveCharacterVoice }] = await Promise.all([
    import('../universeBuilder/crud.js'), import('../voice/profiles.js'),
  ]);
  const studioVoiceOf = async (character) => {
    const ids = linked.filter((item) => item.id === character.id || (characterKey(character) && characterKey(item) === characterKey(character))).map((item) => item.id);
    let warning = null;
    for (const ingredientId of new Set(ids)) {
      for (const ref of await catalogDB.listRefsForIngredient(ingredientId)) {
        if (ref.refKind !== 'universe') continue;
        // A link can outlive its universe; that character has no Studio voice there.
        const universe = await getUniverse(ref.refId).catch((err) => { if (err.code === 'NOT_FOUND') return null; throw err; });
        const entry = universe?.characters?.find((item) => item.ingredientId === ingredientId);
        if (!entry) continue;
        const voice = await resolveCharacterVoice({ universeId: ref.refId, characterId: entry.id, characterVoiceId: character.voiceId });
        if (voice.source === 'profile') return { studioVoice: { profileId: voice.profileId, profileRevision: voice.profileRevision, voiceId: voice.voiceId } };
        if (voice.source === 'character-preset' && voice.degraded) warning = voice.warning;
      }
    }
    return warning ? { studioVoiceWarning: warning } : {};
  };
  return Promise.all(characters.map(async ({ studioVoice: _stored, studioVoiceWarning: _warning, ...character }) => ({ ...character, ...await studioVoiceOf(character) })));
}

/**
 * `{ characters, places }` for a work: its Writers Room bible plus the Catalog cast linked to it. Reads only.
 * `studioVoices` adds each character's approved Voice Studio voice, for the callers that speak.
 */
export async function loadWorkCast(workId, { studioVoices = false } = {}) {
  const [characters, places, linked] = await Promise.all([
    listCharacters(workId), listPlaces(workId), catalogDB.listIngredientsForRef('work', workId),
  ]);
  const cast = mergeWorkCast({ characters, places, linked });
  const ingredients = linked.map((row) => row?.ingredient).filter(Boolean);
  const guided = await withGuideSheets(cast.characters, ingredients);
  return { ...cast, characters: studioVoices ? await withStudioVoices(guided, ingredients) : guided };
}

/** Every picture a cast, place or object record names itself: its sheets, then its guides, main image and other images. */
export const recordPictures = (entry) => [...new Set([
  ...listSheetPointers(entry).map((sheet) => sheet.filename), ...(entry.guideSheets ?? []).map((sheet) => sheet.filename), entry.primaryImageRef, ...(entry.imageRefs ?? []),
].filter(Boolean))];

/**
 * The reference pictures a shot can pick from: `[{ filename, name, role }]`, cast then places then objects. The linked
 * Catalog records offer the same approved pictures as a Music Video shot's picker; the bible's own come after.
 * Files gone from this machine are left out.
 */
function offeredReferences({ characters, places, objects, linked, media }) {
  const kinds = [['character', 'character', characters], ['place', 'set', places], ['object', 'prop', objects]];
  const subjects = linked.filter((item) => kinds.some(([kind]) => kind === item.type))
    .map((item) => ({ id: item.id, ingredientId: item.id, kind: item.type, name: item.name }));
  const catalog = musicVideoLinkedCastReferences({ concept: { subjects } }, Object.fromEntries(media))
    .map((reference) => ({ filename: reference.imageId, name: reference.label, role: reference.role }));
  const bible = kinds.flatMap(([, role, entries]) => entries.flatMap((entry) => recordPictures(entry)
    .map((filename) => ({ filename, name: entry.name || entry.slugline || filename, role }))));
  const offers = new Map();
  for (const role of ['character', 'set', 'prop']) {
    for (const offer of [...catalog, ...bible]) {
      if (offer.role === role && !offers.has(offer.filename) && FILM_PICTURE_FILE.test(offer.filename) && fileExists(offer)) offers.set(offer.filename, offer);
    }
  }
  return [...offers.values()];
}

/** `loadWorkCast` plus `references`, what the shot editor offers to send with a frame or clip. */
export async function loadWorkCastReferences(workId) {
  const [cast, objects, rows] = await Promise.all([loadWorkCast(workId, { studioVoices: true }), listObjects(workId), catalogDB.listIngredientsForRef('work', workId)]);
  const linked = [...new Map(rows.map((row) => row?.ingredient).filter(Boolean).map((item) => [item.id, item])).values()];
  const media = linked.length ? await catalogDB.listMediaForIngredients(linked.map((item) => item.id)) : new Map();
  return { ...cast, references: offeredReferences({ ...cast, objects, linked, media }) };
}

/**
 * Save the director's pick among a character's guide sheets as that Catalog record's explicit sheet pointer
 * (removable in Casting's Sheets panel), and answer the fresh cast.
 */
export async function chooseWorkCastGuideSheet(workId, { ingredientId, filename }) {
  const { characters } = await loadWorkCast(workId);
  const option = characters.flatMap((character) => character.guideSheets ?? [])
    .find((sheet) => sheet.ingredientId === ingredientId && sheet.filename === filename);
  if (!option) throw new ServerError('That guide sheet is no longer a choice for this character. Reload the film.', { status: 409, code: 'CAST_GUIDE_CHANGED' });
  const result = await catalogDB.updateIngredientPayloadKeys(ingredientId, (payload) => ({
    referenceSheets: { ...(isPlainObject(payload.referenceSheets) ? payload.referenceSheets : {}), [option.variant]: filename },
  }), {
    guard: (current) => {
      if (current.payload?.locked === true) throw new ServerError(`"${current.name}" is locked. Unlock it in Casting to choose a sheet.`, { status: 409, code: 'CANON_LOCKED' });
    },
  });
  if (!result) throw new ServerError('Ingredient not found', { status: 404, code: 'NOT_FOUND' });
  const [{ catalogEvents }, { projectToCanon }] = await Promise.all([
    import('../catalog/catalogEvents.js'), import('../catalog/catalogCanonProjection.js'),
  ]);
  catalogEvents.emit('primitive-changed', { ingredientId: result.ingredient.id });
  await projectToCanon(result.ingredient.id, result.ingredient);
  console.log(`🎬 Film cast sheet chosen: ${filename} for ${result.ingredient.id}`);
  return loadWorkCastReferences(workId);
}
