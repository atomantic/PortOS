/**
 * Selects music-video frame and clip reference images, including approved character assets from the
 * catalog, and defines renderer reference capacities.
 *
 * Shared music-video frame and clip reference selection and renderer capacities: a shot's pickers also
 * offer every approved asset of each character linked from the catalog (portrait, sheets, guides,
 * references rated good), which never join the automatic set; clip picks are independent of frame
 * picks, and model limits determine how many extra images accompany a source frame.
 */

import { activeMusicVideoSubjects, isActiveMusicVideoReference, isIncludedShotReference } from './musicVideoCastSelection.js';
import { isGoodReference, pickGuideMedia, rejectedReferenceKeys, matchesReferenceVariant } from '../catalog/catalogMediaLibrary.js';
import { isEditCapableMode, maxInputImages } from '../image/imageGenCapabilities.js';
import { IMAGE_REFERENCE_REQUEST_LIMIT, MUSIC_VIDEO_RESEARCH_REFERENCE_LIMIT, MUSIC_VIDEO_CLIP_REFERENCE_REQUEST_LIMIT } from '../referenceLimits.js';
import { musicVideoAllowsMedia } from './musicVideoMediaPolicy.js';
import { localImageInputLimits } from '../localImageInputRules.js';
import { escapeRegExp } from '../textUtils.js';
import { musicVideoCameoReferences } from './musicVideoCameos.js';
import { GEMINI_WEB_CLIP_REFERENCE_LIMIT } from '../geminiWebVideo.js';
import { GROK_CLIP_REFERENCE_LIMIT } from '../grokVideoClip.js';
import { isMusicVideoSetOmitted, musicVideoGreyboxReferences } from './musicVideoGreybox.js';

/**
 * Browser-safe reference selection shared by the board and production lanes.
 * The lists here are priority-ordered (identities, then set, props, the rest)
 * and run up to MUSIC_VIDEO_MAX_REFERENCE_CHOICES; a render sends as many of
 * them, in order, as its image renderer takes (musicVideoReferenceCapacity).
 * Flagging a reference adds a candidate, never a separate fixed render quota.
 */
export const MUSIC_VIDEO_MAX_REFERENCE_CHOICES = IMAGE_REFERENCE_REQUEST_LIMIT;
export { MUSIC_VIDEO_RESEARCH_REFERENCE_LIMIT, MUSIC_VIDEO_CLIP_REFERENCE_REQUEST_LIMIT };

// The Grok CLI does not expose its underlying video-model id. Seven references
// is supported by both the older Imagine model and the newer 1.5 model.
const MUSIC_VIDEO_GROK_CLIP_REFERENCE_LIMIT = GROK_CLIP_REFERENCE_LIMIT;

/**
 * Extra image slots beside the selected source frame for a video render. A Grok
 * clip that sends its frame for layout only spends one of its image slots on it.
 */
export function musicVideoClipReferenceCapacity(backend, model = null, { endFrame = false, startFrameLayout = false } = {}) {
  if (backend === 'grok') return MUSIC_VIDEO_GROK_CLIP_REFERENCE_LIMIT - (startFrameLayout ? 1 : 0);
  if (backend === 'gemini') return GEMINI_WEB_CLIP_REFERENCE_LIMIT - (endFrame ? 1 : 0);
  // Higgsfield's reference route takes no end frame, and the start frame fills its first slot.
  if (backend === 'higgsfield') return endFrame ? 0 : Math.max(0, (model?.maxReferenceImages || 0) - 1);
  if (backend === 'google') return 0;
  // Vivix keyframes cannot mix with references; otherwise the start frame takes reference slot 1.
  if (backend === 'vivix') return endFrame ? 0 : Math.max(0, Math.min(MUSIC_VIDEO_MAX_REFERENCE_CHOICES, (model?.maxReferenceImages || 0) - 1));
  if (backend === 'fal') {
    const max = Number(model?.referenceImages?.max) || 0;
    return Math.max(0, Math.min(MUSIC_VIDEO_MAX_REFERENCE_CHOICES, max - (model?.image ? 0 : 1)));
  }
  if (backend === 'runway') {
    // An end frame takes a slot where the model keeps frames, and rules references out where it cannot mix them.
    if (endFrame && !model?.referenceImages?.keepsFrames) return 0;
    return Math.max(0, Math.min(MUSIC_VIDEO_MAX_REFERENCE_CHOICES, (Number(model?.referenceImages?.max) || 0) - (endFrame ? 2 : 1)));
  }
  if (backend === 'local') {
    const images = Number(model?.maxReferenceImages) || 0;
    const total = Number(model?.maxReferenceTotal) || Infinity;
    return Math.max(0, Math.min(MUSIC_VIDEO_MAX_REFERENCE_CHOICES, images - 1, total - 1));
  }
  return 0;
}

/**
 * Whether a clip's start frame only guides the opening instead of being its exact first picture, given how many
 * `references` go with it. Most Runway models cannot mix keyframes with references, Higgsfield and Vivix send the start
 * frame as reference 1 beside references or song audio, and some models only ever take it as a reference.
 */
export function clipStartFrameIsGuide({ backend, model = null, references = 0, songAudio = false, startFrameLayout = false,
  capacity = musicVideoClipReferenceCapacity(backend, model, { startFrameLayout }) }) {
  const frameAsReference = backend === 'higgsfield' || (backend === 'vivix' && capacity > 0);
  return (frameAsReference && (references > 0 || songAudio))
    || (backend === 'fal' && !!model?.referenceImages && !model.image)
    || (backend === 'runway' && capacity > 0 && !!model?.referenceImages && !model.referenceImages.keepsFrames && references > 0)
    || (backend === 'local' && model?.fastvideoFamily === 'fasth3omni')
    || (backend === 'grok' && startFrameLayout && references > 0);
}

/**
 * How many reference images one music video still can send on this renderer:
 * the cloud provider's (or model's) own input limit, or the local model's
 * `localImageInputLimits`; 0 for a renderer that takes no reference image.
 */
export function musicVideoReferenceCapacity(mode, { modelId = null, localModel = null } = {}) {
  if (!isEditCapableMode(mode)) return 0;
  if (mode === 'local') return localImageInputLimits(localModel).maxReferences;
  return Math.min(maxInputImages(mode, modelId) ?? MUSIC_VIDEO_MAX_REFERENCE_CHOICES, MUSIC_VIDEO_MAX_REFERENCE_CHOICES);
}

/**
 * A reference pulled in from outside inspiration: imported from a mood board
 * ("Import board images") or a synced Pinterest pin. Outside images inform the
 * look as text and are never sent to a generator as a conditioning image.
 */
export const isOutsideMusicVideoReference = (ref) => String(ref?.id || '').startsWith('mvr-board-')
  || String(ref?.imageId || '').startsWith('pinterest-');

