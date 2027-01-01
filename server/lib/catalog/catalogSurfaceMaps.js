/**
 * Catalog 3D references (#25639): matching views and their surface maps.
 *
 * A cast member, object or environment can mark up to one reference image per
 * view slot (front, side, back) in `library.view`, plus one reference sheet that
 * shows several views at once (slot `sheet`; chosen, never made here). Environments may also give a
 * view the camera height and field of view it was shot with. Each view can hold
 * any number of candidate surface maps: reference media with role `map:<type>`
 * whose `library.derivedFrom` names the view image and whose `library.map`
 * records which model made it and whether it passed its format check (a cheap
 * plausibility check, not proof of outline registration). Separate registration
 * evidence is optional and bound to the source. Review retains every candidate;
 * modeling excludes definite mismatches and rejected candidates. A person can
 * choose a mismatched or uncertain map anyway; that override is bound to the
 * exact source and verdict they saw and lapses when either changes.
 *
 * The record's measured size lives in its payload as `dimensions` (meters), and
 * a finished 3D model is `kind: 'model'` media whose `library.builtFrom` names
 * the view images it was built from.
 *
 * Staleness is derived, never stored: a map or model whose source image is no
 * longer the image in that view slot is out of date. Pure: no I/O.
 */

// Slots a view image can be made for, turned from the front view.
export const VIEW_SLOTS = Object.freeze(['front', 'side', 'back']);
// Every reference slot: the turned views and one multi-view reference sheet.
export const REFERENCE_SHEET_SLOT = 'sheet';
export const REFERENCE_SLOTS = Object.freeze([...VIEW_SLOTS, REFERENCE_SHEET_SLOT]);
export const REFERENCE_SLOT_LABELS = Object.freeze({ front: 'front view', side: 'side view', back: 'back view', sheet: 'reference sheet' });
export const SURFACE_MAP_TYPES = Object.freeze(['depth', 'normals', 'mask']);
const MAP_ROLE_PREFIX = 'map:';
// The pseudo image mode for an on-machine estimate (depth only).
export const LOCAL_SURFACE_MAP_MODE = 'local-depth';
// Pseudo modes for maps computed on this machine from pixels the record already has: no model runs.
export const LOCAL_NORMALS_MODE = 'local-normals';
export const LOCAL_MASK_MODE = 'local-mask';
export const LOCAL_DERIVED_MAPS = Object.freeze({
  [LOCAL_NORMALS_MODE]: Object.freeze({
    type: 'normals', name: 'Screen-space normals from relative depth',
    advisory: 'Advisory screen-space normals, estimated from the slope of a relative depth map. They are not measured geometry or a tangent-space UV texture.',
  }),
  [LOCAL_MASK_MODE]: Object.freeze({
    type: 'mask', name: 'Mask from the source outline',
    advisory: 'Cut from the source image\'s own outline, so it aligns by construction. On a plain background, parts of the subject that match its color can be missing.',
  }),
});
/** What a locally derived map can and cannot show, from `library.map.source`, or null for any other map. */
export const surfaceMapAdvisory = (source) => (Object.hasOwn(LOCAL_DERIVED_MAPS, source?.mode ?? '') ? LOCAL_DERIVED_MAPS[source.mode].advisory : null);

// An edited view is filed as an unassigned candidate until explicitly accepted.
export const viewEditRole = (slot) => `view-edit:${slot}`;
export const mapRole = (type) => `${MAP_ROLE_PREFIX}${type}`;
export const isMapRole = (role) => typeof role === 'string' && role.startsWith(MAP_ROLE_PREFIX);
export const mapTypeOfRole = (role) => {
  const type = isMapRole(role) ? role.slice(MAP_ROLE_PREFIX.length) : null;
  return SURFACE_MAP_TYPES.includes(type) ? type : null;
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const cleanStr = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const inRange = (v, min, max) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined);

export const VIEW_CAMERA_LIMITS = Object.freeze({ cameraHeightM: [0, 1000], fovDeg: [1, 179] });

