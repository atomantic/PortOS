// Server-derived style snapshots for a Music Video project's concept (#9105).
//
// `concept.universeStyle` / `concept.moodBoardStyle` are authored copies of the
// linked universe / mood board (bounded by the concept schema's 4000-char cap),
// so later edits to the source never silently restyle a video. The client sends
// only `concept.universeId` / `visualSpec.moodBoardId`; the create/update
// dispatcher fills the snapshot text in here.

import { MUSIC_VIDEO_MAX_SUBJECTS, MUSIC_VIDEO_MAX_VISUAL_REFERENCES } from '../../lib/musicVideo/musicVideoLimits.js';
import { ServerError } from '../../lib/errorHandler.js';
import { collectBoardStyleContext } from '../../lib/moodBoardStyleContext.js';
import { moodBoardTasteKit } from '../../lib/styleSourcePrompt.js';
import {
  assembleUniverseStyleText,
  universeStyleRefusal,
  STYLE_SNAPSHOT_MAX,
} from '../../lib/universe/universeVisualStyle.js';
import { visualProfileLook } from '../../lib/universe/universeVisualProfile.js';
import {
  getMusicVideoCharacterStyle, musicVideoCharacterStyleReferenceId, musicVideoCharacterStyleSnapshot,
  musicVideoCharacterStyleSubject, musicVideoCharacterStyleSubjectId,
} from '../../lib/musicVideo/musicVideoCharacterStyles.js';
import { getCharacterStyleReferenceImage } from './characterStyles.js';

export { STYLE_SNAPSHOT_MAX, universeStyleSnapshot };

function universeStyleSnapshot(universe) {
  if (!universe) return '';
  const refusal = universeStyleRefusal(universe);
  if (refusal) {
    throw new ServerError(refusal.message, {
      status: 422,
      code: 'MUSIC_VIDEO_STYLE_TOO_LONG',
      context: {
        length: refusal.length,
        limit: refusal.limit,
        styleNotesLength: refusal.styleNotesLength,
        influencesLength: refusal.influencesLength,
      },
    });
  }
  return assembleUniverseStyleText(universe).slice(0, STYLE_SNAPSHOT_MAX);
}

// Prefer the board's synthesized style (a look description with its own
// avoid list) over its raw item captions, which name the pictured places and
// subjects ("a woman sitting in a bathtub") rather than the look.
function moodBoardStyleSnapshot(board) {
  const kit = moodBoardTasteKit(board?.taste);
  const synthesized = board?.style?.prompt?.trim();
  if (synthesized) {
    const avoid = board.style.negativePrompt?.trim();
    const base = [synthesized, avoid ? `Avoid: ${avoid}` : ''].filter(Boolean).join('\n');
    const kitReserve = kit ? kit.length + 1 : 0;
    const boundedBase = kitReserve && base.length + kitReserve > STYLE_SNAPSHOT_MAX
      ? base.slice(0, Math.max(0, STYLE_SNAPSHOT_MAX - kitReserve))
      : base;
    return [boundedBase, kit].filter(Boolean).join('\n').slice(0, STYLE_SNAPSHOT_MAX);
  }
  const context = board ? collectBoardStyleContext(board) : null;
  if (!context) return '';
  const head = [context.name, context.description].filter(Boolean).join('\n');
  const kitReserve = kit ? kit.length + 1 : 0;
  const headReserve = head ? head.length + 1 : 0;
  const itemsRoom = Math.max(0, STYLE_SNAPSHOT_MAX - headReserve - kitReserve);
  const itemsText = context.items.map((item) => Object.values(item).join('; ')).join('\n').slice(0, itemsRoom);
  return [head, itemsText, kit].filter(Boolean).join('\n').slice(0, STYLE_SNAPSHOT_MAX);
}

// A dangling or deleted source yields an empty snapshot rather than failing the
// save — the same result the client produced when its fetch found nothing.
async function loadResource(load, id) {
  try {
    return { ok: true, value: await load(id) };
  } catch (error) {
    return { ok: false, error };
  }
}