export const musicVideoNameInText = (text, phrase, { role = false } = {}) => {
  const p = String(phrase || '').trim();
  return !!p && (!role || p.length >= 3) && new RegExp(`\\b${escapeRegExp(p)}\\b`, p.length < 3 ? '' : 'i').test(text);
};
const namesIn = musicVideoNameInText;

/** The supporting cast members a scene's frame or shot prompt names, by name or role. */
function featuredCast(direction, scene) {
  const text = [scene?.framePrompt, scene?.prompt].filter(Boolean).join(' ');
  if (!text) return [];
  return (direction?.cast || []).filter((c) => namesIn(text, c.name) || namesIn(text, c.role, { role: true }));
}

// A close framing: the face fills the frame, so the set barely shows and the face sheets matter most.
const CLOSE_FRAMING = /\b(extreme close|close[- ]?up|close on|tight on|selfie|arm['’]?s[- ]length|face fills)/i;

/** Whether a scene's frame or shot prompt frames a face close. */
function isCloseFraming(scene) {
  return CLOSE_FRAMING.test([scene?.framePrompt, scene?.prompt].filter(Boolean).join(' '));
}

/**
 * Whether a scene's frame or shot prompt shows one of the direction's props: by
 * its name without the owner ("Ada's camera" is shown by "camera"), so a shot
 * that only names its owner does not pull the prop sheet in.
 */
function showsProp(direction, scene) {
  const text = [scene?.framePrompt, scene?.prompt].filter(Boolean).join(' ');
  if (!text) return false;
  return (direction?.props || []).some((item) => {
    const words = String(item?.name || '').split(/\s+/).filter((w) => !/['’]s$/i.test(w) && w.length >= 3);
    return words.length && (namesIn(text, words.join(' ')) || namesIn(text, words.at(-1)));
  });
}

/**
 * The director's own character references (an upload or a PortOS render, not
 * Cast & Sets output or outside inspiration) whose label's name, the part
 * before any " — ", " - ", ":" or "(", the scene's prompt names.
 */
function featuredAuthoredCharacters(references, scene) {
  const text = [scene?.framePrompt, scene?.prompt].filter(Boolean).join(' ');
  if (!text) return [];
  return references.filter((ref) => ref?.role === 'character' && ref.imageId && !String(ref.id || '').startsWith('mvr-cs-')
    && !isOutsideMusicVideoReference(ref) && namesIn(text, String(ref.label || '').split(/\s[—-]\s|[:(]/)[0]));
}

// Only sheets that did not fit at approval are virtual choices. A published
// sheet removed later by the director must not silently reappear here.
function overflowFaceReferences(project) {
  const stage = project?.castAndSets;
  if (stage?.source === 'catalog' || stage?.status !== 'approved' || !musicVideoAllowsMedia(project, 'image') || !Array.isArray(stage.overflowFaceReferences)) return [];
  const published = new Set((project?.visualSpec?.references || []).map((ref) => ref.id));
  return stage.overflowFaceReferences.filter((ref) => ref?.id && ref.imageId && !published.has(ref.id));
}

/** The references a director can send with a shot's frames: every one with an image except outside inspiration. */
export const musicVideoReferenceChoices = (project) => [
  ...musicVideoCatalogReferences(project), ...(project?.visualSpec?.references || []), ...overflowFaceReferences(project),
].filter((ref) => ref?.id && ref.imageId && !isOutsideMusicVideoReference(ref) && !isLegacyCatalogReference(project, ref) && isActiveMusicVideoReference(project, ref));

// Keep saved sheets for history, but never use them for a new catalog-linked render.
export function isLegacyCatalogReference(project, ref) {
  const stage = project?.castAndSets;
  if (stage?.source !== 'catalog') return false;
  if (String(ref?.id || '').startsWith('mvr-cs-')) return true;
  // A historical generated file may since have become a current catalog asset.
  if (stage.catalogCheckin?.items?.some(item => item.images?.includes(ref?.imageId) || item.pickableImages?.includes(ref?.imageId))) return false;
  return Object.values(stage.images || {}).some((image) => image?.imageId === ref?.imageId || image?.history?.includes(ref?.imageId))
    || (project?.visualSpec?.references || []).some((saved) => String(saved?.id || '').startsWith('mvr-cs-') && saved.imageId === ref?.imageId)
    || (stage.overflowFaceReferences || []).some((saved) => saved.imageId && saved.imageId === ref?.imageId);
}

// Browser-safe FNV-1a 64-bit identity. Hash the full tuple, never a truncated filename or its position.
function fnv1a64(text) {
  let hash = 0xcbf29ce484222325n;
  for (const character of text) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(character.codePointAt(0))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

/** A catalog check-in image's reference id: one per subject and file. */
export const musicVideoCatalogReferenceId = (subjectId, filename) => `mvr-catalog-${fnv1a64(JSON.stringify([subjectId, filename]))}`;
const catalogReferenceId = musicVideoCatalogReferenceId;

/** A linked catalog asset's id, from its whole filename: long names can share any prefix. */
export const musicVideoLinkedReferenceId = (mediaKey) => `mvr-linked-${fnv1a64(mediaKey)}`;
/** The reference id a shot stores for a cast guide image it picked. */
export const musicVideoGuideReferenceId = (mediaKey) => {
  const id = `mvr-guide-${mediaKey}`;
  return id.length <= 128 ? id : `mvr-guide-${fnv1a64(mediaKey)}`;
};

/**
 * Virtual choices resolved from the catalog on read, never published copies of
 * catalog images. The current catalog serves renders whether or not its check-in
 * was approved: approval is review state, not a render gate.
 */
function musicVideoCatalogReferences(project) {
  const stage = project?.castAndSets;
  const checkin = stage?.catalogCheckin;
  if (stage?.source !== 'catalog' || !checkin || !Array.isArray(checkin.problems)
    || checkin.problems.length || !Array.isArray(checkin.items)) return [];
  return catalogItemReferences(project);
}

function catalogItemReferences(project) {
  return (project.castAndSets.catalogCheckin?.items || []).flatMap((item) => [
    ...(item.images || []).map((filename) => [filename, true]), ...(item.pickableImages || []).map((filename) => [filename, false]),
  ].filter(([filename]) => typeof filename === 'string' && SENDABLE_REFERENCE_FILE.test(filename))
    .map(([filename, auto]) => ({
      id: catalogReferenceId(item.subjectId, filename),
      imageId: filename,
      role: ['place', 'location'].includes(item.kind) ? 'set' : item.kind === 'object' ? 'prop' : item.kind,
      label: (item.angles?.[filename]?.label ? `${item.name || 'Catalog item'} · ${item.angles[filename].label}` : String(item.name || 'Catalog item')).slice(0, 120),
      ...(item.angles?.[filename] ? { angle: lookAroundRefAngle(item.angles[filename]) } : {}),
      note: String(item.description || '').slice(0, 1000),
      // Pick-only images never join Auto (automaticConditioningReferences keeps `condition` refs).
      condition: auto,
      catalogSubjectId: item.subjectId,
      ingredientId: item.ingredientId,
      formId: item.formId || null,
    }))).filter((ref) => !isLegacyCatalogReference(project, ref));
}

// The check-in's still-listed catalog images it no longer offers (catalogCheckin.js `retiredImages`), by reference id.
// A character's retired image carries the id of the image Auto now sends for it (`successor`): a canonical swap moves its shot picks.
const retiredCatalogImages = (project) => new Map((project.castAndSets.catalogCheckin?.items || []).flatMap((item) => {
  const current = item.kind === 'character' ? (item.images || []).find((filename) => SENDABLE_REFERENCE_FILE.test(filename)) : null;
  const successor = current ? catalogReferenceId(item.subjectId, current) : null;
  return (item.retiredImages || []).map((filename) => [catalogReferenceId(item.subjectId, filename), { name: item.name, filename, successor }]);
}));

/**
 * Resolves one saved shot pick against the check-in. A generated sheet's id never
 * renders again, so it either moves to the catalog id for the same image or comes
 * back `unmapped`. A pick its inactive owner was already keeping out of renders
 * stays out: it only moves to another inactive subject's copy of the image.
 */
function catalogPickResolver(project) {
  const stage = project.castAndSets;
  const saved = new Map([...(stage.overflowFaceReferences || []), ...(project.visualSpec?.references || [])]
    .filter((ref) => ref?.id && ref.imageId).map((ref) => [ref.id, ref]));
  const { catalogCheckin: _resolved, ...generatedStage } = stage;
  const generated = { ...project, castAndSets: generatedStage };
  let offered = null;
  let retired = null;
  return (id) => {
    // A pick that already moved can still fall out when the catalog stops offering its
    // image. An unresolved check-in has its own blocking problem, so it reports nothing here.
    if (String(id).startsWith('mvr-catalog-')) {
      if (stage.catalogCheckin?.problems?.length) return { id };
      offered ??= catalogItemReferences(project);
      if (offered.some((choice) => choice.id === id)) return { id };
      retired ??= retiredCatalogImages(project);
      const owner = retired.get(id);
      if (owner?.successor && offered.some((choice) => choice.id === owner.successor)) return { id: owner.successor, moved: true };
      return { id, unmapped: { id, label: owner ? `${owner.name || 'a catalog item'}'s image ${owner.filename}` : 'an image removed from the catalog or from this video' } };
    }
    const ref = saved.get(id);
    if (!ref || isOutsideMusicVideoReference(ref) || !isLegacyCatalogReference(project, ref)) return { id };
    const wasSent = isActiveMusicVideoReference(generated, ref);
    offered ??= catalogItemReferences(project);
    const match = offered.find((choice) => choice.imageId === ref.imageId && isActiveMusicVideoReference(project, choice) === wasSent);
    if (match) return { id: match.id, moved: true };
    return wasSent ? { id, unmapped: ref } : { id };
  };
}

/**
 * What a catalog check-in does to each shot's saved frame and clip picks: the
 * lists with generated sheets moved to the same catalog image (`null` for a shot
 * left on Auto), how many moved, and the picks the check-in does not offer.
 * Only shots with something to move or report appear.
 */
export function musicVideoCatalogPickPlans(project, scenes = project?.scenes || []) {
  if (project?.castAndSets?.source !== 'catalog') return [];
  const resolve = catalogPickResolver(project);
  return scenes.flatMap((scene) => {
    const plan = (ids) => (Array.isArray(ids) ? ids.map(resolve) : null);
    const next = (picks) => picks && [...new Set(picks.map((pick) => pick.id))];
    const lost = (picks) => (picks || []).filter((pick) => pick.unmapped).map((pick) => pick.unmapped);
    const frame = plan(scene?.frameReferenceIds);
    const clip = plan(scene?.clipReferenceIds);
    const moved = [...(frame || []), ...(clip || [])].filter((pick) => pick.moved).length;
    const unmappedFrame = lost(frame);
    const unmapped = [...new Map([...unmappedFrame, ...lost(clip)].map((ref) => [ref.id, ref])).values()];
    if (!moved && !unmapped.length) return [];
    return [{ sceneId: scene.sceneId, frameReferenceIds: next(frame), clipReferenceIds: next(clip), moved, unmapped, unmappedFrame }];
  });
}

/** The cast member and variant a scene asks its frames to show, or null when it names none. */
function sceneCastVariant(scene) {
  const variant = scene?.characterVariant;
  return variant && typeof variant.ingredientId === 'string' && variant.ingredientId ? variant : null;
}

// A file a frame render can name as a reference (routes/imageGen.js galleryImageFilenameSchema).
const SENDABLE_REFERENCE_FILE = /^[^/\\]+\.(png|jpe?g|webp)$/i;
// The catalog media kinds pickGuideMedia treats as images (catalogMediaLibrary.js).
const CAST_IMAGE_KINDS = new Set(['portrait', 'reference']);

/**
 * The Casting guide images (catalogMediaLibrary.pickGuideMedia) for the cast
 * member a scene's `characterVariant` names, as visual-spec-shaped references.
 * `castMedia` maps an ingredient id to its live catalog media rows; a missing
 * entry (not loaded, or the load failed) yields none, so the scene falls back
 * to the project's references.
 */
export function musicVideoCastGuideReferences(project, scene, castMedia) {
  const variant = sceneCastVariant(scene);
  if (variant && (project?.concept?.subjects || []).some(s => s.ingredientId === variant.ingredientId)
    && !activeMusicVideoSubjects(project?.concept).some(s => s.ingredientId === variant.ingredientId)) return [];
  const media = variant && castMedia?.[variant.ingredientId];
  if (!Array.isArray(media)) return [];
  const name = activeMusicVideoSubjects(project?.concept).find((s) => s?.ingredientId === variant.ingredientId)?.name || 'Cast guide';
  // Frame renders accept only a png/jpg/jpeg/webp basename (routes/imageGen.js). Filtering before
  // the pick lets the next candidate take an unsendable file's slot. The guide-vs-fallback choice
  // reads the member's real guide flags: with guides flagged, only sendable guides qualify (none
  // left = the automatic set), never the non-guide images pickGuideMedia falls back to.
  const want = { age: variant.age, era: variant.era, wardrobeId: variant.wardrobeId, formId: variant.formId };
  const rejected = rejectedReferenceKeys(media);
  const eligible = media.filter((m) => m && !m.deleted && !rejected.has(m.mediaKey) && matchesReferenceVariant(m, want)
    && (!Object.hasOwn(variant, 'formId') || (m.library?.variant?.formId || null) === (variant.formId || null)));
  const sendable = eligible.filter((m) => typeof m?.mediaKey === 'string' && SENDABLE_REFERENCE_FILE.test(m.mediaKey));
  const flagged = eligible.some((m) => CAST_IMAGE_KINDS.has(m.kind) && m.library?.guide === true);
  const candidates = flagged ? sendable.filter((m) => m.library?.guide === true) : sendable;
  if (!candidates.length) return [];
  return pickGuideMedia(candidates, want, MUSIC_VIDEO_MAX_REFERENCE_CHOICES)
    .map((m) => {
      const v = m.library?.variant || {};
      const detail = v.label || (Number.isInteger(v.age) ? `age ${v.age}` : v.era || '');
      return {
        id: musicVideoGuideReferenceId(m.mediaKey),
        imageId: m.mediaKey,
        role: 'character',
        label: `${name}${detail ? ` · ${detail}` : ''}`.slice(0, 120),
        castGuide: true,
        ingredientId: variant.ingredientId,
      };
    });
}

const SHEET_ROLE = /^sheet:([^@]+)(?:@(.+))?$/;
const lookAroundRefAngle = ({ clipId, sourceMediaKey, bearingDeg }) => ({ clipId, sourceMediaKey, bearingDeg });
const titleCase = (text) => text.charAt(0).toUpperCase() + text.slice(1);

// The catalog kinds a music video links, and the reference role each one plays in a shot.
const LINKED_KINDS = { character: { role: 'character', sheet: 'Character sheet', canonical: 'Portrait', fallback: 'Cast member' }, place: { role: 'set', sheet: 'Set sheet', canonical: 'Canonical image', fallback: 'Set' }, object: { role: 'prop', sheet: 'Prop sheet', canonical: 'Canonical image', fallback: 'Prop' } };

function linkedAssetDetail(m, sheet, kind) {
  if (sheet) return sheet[1] === 'standard' ? kind.sheet : `${titleCase(sheet[1])} sheet`;
  if (m.kind === 'portrait') return kind.canonical;
  const v = m.library?.variant || {};
  return v.label || (Number.isInteger(v.age) ? `age ${v.age}` : v.era || 'Reference');
}

/** The linked catalog ids (cast, sets, props) a project's shots may pick catalog assets from. */
export const musicVideoLinkedCastIds = (project) => [...new Set(activeMusicVideoSubjects(project?.concept)
  .filter((subject) => LINKED_KINDS[subject?.kind] && subject.ingredientId).map((subject) => subject.ingredientId))];

/**
 * Every approved asset of each character, set and prop linked from the catalog,
 * as extra choices for a shot's picker. Approved means the canonical image, a
 * render guide, a reference rated good, or a sheet, and never one rated bad or
 * left out of likeness. A subject linked at an age or look offers that form's
 * assets only; otherwise it offers the canonical ones. These never join the
 * automatic set, so a new sheet changes no shot until the director picks it.
 */
export function musicVideoLinkedCastReferences(project, castMedia) {
  const seen = new Set();
  const offers = activeMusicVideoSubjects(project?.concept).flatMap((subject) => {
    const kind = LINKED_KINDS[subject?.kind];
    const media = kind && castMedia?.[subject.ingredientId];
    if (!Array.isArray(media)) return [];
    const rejected = rejectedReferenceKeys(media);
    const formId = subject.castForm?.id || null;
    const assets = media.map((m) => ({ m, sheet: SHEET_ROLE.exec(m?.role || '') })).filter(({ m, sheet }) => m && !m.deleted
      && CAST_IMAGE_KINDS.has(m.kind) && typeof m.mediaKey === 'string' && SENDABLE_REFERENCE_FILE.test(m.mediaKey)
      && !rejected.has(m.mediaKey) && !String(m.role || '').startsWith('archive:')
      && (m.library?.variant?.formId || sheet?.[2] || null) === formId
      && (sheet || m.kind === 'portrait' || m.library?.guide === true || isGoodReference(m) || Boolean(m.library?.angle)));
    return [{ subject, kind, assets }];
  });
  const shared = comparisonSheetOwners(offers);
  return offers.flatMap(({ subject, kind, assets }) => {
    const rank = ({ m, sheet }) => (m.kind === 'portrait' ? 0 : sheet ? 1 : 2);
    return [...assets].sort((a, b) => rank(a) - rank(b)).filter(({ m }) => !seen.has(m.mediaKey) && seen.add(m.mediaKey))
      .map(({ m, sheet }) => {
        const comparison = shared.get(m.mediaKey);
        const owners = comparison?.owners || [subject];
        const names = owners.map((owner) => owner.name || kind.fallback);
        return {
          id: musicVideoLinkedReferenceId(m.mediaKey),
          imageId: m.mediaKey,
          role: kind.role,
          label: `${names.join(' and ')} · ${linkedAssetDetail(m, sheet, kind)}`.slice(0, 120),
          // Only a cast member's images are recorded as cast guides on the take.
          ...(kind.role === 'character' ? { castGuide: true } : {}),
          // A look-around angle plate (#16145): which clip's geometry it shares, for the shot reference check.
          ...(m.library?.angle ? { angle: lookAroundRefAngle(m.library.angle) } : {}),
          linkedCast: true,
          // `subjectId` keeps one owner for single-owner readers; `subjectIds` names everyone a shared sheet shows
          // (musicVideoReferenceSubjectIds), so cast coverage, the reference map and prompt subjects all count each of them.
          subjectId: owners[0].id,
          ...(comparison ? { subjectIds: owners.map((owner) => owner.id), comparison: { names, sides: comparison.sides } } : {}),
        };
      });
  }).filter((ref) => !isLegacyCatalogReference(project, ref));
}

// catalogComparisonSheet.js COMPARISON_SHEET_ROLE is `sheet:comparison`: one image filed on both records.
// Its halves (`sheet:comparison-solo`) each sit on one record and keep that single owner.
const COMPARISON_SHEET_KIND = 'comparison';

/**
 * The shared comparison sheets the active linked cast offers, by media key: `{ owners, sides }`, the
 * active characters whose records offer it as `sheet:comparison`. A shared sheet is one media key on
 * both records, so its reference id (musicVideoLinkedReferenceId) is the same whichever record is read
 * first; the owners are gathered across all records before any reference is built. The left half's
 * record leads when the records say which is which (its copy names the partner in
 * `library.comparedWith`; `sides` true), else cast order. Only active subjects are read, so an
 * inactive alternate holding the same sheet never becomes an owner. A sheet only one active
 * character offers is left out and keeps its single owner.
 */
function comparisonSheetOwners(offers) {
  const byKey = new Map();
  for (const { subject, assets } of offers) {
    if (subject.kind !== 'character') continue;
    for (const { m, sheet } of assets) {
      if (sheet?.[1] !== COMPARISON_SHEET_KIND) continue;
      const owners = byKey.get(m.mediaKey) || [];
      if (!owners.some((owner) => owner.subject.id === subject.id)) owners.push({ subject, partner: m.library?.comparedWith || null });
      byKey.set(m.mediaKey, owners);
    }
  }
  const out = new Map();
  for (const [key, owners] of byKey) {
    if (owners.length < 2) continue;
    const lefts = owners.filter((owner) => owners.some((other) => other !== owner && other.subject.ingredientId === owner.partner));
    const sides = owners.length === 2 && lefts.length === 1;
    const ordered = sides ? [lefts[0], ...owners.filter((owner) => owner !== lefts[0])] : owners;
    out.set(key, { owners: ordered.map((owner) => owner.subject), sides });
  }
  return out;
}

/** A saved pick of a catalog asset, which only resolves once its cast member's media loads. */
export const isCatalogMediaReferenceId = (id) => /^mvr-(guide|linked)-/.test(String(id));

/**
 * A saved linked pick whose image is still on its character's record but no longer offered
 * (a replaced canonical) renders as that character's current lead image; others pass through.
 */
function currentLinkedPickIds(project, ids, castMedia, linked) {
  const offered = new Set(linked.map((ref) => ref.id));
  const lead = (subjectId) => linked.find((ref) => ref.subjectId === subjectId && ref.role === 'character')?.id;
  const owned = (id) => activeMusicVideoSubjects(project?.concept).find((subject) => (castMedia?.[subject.ingredientId] || [])
    .some((m) => m && !m.deleted && musicVideoLinkedReferenceId(m.mediaKey) === id));
  return [...new Set(ids.map((id) => {
    if (!String(id).startsWith('mvr-linked-') || offered.has(id)) return id;
    const subject = owned(id);
    return (subject && lead(subject.id)) || id;
  }))];
}

/**
 * The cast members whose media this scene's saved references need before they can resolve or render:
 * its look variant, plus (when it saved a catalog-linked pick) the linked subjects the shot names.
 * A pick names its asset by hash only, so when the shot names no linked subject every linked member
 * is needed to find the owner. This set only gates the shot's controls and renders: the board still
 * loads every linked member in one batched read, so a pick owned by an unnamed subject resolves too.
 */
export function musicVideoSceneCastIds(project, scene) {
  const variant = sceneCastVariant(scene);
  const picksLinked = [scene?.frameReferenceIds, scene?.clipReferenceIds]
    .some((ids) => Array.isArray(ids) && ids.some((id) => String(id).startsWith('mvr-linked-')));
  let linked = [];
  if (picksLinked) {
    const all = musicVideoLinkedCastIds(project);
    const named = new Set(sceneCatalogSubjectIds(project, scene));
    const narrowed = activeMusicVideoSubjects(project?.concept)
      .filter((subject) => named.has(subject.id) && all.includes(subject.ingredientId)).map((subject) => subject.ingredientId);
    linked = narrowed.length ? narrowed : all;
  }
  return [...new Set([...(variant ? [variant.ingredientId] : []), ...linked])];
}

/**
 * The catalog cast a shot names, from stored fields only: its look variant plus the linked
 * active characters its shot sheet lists. A fingerprint input (a frame's `frameCast`), never a
 * conditioning set: unlike musicVideoSceneCastIds it must not read the read-time catalog check-in,
 * or the same shot fingerprints differently on the stored and the presented record (#16274).
 */
export function musicVideoShotSheetCastIds(project, scene) {
  const variant = sceneCastVariant(scene);
  const listed = (Array.isArray(scene?.shotSheet?.characters) ? scene.shotSheet.characters : [])
    .map((name) => (typeof name === 'string' ? name.trim().toLowerCase() : '')).filter(Boolean);
  // Same identity rule as sceneCatalogSubjectIds' character match: an id or a name, case-insensitive.
  const linked = listed.length ? activeMusicVideoSubjects(project?.concept)
    .filter((subject) => subject?.kind === 'character' && subject.ingredientId
      && [subject.id, subject.ingredientId, subject.name].some((value) => typeof value === 'string' && listed.includes(value.trim().toLowerCase())))
    .map((subject) => subject.ingredientId) : [];
  return [...new Set([...(variant ? [variant.ingredientId] : []), ...linked])];
}

/**
 * A shot's picked catalog assets (guides included) that do not resolve: their cast media failed to
 * load, or the asset has since left the catalog's approved set. Resolving would
 * silently drop them, so a frame render must stop instead of spending a take.
 */
export function musicVideoMissingFrameLinkedPicks(project, scene, castMedia) {
  if (!Array.isArray(scene?.frameReferenceIds)) return [];
  const linked = musicVideoLinkedCastReferences(project, castMedia);
  const choices = [...linked, ...musicVideoCastGuideReferences(project, scene, castMedia)]
    .filter((ref) => !isLegacyCatalogReference(project, ref));
  return currentLinkedPickIds(project, scene.frameReferenceIds, castMedia, linked).filter((id) => isCatalogMediaReferenceId(id) && !choices.some((ref) => ref.id === id));
}

/** What a picker offers: the linked cast first, minus any image the project's own references already offer. */
export function musicVideoOfferedReferences(choices) {
  const own = choices.filter((ref) => !ref.linkedCast);
  return [...choices.filter((ref) => ref.linkedCast && !own.some((other) => other.imageId === ref.imageId)), ...own];
}

/**
 * The references a scene's frames condition on, in priority order, capped at
 * `limit` (the renderer's capacity when known). Explicit `frameReferenceIds` win;
 * otherwise the cast guides of the scene's `characterVariant` lead and the
 * automatic set fills the remaining slots. `castMedia` is optional: without it
 * (or without a variant) the result is the automatic set alone.
 */
/**
 * A shot's saved frame picks as they render: a replaced canonical or generated sheet id moves to
 * its current one. Callers editing the list must compare against these, not the raw saved ids,
 * or a pick that moved is mistaken for an unresolved guide and saved back, undoing a removal.
 */
export function resolvedFramePickIds(project, scene, castMedia = null, linked = musicVideoLinkedCastReferences(project, castMedia)) {
  const saved = Array.isArray(scene?.frameReferenceIds) ? scene.frameReferenceIds : [];
  // A pick of a character's replaced canonical image renders as the current one (catalogPickResolver).
  const resolve = project?.castAndSets?.source === 'catalog' ? catalogPickResolver(project) : null;
  return currentLinkedPickIds(project, resolve ? saved.map((id) => resolve(id).id) : saved, castMedia, linked);
}

/**
 * The protagonist's known names and subject/ingredient ids from the Cast & Sets
 * direction, concept subjects, or character sheet label. Empty when a minimal
 * project never named its protagonist.
 */
function protagonistIdentity(project, character) {
  const directionLead = project?.castAndSets?.direction?.protagonist;
  const subjects = project?.concept?.subjects || [];
  const subject = subjects.find((s) => s?.id === 'cs-protagonist' || (s?.kind === 'character' && s?.role === 'protagonist')) || null;
  const labelName = String(character?.label || '').split(/\s[—-]\s|[:(]/)[0].trim();
  const names = [...new Set([
    directionLead?.name,
    subject?.name,
    labelName && !/^protagonist$/i.test(labelName) ? labelName : null,
  ].map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean))];
  const ids = [...new Set([subject?.id, subject?.ingredientId].filter(Boolean))];
  return { names, ids, ingredientId: subject?.ingredientId || null };
}

function matchesProtagonistValue(identity, value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return false;
  return [...identity.ids, ...identity.names].some((candidate) => (
    candidate.length < 3 ? candidate === trimmed : candidate.toLowerCase() === trimmed.toLowerCase()
  ));
}

function extractSubjectClause(text) {
  if (typeof text !== 'string' || !text) return null;
  const match = text.match(/(?:^|[\s\n])Subject:\s*(.+?)(?=\s+(?:Location|Wardrobe):|\n|$)/i);
  return match ? match[1].trim() : null;
}

/**
 * Whether a shot in an approved generated Cast & Sets check-in names or shows
 * the protagonist. Explicit selectors (variant, shot sheet characters, panel
 * cast, "No people in frame", or a `Subject:` line) decide first; otherwise the
 * protagonist's name must appear in the shot's text (or the shot is a
 * performance). Unnamed legacy fixtures without any protagonist identity keep
 * the sheet unless a negative selector rules people out.
 */
function showsProtagonist(project, scene, { panel = null, character = null } = {}) {
  const identity = protagonistIdentity(project, character);
  const variant = sceneCastVariant(scene);
  if (variant && identity.ingredientId && variant.ingredientId === identity.ingredientId) return true;
  const sheet = scene?.shotSheet;
  if (Array.isArray(sheet?.characters)) {
    return sheet.characters.some((entry) => matchesProtagonistValue(identity, entry));
  }
  if (panel && Array.isArray(panel.castIds)) {
    if (identity.ids.some((id) => panel.castIds.includes(id))) return true;
    if (!panel.castIds.length || identity.ingredientId) return false;
  }
  const frameText = String(scene?.framePrompt || '');
  if (/\bno people in frame\b/i.test(frameText)) return false;
  const subjectClause = extractSubjectClause(frameText);
  if (subjectClause) {
    if (/^(?:none|nobody|no one|no people|empty)\b/i.test(subjectClause)) return false;
    return identity.names.some((name) => namesIn(subjectClause, name)) || /\b(?:lead|protagonist)\b/i.test(subjectClause);
  }
  if (scene?.shotMode === 'performance') return true;
  const freshDirection = scene?.direction?.stale === true ? null : scene?.direction;
  const text = [scene?.description, scene?.framePrompt, scene?.prompt, scene?.visualIntent,
    freshDirection?.frameClause, freshDirection?.motionClause, sheet?.action,
    sheet?.view, /selfie/i.test(sheet?.view || '') ? sheet?.holder : null].filter(Boolean).join(' ');
  if (identity.names.some((name) => namesIn(text, name))) return true;
  return !identity.names.length && !identity.ids.length;
}

function baseConditioningReferences(project, scene, castMedia = null, limit = MUSIC_VIDEO_MAX_REFERENCE_CHOICES, panel = null) {
  const included = ref => !isLegacyCatalogReference(project, ref) && isIncludedShotReference(project, scene, ref);
  const research = musicVideoResearchReferences(scene).filter(included);
  // A roster cameo's photos (#14821) are the shot's identity references, ahead of any cast guide.
  const guides = [...musicVideoCameoReferences(project, scene), ...musicVideoCastGuideReferences(project, scene, castMedia)].filter(included);
  const panelRefs = musicVideoPanelArtReferences(scene).filter((ref) => !isLegacyCatalogReference(project, ref));
  // The director's own pick for this shot (the shot card's References row) wins over the automatic set.
  if (Array.isArray(scene?.frameReferenceIds)) {
    const linked = musicVideoLinkedCastReferences(project, castMedia);
    const choices = [...research, ...guides, ...panelRefs, ...musicVideoReferenceChoices(project), ...linked]
      .filter(included);
    // A pick of a character's replaced canonical image renders as the current one (catalogPickResolver).
    const ids = resolvedFramePickIds(project, scene, castMedia, linked);
    return ids.map((id) => choices.find((ref) => ref.id === id)).filter(Boolean)
      .slice(0, limit);
  }
  const automatic = automaticConditioningReferences(project, scene, limit, panel);
  // Researched photos of the shot's subject lead: they are what the shot must show accurately.
  const chosen = [...research, ...guides, ...automatic];
  const unique = chosen.filter((ref, i) => chosen.findIndex((r) => r.imageId === ref.imageId) === i);
  if (!panelRefs.length) return unique.slice(0, limit);
  // The storyboard panel keeps a slot; identities fill the rest.
  return [...unique.filter((ref) => ref.imageId !== panelRefs[0].imageId).slice(0, Math.max(0, limit - 1)), ...panelRefs];
}

/**
 * The real photos a shot's Research and seed step imported (#14822), as
 * references labelled with the director's own subject text. Their source
 * links stay on the record for the director; only the image is sent.
 */
export function musicVideoResearchReferences(scene) {
  if (!Array.isArray(scene?.researchReferences)) return [];
  return scene.researchReferences
    .filter((ref) => typeof ref?.id === 'string' && typeof ref.imageId === 'string' && SENDABLE_REFERENCE_FILE.test(ref.imageId))
    .map((ref) => ({ id: ref.id, imageId: ref.imageId, role: 'subject', label: String(ref.subject || 'Subject').slice(0, 120), research: true,
      sourceUrl: ref.sourceUrl || null, pageUrl: ref.pageUrl || null }));
}

/**
 * A shot fitted from a storyboard panel conditions on the panel's art as a
 * composition guide (never its start frame), as a chip the References row
 * shows and can drop.
 */
export function musicVideoPanelArtReferences(scene) {
  if (typeof scene?.panelArt !== 'string' || !SENDABLE_REFERENCE_FILE.test(scene.panelArt)) return [];
  return [{ id: `mvr-panel-${scene.panelId || 'art'}`.slice(0, 128), imageId: scene.panelArt, role: 'mood', label: 'Storyboard panel', panelArt: true }];
}

/** Match only subjects the shot actually identifies; an unknown or missing selection never means everybody. */
export function sceneCatalogSubjectIds(project, scene, panel = null) {
  const items = project?.castAndSets?.catalogCheckin?.items || [];
  const sheet = scene?.shotSheet;
  const text = [scene?.description, scene?.framePrompt, scene?.prompt, scene?.visualIntent,
    scene?.direction?.frameClause, scene?.direction?.motionClause, sheet?.action, sheet?.location,
    sheet?.view, /selfie/i.test(sheet?.view || '') ? sheet?.holder : null].filter(Boolean).join(' ');
  const variant = sceneCastVariant(scene);
  const direction = project?.castAndSets?.direction;
  const mappedSetId = Number.isInteger(scene?.sectionIndex)
    ? direction?.songMap?.find(entry => entry.section === scene.sectionIndex)?.setId : null;
  const mappedSet = direction?.sets?.find(set => set.id === mappedSetId);
  const matches = items.filter(item => {
    if (scene?.omittedCatalogSubjectIds?.includes(item.subjectId)) return false;
    const subject = project?.concept?.subjects?.find(entry => entry.id === item.subjectId);
    if (subject && !activeMusicVideoSubjects(project?.concept).includes(subject)) return false;
    const names = [item.name, subject?.name].filter(Boolean);
    const named = names.some(name => namesIn(text, name));
    if (item.kind === 'character') {
      if (variant && variant.ingredientId === item.ingredientId) {
        // Internal/legacy scenes can carry an exact look. Never let a name match undo that selection.
        return !Object.hasOwn(variant, 'formId') || (item.formId || null) === (variant.formId || null);
      }
      if (Array.isArray(sheet?.characters)) {
        return sheet.characters.some(name => [item.subjectId, item.ingredientId, ...names].some(value =>
          String(value || '').length < 3 ? value === name : String(value || '').toLowerCase() === name.toLowerCase()));
      }
      if (Array.isArray(panel?.castIds)) {
        return panel.castIds.some(id => id === item.ingredientId || id === item.subjectId);
      }
      const cast = direction?.cast?.find(entry => entry.id === item.subjectId || names.includes(entry.name));
      return named || (cast && namesIn(text, cast.role, { role: true }));
    }
    if (['place', 'location'].includes(item.kind)) {
      if (scene?.setReference?.subjectId) return scene.setReference.subjectId === item.subjectId;
      if (sheet?.location) return names.some(name => namesIn(sheet.location, name));
      return named || (mappedSetId && (mappedSetId === item.subjectId || mappedSet?.setReference?.subjectId === item.subjectId
        || names.includes(mappedSet?.name)));
    }
    return named || (item.kind === 'object' && (sheet?.objectIds?.includes(item.subjectId)
      || names.some(name => showsProp({ props: [{ name }] }, { prompt: text }))));
  });
  const priority = item => item.kind === 'character' ? (variant && variant.ingredientId === item.ingredientId ? 0 : 1)
    : ['place', 'location'].includes(item.kind) ? 2 : 3;
  return matches.sort((a, b) => priority(a) - priority(b)).map(item => item.subjectId);
}

function automaticConditioningReferences(project, scene, limit = MUSIC_VIDEO_MAX_REFERENCE_CHOICES, panel = null) {
  if (project?.castAndSets?.source === 'catalog') {
    const choices = musicVideoReferenceChoices(project).filter((ref) => ref.condition && isIncludedShotReference(project, scene, ref));
    const subjects = new Map();
    for (const subjectId of sceneCatalogSubjectIds(project, scene, panel)) {
      subjects.set(subjectId, choices.filter(ref => ref.catalogSubjectId === subjectId));
    }
    const selected = [];
    const seen = new Set();
    // Each subject gets its next distinct image before any subject gets another slot.
    while ([...subjects.values()].some(refs => refs.length)) {
      for (const refs of subjects.values()) {
        while (refs.length && seen.has(refs[0].imageId)) refs.shift();
        const ref = refs.shift();
        if (!ref) continue;
        selected.push(ref);
        seen.add(ref.imageId);
      }
    }
    // Project-level set plates join only the shots that name their place (label match on the
    // shot's own text/location, or the section's mapped set); other roles (mood/palette) stay global.
    const sheet = scene?.shotSheet;
    const text = [scene?.description, scene?.framePrompt, scene?.prompt, scene?.visualIntent, sheet?.action, sheet?.location]
      .filter(Boolean).join(' ');
    const direction = project?.castAndSets?.direction;
    const mappedSetId = Number.isInteger(scene?.sectionIndex)
      ? direction?.songMap?.find(entry => entry.section === scene.sectionIndex)?.setId : null;
    const mappedName = direction?.sets?.find(set => set.id === mappedSetId)?.name;
    const namesPlate = ref => ref.role !== 'set' || (mappedSetId && ref.id === `mvr-cs-set-${mappedSetId}`)
      || [ref.label, ref.name].filter(Boolean).some(name => namesIn(text, name) || (mappedName && name.toLowerCase() === mappedName.toLowerCase()));
    for (const ref of choices.filter(ref => !ref.catalogSubjectId && namesPlate(ref))) {
      if (seen.has(ref.imageId)) continue;
      selected.push(ref);
      seen.add(ref.imageId);
    }
    return selected.slice(0, limit);
  }
  const references = [...(project?.visualSpec?.references || []), ...overflowFaceReferences(project)];
  const stage = project?.castAndSets;
  // Legacy projects and incomplete check-ins retain the authored reference set.
  const authored = references.filter((ref) => ref?.condition && ref.imageId && !isOutsideMusicVideoReference(ref));
  const character = stage?.status === 'approved' && references.find((ref) => ref?.id === 'mvr-cs-character' && ref.imageId);
  if (character) {
    const includeProtagonist = showsProtagonist(project, scene, { panel, character });
    const setId = Number.isInteger(scene?.sectionIndex)
      ? stage.direction?.songMap?.find((entry) => entry.section === scene.sectionIndex)?.setId : null;
    const plate = setId && references.find((ref) => ref?.id === `mvr-cs-set-${setId}` && ref.imageId);
    // Check-in plates are selected by scene relevance, rather than sending
    // every plate flagged on the project. A supporting cast member's sheet
    // joins the shots that name them, and so does a director's own reference whose
    // label names someone the shot names.
    const featured = featuredCast(stage.direction, scene);
    const cast = featured
      .map((c) => references.find((ref) => ref?.id === `mvr-cs-cast-${c.id}`.slice(0, 64) && ref.imageId))
      .filter(Boolean);
    // A shot with no song section (a replaced song clears them) cannot name its
    // set, but it still names its cast: identities come first, and the authored
    // set fills the spare slots rather than displacing a featured cast sheet.
    // The prop sheet joins the shots that show a prop, after the identities and the set.
    const props = showsProp(stage.direction, scene) && references.find((ref) => ref?.id === 'mvr-cs-props' && ref.imageId);
    const fallbackAuthored = includeProtagonist
      ? authored
      : authored.filter((ref) => ref.id !== 'mvr-cs-character' && ref.id !== 'mvr-cs-expressions');
    // A close-up trades the set plate for each person's face sheet (head angles and moods),
    // after their full sheet; a prop and then the set fill what is left.
    if (isCloseFraming(scene)) {
      const faceOf = (id) => references.find((ref) => ref?.id === id && ref.imageId);
      const people = [
        ...(includeProtagonist ? [[character, faceOf('mvr-cs-expressions')]] : []),
        ...featured.map((person) => [
          faceOf(`mvr-cs-cast-${person.id}`.slice(0, 64)), faceOf(`mvr-cs-face-${person.id}`.slice(0, 64)),
        ]),
      ];
      const close = [...people.flat().filter(Boolean), ...featuredAuthoredCharacters(references, scene), ...(props ? [props] : []), ...(plate ? [plate] : fallbackAuthored)];
      return close.filter((ref, i) => close.findIndex((r) => r.imageId === ref.imageId) === i).slice(0, limit);
    }
    const lead = includeProtagonist ? [character] : [];
    const chosen = plate
      ? [...lead, plate, ...cast, ...featuredAuthoredCharacters(references, scene), ...(props ? [props] : [])]
      : [...lead, ...cast, ...featuredAuthoredCharacters(references, scene), ...(props ? [props] : []), ...fallbackAuthored];
    return chosen.filter((ref, i) => chosen.findIndex((r) => r.imageId === ref.imageId) === i)
      .slice(0, limit);
  }
  return authored.slice(0, limit);
}

/** Style images fill spare slots after identities; never displace a character or set. */
export function musicVideoStyleReferenceCapacity(mode, localModel, modelId = null) {
  return musicVideoReferenceCapacity(mode, { modelId, localModel });
}

export const musicVideoStyleBasis = (project) => JSON.stringify(project?.styleReferences || []);

export function musicVideoStylePrompt(project, referenceCount = 0) {
  const refs = project?.styleReferences || [];
  if (!refs.length) return '';
  const treatment = project?.treatment;
  const look = treatment?.styleReferencesBasis === musicVideoStyleBasis(project) && treatment?.styleLook
    ? treatment.styleLook : refs.map((r) => r.caption?.trim()).filter(Boolean).join('; ').slice(0, 1000);
  return `${referenceCount ? `The last ${referenceCount} reference images supply style, after the identity references. ` : ''}Moodboard style only (palette, lighting, lens language and grain; never copy its subjects, locations or poses)${look ? `: ${look}` : ''}`;
}

export function musicVideoStyleImages(project, identityImages, capacity) {
  const seen = new Set(identityImages);
  const available = Math.max(0, capacity - identityImages.length);
  return (project?.styleReferences || []).filter((ref) => {
    if (!ref?.imageId || seen.has(ref.imageId)) return false;
    seen.add(ref.imageId);
    return true;
  }).slice(0, available).map((r) => r.imageId);
}

/** An explicitly selected greybox keeps a slot ahead of all other set plates. */
export function musicVideoConditioningReferences(project, scene, castMedia = null, greybox = null, { limit = MUSIC_VIDEO_MAX_REFERENCE_CHOICES, panel = null } = {}) {
  const references = baseConditioningReferences(project, scene, castMedia, limit, panel);
  // The chosen camera replaces the section's generic set plate, which shows the place from another side.
  const leading = isMusicVideoSetOmitted(scene) ? [] : musicVideoGreyboxReferences(greybox);
  const leadingIds = new Set(leading.map((r) => r.imageId));
  const ordered = leading.length
    ? [...leading, ...references.filter((r) => !leadingIds.has(r.imageId) && !r.id?.startsWith('mvr-cs-set-') && !(r.catalogSubjectId && r.role === 'set'))]
    : references;
  const current = ordered.filter((ref) => !isLegacyCatalogReference(project, ref) && isActiveMusicVideoReference(project, ref) && isIncludedShotReference(project, scene, ref));
  const panelArtRef = !Array.isArray(scene?.frameReferenceIds) && current.find((ref) => ref.panelArt);
  const ids = musicVideoLimitReferenceFiles(current.map((ref) => ref.imageId), limit, {
    panelImageId: panelArtRef?.imageId, protectedCount: leading.length,
  });
  const remaining = [...current];
  return ids.map((id) => remaining.splice(remaining.findIndex((ref) => ref.imageId === id), 1)[0]);
}

/**
 * A clip can choose its own ordered references. Legacy/Auto retains the cast
 * references previously derived from the frame selection; an explicit empty
 * list means no extra images. The selected source frame is not repeated.
 */
export function musicVideoClipConditioningReferences(project, scene, castMedia = null, { limit = MUSIC_VIDEO_CLIP_REFERENCE_REQUEST_LIMIT } = {}) {
  const explicit = Array.isArray(scene?.clipReferenceIds);
  const source = explicit ? { ...scene, frameReferenceIds: scene.clipReferenceIds } : scene;
  return musicVideoConditioningReferences(project, source, castMedia, null, { limit: MUSIC_VIDEO_CLIP_REFERENCE_REQUEST_LIMIT })
    .filter((ref) => !ref.panelArt && !ref.greybox && ref.imageId !== scene?.referenceImageId
      && (explicit || ref.role === 'character' || ref.role === 'subject'))
    .filter((ref, index, refs) => refs.findIndex((other) => other.imageId === ref.imageId) === index)
    .slice(0, Math.max(0, limit));
}

/** References that may be selected independently for a clip. */
export function musicVideoClipReferenceChoices(project, scene, castMedia = null) {
  return [...musicVideoResearchReferences(scene), ...musicVideoCameoReferences(project, scene), ...musicVideoCastGuideReferences(project, scene, castMedia), ...musicVideoReferenceChoices(project), ...musicVideoLinkedCastReferences(project, castMedia)]
    .filter((ref) => !isLegacyCatalogReference(project, ref));
}

/** Keep an automatic storyboard panel in a spare slot after a leading frame or greybox. */
export function musicVideoLimitReferenceFiles(files, limit, { panelImageId = null, protectedCount = 0 } = {}) {
  const selected = files.slice(0, limit);
  if (panelImageId && limit > protectedCount && files.includes(panelImageId) && !selected.includes(panelImageId)) {
    selected[selected.length - 1] = panelImageId;
  }
  return selected;
}

/** A frame being edited leads; the chosen shot references fill the remaining slots. */
export function musicVideoFrameReferenceFiles(leadImageId, references, limit = MUSIC_VIDEO_MAX_REFERENCE_CHOICES, { reservePanel = false } = {}) {
  const files = [...(leadImageId ? [leadImageId] : []), ...references.map((ref) => ref.imageId).filter((id) => id !== leadImageId)];
  const panelImageId = reservePanel ? references.find((ref) => ref.panelArt)?.imageId : null;
  const protectedCount = (leadImageId ? 1 : 0) + references.filter((ref) => ref.greybox && ref.imageId !== leadImageId).length;
  return musicVideoLimitReferenceFiles(files, limit, { panelImageId, protectedCount });
}
