/** Photo sequence limits the editors and renders share. They live outside musicVideoImageEffects.js because composition documents carry a pinned copy of that module. */

/** The longest one photo can stay up, in frames. */
export const PHOTO_SEQUENCE_INTERVAL_MAX_FRAMES = 720;
/** One overlay per photo arrival is the exact stacking order; past this many in one rendered section the graph is refused rather than thinned. */
export const PHOTO_STACK_RENDER_LIMIT = 240;
