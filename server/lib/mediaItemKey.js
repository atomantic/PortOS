/**
 * Shared `<kind>:<ref>` key vocabulary for media items.
 *
 * Both mediaCollections.js and mediaAnnotations.js identify generated media
 * by `{ kind: 'image'|'video', ref: <filename|videoId> }` and serialize that
 * to the API surface as `"<kind>:<ref>"`. This module centralizes the rules
 * so the two services can't diverge on what counts as a valid kind, the
 * maximum ref length, or how `:` is rejected inside refs.
 */

export const ITEM_KINDS = Object.freeze(['image', 'video']);
export const ITEM_KIND = new Set(ITEM_KINDS);
export const IMAGE_REF_KIND = 'image-ref';
export const MEDIA_ANNOTATION_KINDS = Object.freeze([...ITEM_KINDS, IMAGE_REF_KIND]);
export const IMAGE_ANNOTATION_KINDS = Object.freeze([ITEM_KINDS[0]]);
export const VIDEO_ANNOTATION_KINDS = Object.freeze([ITEM_KINDS[1]]);
export const IMAGE_AND_REF_ANNOTATION_KINDS = Object.freeze([ITEM_KINDS[0], IMAGE_REF_KIND]);
export const REF_MAX_LENGTH = 256;
export const MEDIA_COLLECTION_ITEMS_MAX = 5000;
// Most items one bulk add or remove request may name.
export const MEDIA_COLLECTION_BULK_MAX = 1000;

export const itemKey = (it) => `${it.kind}:${it.ref}`;

// Split `<kind>:<ref>` on the first `:` and validate both halves. Returns
// `{ kind, ref }` on success, `null` on any rejection. A ref containing `:`
// would be unambiguously persisted but ambiguously addressable via the REST
// surface (DELETE /:key, coverKey lookups), so we reject it here.
const parseKeyOf = (kinds) => (key) => {
  if (typeof key !== 'string') return null;
  const idx = key.indexOf(':');
  if (idx <= 0) return null;
  const kind = key.slice(0, idx);
  const ref = key.slice(idx + 1);
  if (!kinds.has(kind)) return null;
  if (!ref || ref.length > REF_MAX_LENGTH) return null;
  if (ref.includes(':')) return null;
  return { kind, ref };
};

export const parseKey = parseKeyOf(ITEM_KIND);
export const isValidKey = (key) => parseKey(key) !== null;

// Annotations (star/rating/note) also cover files under /data/image-refs —
// reference sheets and upload-only references with no gallery record — as
// `image-ref:<file>`, and the other creative outputs an agent makes for review
// (CREATIVE_ANNOTATION_KINDS). Collections and mood boards keep the narrower `isValidKey`.
export const CREATIVE_ANNOTATION_KINDS = Object.freeze({
  // A music library track (the song as a whole): `track:<trackId>`.
  track: 'track',
  // A DAW project (arrangement session): `daw-project:<sessionId>`.
  dawProject: 'daw-project',
  // One generated HTML page: `html-page:<runId>~<pageIndex>~<generation>` (see htmlPageAnnotationRef).
  htmlPage: 'html-page',
  // One Code Animation generation: `code-animation:<jobId>`.
  codeAnimation: 'code-animation',
  // A Code Animation production (a film or a source package): `code-animation-production:<projectId>`.
  production: 'code-animation-production',
  // A sprite and its animations: `sprite:<spriteId>`.
  sprite: 'sprite',
  // A Story Builder story: `story-session:<sessionId>`.
  storySession: 'story-session',
  // One saved draft of a Writers Room work: `writers-room-draft:<workId>~<draftId>`.
  writersRoomDraft: 'writers-room-draft',
});
// Joins the two ids of a compound ref. Neither id format allows it, and `:` is reserved.
export const ANNOTATION_REF_SEPARATOR = '~';
/**
 * Ref of one generated HTML page. A retry regenerates a failed page in the same
 * run slot, so the slot alone does not name the output: the generation (its
 * `finishedAt`, in base-36 ms) keeps a rating on the old page off the new one.
 * A page with no valid `finishedAt` falls back to the bare slot.
 */
export function htmlPageAnnotationRef(runId, index, page) {
  const at = Date.parse(page?.finishedAt ?? '');
  const slot = `${runId}${ANNOTATION_REF_SEPARATOR}${index}`;
  return Number.isFinite(at) ? `${slot}${ANNOTATION_REF_SEPARATOR}${at.toString(36)}` : slot;
}
export const ANNOTATION_KINDS = [...MEDIA_ANNOTATION_KINDS, ...Object.values(CREATIVE_ANNOTATION_KINDS)];
const ANNOTATION_KIND = new Set(ANNOTATION_KINDS);

const parseAnnotationKey = parseKeyOf(ANNOTATION_KIND);
export const isValidAnnotationKey = (key) => parseAnnotationKey(key) !== null;

/**
 * True when an item resolves to a display image: an explicit `imageUrl`, a pinned
 * `image:<file>` key, or a `video:<file>` key whose derived thumbnail has a name.
 * Mirrors `moodBoardItemSrc` in client/src/lib/moodBoardItemSrc.js — the card
 * filters the previews it receives with that function, so the two must agree.
 */
export function hasItemDisplaySource(item) {
  if (item?.imageUrl) return true;
  const key = typeof item?.mediaKey === 'string' ? item.mediaKey : '';
  if (key.startsWith('image:')) return true;
  return item?.type === 'video' && key.startsWith('video:') && key.slice('video:'.length).replace(/\.[a-z0-9]+$/i, '') !== '';
}
