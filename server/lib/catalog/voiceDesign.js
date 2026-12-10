/** Shared length and identity constraints for local voice designs. */
import { BIBLE_LIMITS } from '../bibleLimits.js';

export const VOICE_DESIGN_LABEL_MAX = 120;
export const VOICE_DESIGN_DESCRIPTION_MAX = BIBLE_LIMITS.VOICE_CANON_DESCRIPTION_MAX;
export const VOICE_DESIGN_BRIEF_MAX = 2000;
export const VOICE_DESIGN_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
