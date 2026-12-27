/** Bounded title drafts for cover art and YouTube thumbnails, shared by UI and server. */

import { clampToCharLimit } from '../textUtils.js';

export const ARTWORK_TITLE_MAX = 60;

// Release/render names may be much longer. The default lettering is a separate,
// editable title, not a mutation of the source or publish metadata.
export const defaultArtworkTitle = (value) => clampToCharLimit(value, ARTWORK_TITLE_MAX);
