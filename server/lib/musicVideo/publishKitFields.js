/**
 * Which publishing kit fields are written work that outlives the render they were made from.
 *
 * Shared by the Music Video bundle and by carrying a Film or Timeline release to its next render.
 * Posts, encodes, chapters, captions and kit frames are rebuilt from the final render.
 * `buildOptions` is the director's layout, frame text, crop position and loudness for the next build.
 */
export const KEPT_KIT_FIELDS = new Set(['copy', 'draftedTags', 'draftOptions', 'links', 'notes', 'flyer', 'postOptions', 'skippedTargets', 'crossLinks', 'copyDraftedAt', 'copyEditedAt', 'buildOptions']);

/** The composed cover and how it was lettered. Its source image and generated candidates are separate. */
export const KEPT_COVER_FIELDS = ['filename', 'title', 'tag', 'focusX', 'lettering', 'design', 'imagePrompt', 'rationale', 'direction', 'designedAt', 'composedAt'];

/** What a made YouTube thumbnail (or a test variant) is, besides the image it was made from. */
export const THUMBNAIL_MADE_FIELDS = ['filename', 'title', 'focusX', 'focusY', 'lettering', 'composedAt'];
