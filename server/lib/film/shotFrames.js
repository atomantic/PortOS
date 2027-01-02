/**
 * A Film shot's own render inputs: the reference images picked for its stills and its clips, and the end frame its
 * clips move to.
 *
 * They are kept in the shot's finishing entry and shared by the save schema, both batches and the shot editor.
 */

/** Saved picks per list. A renderer that takes fewer sends the first ones and the preview names the rest. */
export const FILM_SHOT_REFERENCE_LIMIT = 16;
export const FILM_REFERENCE_NAME_MAX = 200;
/** A picture file by name, in the gallery or the reference store. */
export const FILM_PICTURE_FILE = /^[\w-][\w.-]*\.(png|webp|jpe?g)$/i;
export const FILM_REFERENCE_ROLES = Object.freeze(['character', 'set', 'prop']);

/** Valid picks in order, each file once. Undefined when `list` is not a list, which reads as Automatic. */
export function cleanShotReferences(list) {
  if (!Array.isArray(list)) return undefined;
  const picks = new Map();
  for (const item of list) {
    if (typeof item?.filename !== 'string' || !FILM_PICTURE_FILE.test(item.filename) || picks.has(item.filename)) continue;
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, FILM_REFERENCE_NAME_MAX) : '';
    picks.set(item.filename, { filename: item.filename, name: name || item.filename, ...(FILM_REFERENCE_ROLES.includes(item.role) ? { role: item.role } : {}) });
  }
  return [...picks.values()].slice(0, FILM_SHOT_REFERENCE_LIMIT);
}

/** The still take a clip of this shot ends on, or null when none is chosen or the chosen one was removed or rejected. */
export const shotEndFrame = (shot, saved) => (saved?.endFrame
  ? shot?.takes?.find((take) => !take.video && take.filename === saved.endFrame && take.review !== 'rejected') ?? null : null);

/** Why a clip that starts on a 3D rehearsal still cannot use "End frame from next shot" or "Trade start and end". */
export const FILM_LAYOUT_JOIN_REFUSAL = 'A 3D layout cannot be traded or joined. Choose a still first.';
