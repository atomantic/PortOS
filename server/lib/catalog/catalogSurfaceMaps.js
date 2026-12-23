/**
 * Catalog 3D references (#25639): matching views and their surface maps.
 *
 * A cast member, object or environment can mark up to one reference image per
 * view slot (front, side, back) in `library.view`. Environments may also give a
 * view the camera height and field of view it was shot with. Each view can hold
 * any number of candidate surface maps: reference media with role `map:<type>`
 * whose `library.derivedFrom` names the view image and whose `library.map`
 * records which model made it and whether it passed its alignment check. The
 * modeling stage sees every candidate and picks the best.
 *
 * Staleness is derived, never stored: a map whose source image is no longer the
 * image in that view slot is out of date. Pure: no I/O.
 */

export const VIEW_SLOTS = Object.freeze(['front', 'side', 'back']);
export const SURFACE_MAP_TYPES = Object.freeze(['depth', 'normals', 'mask']);
export const MAP_ROLE_PREFIX = 'map:';
// The pseudo image mode for an on-machine estimate (depth only).
export const LOCAL_SURFACE_MAP_MODE = 'local-depth';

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
  if (!isObj(value) || !VIEW_SLOTS.includes(value.slot)) return undefined;
  const out = { slot: value.slot };
  const cameraHeightM = inRange(value.cameraHeightM, ...VIEW_CAMERA_LIMITS.cameraHeightM);
  if (cameraHeightM !== undefined) out.cameraHeightM = cameraHeightM;
  const fovDeg = inRange(value.fovDeg, ...VIEW_CAMERA_LIMITS.fovDeg);
  if (fovDeg !== undefined) out.fovDeg = fovDeg;
  return out;
}

const MAX_CHECK_REASONS = 6;

/** `library.map`: `{ type, source: { mode, model? }, check?: { ok, reasons } }`, or undefined. */
export function normalizeMapInfo(value) {
  if (!isObj(value) || !SURFACE_MAP_TYPES.includes(value.type)) return undefined;
  const out = { type: value.type };
  const mode = cleanStr(value.source?.mode, 40);
  if (mode) {
    out.source = { mode };
    const model = cleanStr(value.source?.model, 200);
    if (model) out.source.model = model;
  }
  if (isObj(value.check) && typeof value.check.ok === 'boolean') {
    const reasons = Array.isArray(value.check.reasons)
      ? value.check.reasons.map((r) => cleanStr(r, 300)).filter(Boolean).slice(0, MAX_CHECK_REASONS) : [];
    out.check = { ok: value.check.ok, reasons };
  }
  return out;
}

const live = (media) => (Array.isArray(media) ? media : []).filter((m) => m && !m.deleted);
const isViewImage = (m) => (m.kind === 'portrait' || m.kind === 'reference') && !isMapRole(m.role);

/** The image in each view slot: `{ front, side, back }`, each a media row or null. */
export function viewImages(media) {
  const out = Object.fromEntries(VIEW_SLOTS.map((slot) => [slot, null]));
  for (const m of live(media)) {
    const slot = m.library?.view?.slot;
    if (slot && isViewImage(m) && !out[slot]) out[slot] = m;
  }
  return out;
}

/** Candidate maps of `type` made from the image `sourceKey`, passing ones first. */
export function mapCandidates(media, sourceKey, type) {
  return live(media)
    .filter((m) => mapTypeOfRole(m.role) === type && m.library?.derivedFrom?.mediaKey === sourceKey)
    .sort((a, b) => Number(b.library?.map?.check?.ok === true) - Number(a.library?.map?.check?.ok === true));
}

/** Maps whose source image is not in any view slot any more. */
export function staleMaps(media) {
  const current = new Set(Object.values(viewImages(media)).filter(Boolean).map((m) => m.mediaKey));
  return live(media).filter((m) => isMapRole(m.role) && !current.has(m.library?.derivedFrom?.mediaKey));
}

// The instruction sent with the source image. Shown to the person as a prompt
// chip and in the compose preview, never added silently.
export const SURFACE_MAP_INSTRUCTIONS = Object.freeze({
  depth: 'Convert the attached image into a depth map with exactly the same framing and size. Grayscale only: nearer surfaces lighter, farther surfaces darker, shaded by distance alone. Leave out colour, surface pattern, printed detail, lighting and shadows, text and watermarks.',
  normals: 'Convert the attached image into a tangent-space surface normal map with exactly the same framing and size, in the standard RGB encoding where a surface facing the camera is light blue (#8080FF). Show surface shape only. Leave out colour, surface pattern, printed detail, lighting and shadows, text and watermarks.',
  mask: 'Convert the attached image into a cutout mask with exactly the same framing and size: the main subject solid pure white, everything else solid pure black, with crisp edges. No grey, text or watermarks.',
});

export const SURFACE_MAP_LABELS = Object.freeze({ depth: 'Depth map', normals: 'Normal map', mask: 'Cutout mask' });