/** `library.view`: `{ slot, cameraHeightM?, fovDeg? }`, or undefined. */
export function normalizeView(value) {
  if (!isObj(value) || !REFERENCE_SLOTS.includes(value.slot)) return undefined;
  const out = { slot: value.slot };
  const cameraHeightM = inRange(value.cameraHeightM, ...VIEW_CAMERA_LIMITS.cameraHeightM);
  if (cameraHeightM !== undefined) out.cameraHeightM = cameraHeightM;
  const fovDeg = inRange(value.fovDeg, ...VIEW_CAMERA_LIMITS.fovDeg);
  if (fovDeg !== undefined) out.fovDeg = fovDeg;
  return out;
}

// Payload `dimensions`: the subject's measured bounding box in meters.
export const DIMENSION_KEYS = Object.freeze(['heightM', 'widthM', 'depthM']);
export const DIMENSION_LABELS = Object.freeze({ heightM: 'Height', widthM: 'Width', depthM: 'Depth' });
export const DIMENSION_MAX_M = 100000;

/** `{ heightM?, widthM?, depthM? }` with positive meters, or undefined when none is set. */
export function normalizeDimensions(value) {
  if (!isObj(value)) return undefined;
  const out = {};
  for (const key of DIMENSION_KEYS) {
    const n = value[key];
    if (typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= DIMENSION_MAX_M) out[key] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

/** `library.builtFrom` on a model: the view image per slot it was built from, or undefined. */
export function normalizeBuiltFrom(value) {
  if (!isObj(value)) return undefined;
  const out = {};
  for (const slot of REFERENCE_SLOTS) {
    const key = cleanStr(value[slot], 300);
    if (key) out[slot] = key;
  }
  return Object.keys(out).length ? out : undefined;
}

const MAX_CHECK_REASONS = 6;
const REGISTRATION_STATUSES = Object.freeze(['aligned', 'mismatch', 'uncertain']);
// Verdicts a person can choose to use a map in spite of.
export const OVERRIDABLE_REGISTRATIONS = Object.freeze(['mismatch', 'uncertain']);

// Outline boxes are [left, right, top, bottom] fractions of each full frame.
function normalizeEvidence(value) {
  const box = (v) => (Array.isArray(v) && v.length === 4 && v.every((n) => inRange(n, 0, 1) !== undefined) ? v : null);
  const overlap = inRange(value?.overlap, 0, 1);
  const source = box(value?.source);
  const map = box(value?.map);
  return overlap !== undefined && source && map ? { overlap, source, map } : null;
}

const overrideMatches = (override, registration) => OVERRIDABLE_REGISTRATIONS.includes(override?.status)
  && ['status', 'sourceKey', 'method'].every((key) => override[key] === registration?.[key]);

/** `library.map`: map type, source/model, optional format and registration verdicts, and a person's override of that verdict. */
export function normalizeMapInfo(value) {
  if (!isObj(value) || !SURFACE_MAP_TYPES.includes(value.type)) return undefined;
  const out = { type: value.type };
  const mode = cleanStr(value.source?.mode, 40);
  if (mode) {
    out.source = { mode };
    const model = cleanStr(value.source?.model, 200);
    if (model) out.source.model = model;
    // The depth map local normals came from, with its alignment verdict when they were made.
    const depthKey = cleanStr(value.source.depth?.mediaKey, 512);
    if (depthKey) {
      const { registration, overridden } = value.source.depth;
      out.source.depth = { mediaKey: depthKey, registration: REGISTRATION_STATUSES.includes(registration) ? registration : 'unchecked',
        ...(overridden === true && { overridden }) };
    }
  }
  if (isObj(value.check) && typeof value.check.ok === 'boolean') {
    const reasons = Array.isArray(value.check.reasons)
      ? value.check.reasons.map((r) => cleanStr(r, 300)).filter(Boolean).slice(0, MAX_CHECK_REASONS) : [];
    out.check = { ok: value.check.ok, reasons };
  }
  const registration = value.registration;
  if (isObj(registration) && REGISTRATION_STATUSES.includes(registration.status)) {
    const sourceKey = cleanStr(registration.sourceKey, 512);
    const method = cleanStr(registration.method, 100);
    if (sourceKey && method) out.registration = { status: registration.status, sourceKey, method,
      reasons: Array.isArray(registration.reasons)
        ? registration.reasons.map((r) => cleanStr(r, 300)).filter(Boolean).slice(0, MAX_CHECK_REASONS) : [] };
    const evidence = normalizeEvidence(registration.evidence);
    if (out.registration && evidence) out.registration.evidence = evidence;
  }
  // Every write passes here, so a new verdict or source drops the choice made about the old one.
  if (overrideMatches(value.override, out.registration)) {
    const { status, sourceKey, method } = out.registration;
    const at = cleanStr(value.override.at, 40);
    out.override = { status, sourceKey, method, ...(at && { at }) };
  }
  return out;
}

const live = (media) => (Array.isArray(media) ? media : []).filter((m) => m && !m.deleted);
const isViewImage = (m) => (m.kind === 'portrait' || m.kind === 'reference') && !isMapRole(m.role);

/** The image in each reference slot: `{ front, side, back, sheet }`, each a media row or null. */
export function viewImages(media) {
  const out = Object.fromEntries(REFERENCE_SLOTS.map((slot) => [slot, null]));
  for (const m of live(media)) {
    const slot = m.library?.view?.slot;
    if (slot && isViewImage(m) && !out[slot]) out[slot] = m;
  }
  return out;
}

// Show the picture the catalog will use to draw the front view.
export function frontViewSource(media, views = viewImages(media)) {
  const images = live(media).filter(isViewImage);
  return images.find((m) => m.kind === 'portrait') || views.sheet || views.front || images[0] || null;
}

/** A verdict belongs only to the exact source lineage checked. */
export function surfaceMapRegistrationStatus(media) {
  const registration = media?.library?.map?.registration;
  return registration?.sourceKey && registration.sourceKey === media.library?.derivedFrom?.mediaKey
    && REGISTRATION_STATUSES.includes(registration.status) ? registration.status : 'unchecked';
}

/** Whether a person chose to use this map in spite of the verdict it has now, for the source it has now. */
export function hasSurfaceMapOverride(media) {
  return surfaceMapRegistrationStatus(media) !== 'unchecked'
    && overrideMatches(media.library.map.override, media.library.map.registration);
}

/** The alignment verdict as disclosed to a modeling agent, naming an override. */
export const surfaceMapRegistrationLabel = (media) => surfaceMapRegistrationStatus(media)
  + (hasSurfaceMapOverride(media) ? ', used by the person\'s explicit choice in spite of that verdict' : '');

/** Reject rejected maps, and definite mismatches nobody chose to use; unchecked/uncertain maps are advisory only. */
export function isGeometryMapCandidate(media) {
  return media?.library?.map?.check?.ok !== false
    && !['bad', 'rejected'].includes(media?.library?.review?.status)
    && (surfaceMapRegistrationStatus(media) !== 'mismatch' || hasSurfaceMapOverride(media));
}

// A usable map the person chose comes first, or a stage that takes one map per type would ignore the choice.
const candidateRank = media => (isGeometryMapCandidate(media) ? (hasSurfaceMapOverride(media) ? 8 : 4) : 0)
  + (media.library?.map?.check?.ok === true ? 1 : 0)
  + (surfaceMapRegistrationStatus(media) === 'aligned' ? 2 : 0);

/** Candidate maps in review order: the person's choice, then usable and aligned first, never delete bad ones. */
export function mapCandidates(media, sourceKey, type) {
  return live(media)
    .filter((m) => mapTypeOfRole(m.role) === type && m.library?.derivedFrom?.mediaKey === sourceKey)
    .sort((a, b) => candidateRank(b) - candidateRank(a));
}

/** Maps whose source image is not in any view slot any more. */
export function staleMaps(media) {
  const current = new Set(Object.values(viewImages(media)).filter(Boolean).map((m) => m.mediaKey));
  return live(media).filter((m) => isMapRole(m.role) && !current.has(m.library?.derivedFrom?.mediaKey));
}

/** The record's finished 3D models (`kind: 'model'`), newest first as listed. */
export const modelMedia = (media) => live(media).filter((m) => m.kind === 'model');

/** A model built from view images that are no longer in their slots. A model with no `builtFrom` is never flagged. */
export function isModelStale(model, views) {
  const built = model?.library?.builtFrom;
  if (!isObj(built)) return false;
  return Object.entries(built).some(([slot, key]) => views?.[slot]?.mediaKey !== key);
}

// The instruction sent with the source image. Shown to the person as a prompt
// chip and in the compose preview, never added silently.
const FRAME_LOCK = 'Keep the full original image canvas, aspect ratio, composition and every subject pixel at the same normalized x/y coordinates. Preserve the original margins, pose, scale, perspective and all visible extremities. Do not zoom, crop, recenter, pad, stretch, recompose, rotate or redraw the subject. Convert the entire image in place, including background and every panel in a reference sheet.';

export const SURFACE_MAP_INSTRUCTIONS = Object.freeze({
  depth: FRAME_LOCK + ' Convert the attached image into a depth map with exactly the same framing and size. Grayscale only: nearer surfaces lighter, farther surfaces darker, shaded by distance alone. Leave out colour, surface pattern, printed detail, lighting and shadows, text and watermarks.',
  normals: FRAME_LOCK + ' Convert the attached image into a view-aligned surface normal map (screen-space shape guidance, not a UV texture) with exactly the same framing and size, in the standard RGB encoding where a surface facing the camera is light blue (#8080FF). Show surface shape only. Leave out colour, surface pattern, printed detail, lighting and shadows, text and watermarks.',
  mask: FRAME_LOCK + ' Convert the attached image into a cutout mask with exactly the same framing and size: the main subject solid pure white, everything else solid pure black, with crisp edges. No grey, text or watermarks.',
});

export const SURFACE_MAP_LABELS = Object.freeze({ depth: 'Depth map', normals: 'Normal map', mask: 'Cutout mask' });

// What turns which way for each view, per record type. A place's views are
// directions to look from one spot, so the back view looks the other way.
const VIEW_TURNS = Object.freeze({
  front: 'seen straight from the front',
  side: 'turned 90 degrees to show its left side in exact profile',
  back: 'turned 180 degrees to show its back',
});
const PLACE_TURNS = Object.freeze({
  front: 'seen straight on from the main viewpoint',
  side: 'seen from the same spot after the camera turns 90 degrees to the left',
  back: 'seen from the same spot after the camera turns 180 degrees, looking the opposite way',
});
const VIEW_SUBJECT = Object.freeze({
  character: 'Show the same character, whole and centered, standing naturally or in its natural resting pose. Preserve its anatomy, proportions, markings and any clothing.',
  object: 'Show the same object, whole and centered, at the same scale, with the same shape, materials and colors.',
});

/**
 * The instruction for one view image, edited from the record's source image
 * (the front view for side and back, the cover image for the front view).
 */
export function viewInstruction(recordType, slot, fromText = false) {
  if (!VIEW_SLOTS.includes(slot)) return '';
  if (recordType === 'place') {
    return `Show the same place ${PLACE_TURNS[slot]}, at eye height, with the same architecture, materials, lighting and time of day. No people, text or watermarks.`;
  }
  const subject = VIEW_SUBJECT[recordType] || VIEW_SUBJECT.object;
  const instruction = fromText ? 'Draw a reference view from the description:' : 'Redraw the attached image as a reference view:';
  return `${instruction} ${subject} The subject is ${VIEW_TURNS[slot]}, camera at mid height with no perspective tilt, on a plain light gray background with soft even light. Nothing else in the frame, and no text or watermarks.`;
}