function formatResource(resource, format, label, id) {
  try {
    if (!resource?.ok) throw resource?.error || new Error(`Missing ${label} ${id}`);
    return format(resource.value);
  } catch (err) {
    if (err.code === 'MUSIC_VIDEO_STYLE_TOO_LONG') throw err;
    console.warn(`⚠️ Music Video ${label} snapshot skipped for ${id}: ${err.message}`);
    return '';
  }
}

const loadUniverse = async (id) => (await import('../universeBuilder/crud.js')).getUniverse(id);
const loadBoard = async (id) => (await import('../moodBoard/index.js')).getBoard(id);

const has = (obj, key) => obj != null && Object.hasOwn(obj, key);

const needsUniverseSnapshot = (concept, existing) => Boolean(
  concept && has(concept, 'universeId') && !has(concept, 'universeStyle')
  && ((concept.universeId || '') !== (existing?.concept?.universeId || '') || existing?.concept?.universeStyle == null),
);

const needsMoodBoardSnapshot = (input, concept, existing) => Boolean(
  has(input.visualSpec, 'moodBoardId') && !(concept && has(concept, 'moodBoardStyle'))
  && ((input.visualSpec.moodBoardId || '') !== (existing?.visualSpec?.moodBoardId || '') || existing?.concept?.moodBoardStyle == null),
);

const characterStyleFor = (concept) => (
  concept && has(concept, 'characterStyleId') && !has(concept, 'characterStyle') && concept.characterStyleId
    ? getMusicVideoCharacterStyle(concept.characterStyleId)
    : null
);

/**
 * Pre-fetch read-only external style sources (`getUniverse`, `getBoard`,
 * character style reference image) outside the project write lock so
 * `applyStyleSnapshots` can derive fields synchronously against the locked record.
 */
export async function prefetchStyleSnapshotResources(input, existing = null) {
  if (!input) return {};
  const concept = input.concept && typeof input.concept === 'object' ? input.concept : null;
  const universeId = needsUniverseSnapshot(concept, existing) ? (concept.universeId || '') : '';
  const style = characterStyleFor(concept);
  const moodBoardId = needsMoodBoardSnapshot(input, concept, existing) ? (input.visualSpec.moodBoardId || '') : '';
  const [universe, characterStyleImageId, board] = await Promise.all([
    universeId ? loadResource(loadUniverse, universeId) : null,
    style ? getCharacterStyleReferenceImage(style.id) : null,
    moodBoardId ? loadResource(loadBoard, moodBoardId) : null,
  ]);
  return { universe, characterStyleImageId, board };
}

/**
 * Synchronously derives missing snapshots, cast updates, and character-sheet
 * references against `existing` (the locked project on updates, null on create)
 * using resources pre-fetched outside the write lock.
 */
