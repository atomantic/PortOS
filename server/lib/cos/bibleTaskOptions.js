/**
 * What the two scheduled universe bible tasks can be set to; the metadata sanitizer, their handlers and the schedule card read it.
 */

/** What `universe-bible-describe` fills: every canon kind, or one. */
export const BIBLE_DESCRIBE_SCOPES = Object.freeze(['all', 'characters', 'places', 'objects']);
/** What `universe-bible-images` renders. */
export const BIBLE_IMAGE_SCOPES = Object.freeze(['all', 'variations', 'sheets', 'canon']);
export const BIBLE_DESCRIBE_DEPTHS = Object.freeze(['core', 'full']);
/** Entries per run. One run works on one universe. */
export const BIBLE_ENTRY_BOUNDS = Object.freeze({ min: 1, max: 50, default: 10 });
