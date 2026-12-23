/**
 * The six reasons a rejected or bad take can carry, with the house rule each one suggests. Browser-safe.
 *
 * A reason is optional everywhere. `taste: true` marks the one that says what
 * the owner likes; the others are faults of the render and say nothing about it.
 */

/** A rule with this tag is left out of a shot where somebody sings or speaks. */
export const SILENT_TAG = 'silent';

export const TAKE_REASONS = Object.freeze([
  { id: 'extra-people', label: 'Extra people', rule: { text: 'Only the people named here are in the picture. Nobody else appears, not even in the background.', appliesTo: 'both' } },
  { id: 'wrong-face-or-outfit', label: 'Wrong face or outfit', rule: { text: 'Faces, hair and clothes stay exactly as in the reference pictures.', appliesTo: 'both' } },
  { id: 'wrong-direction', label: 'Wrong direction', rule: { text: 'Everyone faces and moves the way the shot says and keeps that direction.', appliesTo: 'both' } },
  { id: 'talking-mouth', label: 'Talking mouth', rule: { text: 'Nobody speaks. Mouths stay closed.', appliesTo: 'clip', tags: [SILENT_TAG] } },
  { id: 'wrong-era-or-look', label: 'Wrong era or look', taste: true, rule: { text: 'Every object, piece of clothing and building fits the era and look described here.', appliesTo: 'both' } },
  { id: 'broken-motion', label: 'Broken motion', rule: { text: 'Bodies and objects keep their shape and move the way they do in real life.', appliesTo: 'clip' } },
].map(Object.freeze));

const BY_ID = new Map(TAKE_REASONS.map((reason) => [reason.id, reason]));

export const takeReason = (id) => BY_ID.get(id) ?? null;

/** The known reasons in `value`, each once and in the order the chips show them. */
export const normalizeTakeReasons = (value) => (Array.isArray(value) ? TAKE_REASONS.filter(({ id }) => value.includes(id)).map(({ id }) => id) : []);