export function applyStyleSnapshots(input, existing = null, resources = {}) {
  if (!input) return input;
  const concept = input.concept && typeof input.concept === 'object' ? { ...input.concept } : null;
  let visualSpec = input.visualSpec;
  let touched = false;
  let inheritedLook;

  if (needsUniverseSnapshot(concept, existing)) {
    const id = concept.universeId || '';
    concept.universeStyle = id ? formatResource(resources.universe, (universe) => {
      inheritedLook = universe?.visualProfile?.finishing?.mode === 'save' ? visualProfileLook(universe.visualProfile) : null;
      return universeStyleSnapshot(universe);
    }, 'universe', id) : '';
    touched = true;
  }

  if (concept && has(concept, 'characterStyleId') && !has(concept, 'characterStyle')) {
    const style = concept.characterStyleId ? getMusicVideoCharacterStyle(concept.characterStyleId) : null;
    const previousId = existing?.concept?.characterStyleId || '';
    const previous = previousId ? getMusicVideoCharacterStyle(previousId) : null;
    if ((style?.id || '') !== previousId || existing?.concept?.characterStyle == null) {
      concept.characterStyle = musicVideoCharacterStyleSnapshot(style);
      concept.subjects = castCharacterStyle(concept.subjects ?? existing?.concept?.subjects ?? [], previous, style);
      touched = true;
    }
    // Every save re-syncs the sheet, so one chosen after the style was first
    // saved still reaches the project.
    const synced = syncCharacterStyleSheet(visualSpec, existing, previous, style, resources.characterStyleImageId ?? null);
    if (synced !== visualSpec) {
      visualSpec = synced;
      touched = true;
    }
  }

  let target = concept;
  if (needsMoodBoardSnapshot(input, concept, existing)) {
    const id = input.visualSpec.moodBoardId || '';
    target = concept || {};
    target.moodBoardStyle = id ? formatResource(resources.board, moodBoardStyleSnapshot, 'mood board', id) : '';
    touched = true;
  }

  if (!touched) return input;
  return { ...input, ...(target ? { concept: target } : {}), ...(visualSpec ? { visualSpec } : {}),
    ...(!has(input, 'filmLook') && !has(existing, 'filmLook') && inheritedLook ? { filmLook: inheritedLook } : {}) };
}

/**
 * Returns `input` with any missing snapshot derived from the ids it carries.
 * `existing` is the stored project on a patch (null on create): a snapshot is
 * (re)derived when the id changed or none was ever stored, and never when the
 * caller supplied the snapshot text explicitly.
 */
export async function withStyleSnapshots(input, existing = null) {
  if (!input) return input;
  const resources = await prefetchStyleSnapshotResources(input, existing);
  return applyStyleSnapshots(input, existing, resources);
}

/**
 * The style's character leads the cast and an existing protagonist steps back;
 * switching away removes the previous style's character and, if that leaves no
 * protagonist, hands the role back to the first remaining character.
 */
function castCharacterStyle(subjects, previous, style) {
  const drop = new Set([previous, style].filter(Boolean).map(musicVideoCharacterStyleSubjectId));
  const rest = subjects.filter((s) => !drop.has(s.id));
  if (style) {
    return [musicVideoCharacterStyleSubject(style),
      ...rest.map((s) => (s.role === 'protagonist' ? { ...s, role: 'supporting' } : s))].slice(0, MUSIC_VIDEO_MAX_SUBJECTS);
  }
  if (!previous || rest.some((s) => s.role === 'protagonist')) return rest;
  const lead = rest.findIndex((s) => s.kind === 'character');
  return lead < 0 ? rest : rest.map((s, i) => (i === lead ? { ...s, role: 'protagonist' } : s));
}

/**
 * Keeps the project's character-sheet reference in step with this install's
 * sheet for the style: added as a conditioning candidate, replaced when
 * the sheet changed, removed with the style. A sheet already in the project as
 * a director's reference is marked as the character instead of added twice.
 * Returns `visualSpec` itself when nothing changed.
 */
function syncCharacterStyleSheet(visualSpec, existing, previous, style, imageId) {
  const drop = new Set([previous, style].filter(Boolean).map(musicVideoCharacterStyleReferenceId));
  const baseRefs = visualSpec?.references ?? existing?.visualSpec?.references ?? [];
  let references = baseRefs.filter((ref) => !drop.has(ref.id));
  if (imageId) {
    const same = references.findIndex((ref) => ref.imageId === imageId);
    if (same >= 0) {
      references = references.map((ref, i) => (i === same ? { ...ref, role: 'character', condition: true } : ref));
    } else if (references.length < MUSIC_VIDEO_MAX_VISUAL_REFERENCES) {
      references = [...references, {
        id: musicVideoCharacterStyleReferenceId(style),
        imageId,
        role: 'character',
        label: `${style.character.name} character sheet`,
        use: 'reference',
        condition: true,
      }];
    }
  }
  if (JSON.stringify(references) === JSON.stringify(baseRefs)) return visualSpec;
  return { ...(visualSpec || {}), references };
}
