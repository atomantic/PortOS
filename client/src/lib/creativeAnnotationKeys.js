/**
 * Annotation keys (`<kind>:<ref>`) for the creative outputs rated outside the media gallery.
 *
 * Ratings and notes on them share the media annotation store, so they sync
 * between the user's machines and feed taste evidence like images do.
 */
import { ANNOTATION_REF_SEPARATOR as SEP, CREATIVE_ANNOTATION_KINDS as K, htmlPageAnnotationRef } from '../../../server/lib/mediaItemKey.js';

export { CREATIVE_ANNOTATION_KINDS } from '../../../server/lib/mediaItemKey.js';

export const trackAnnotationKey = (trackId) => `${K.track}:${trackId}`;
export const dawProjectAnnotationKey = (sessionId) => `${K.dawProject}:${sessionId}`;
/** `index` is the page's 0-based position in its run; `page` names the generation in that slot. */
export const htmlPageAnnotationKey = (runId, index, page) => `${K.htmlPage}:${htmlPageAnnotationRef(runId, index, page)}`;
export const codeAnimationAnnotationKey = (jobId) => `${K.codeAnimation}:${jobId}`;
export const productionAnnotationKey = (projectId) => `${K.production}:${projectId}`;
export const spriteAnnotationKey = (spriteId) => `${K.sprite}:${spriteId}`;
export const storySessionAnnotationKey = (sessionId) => `${K.storySession}:${sessionId}`;
export const writersRoomDraftAnnotationKey = (workId, draftId) => `${K.writersRoomDraft}:${workId}${SEP}${draftId}`;
