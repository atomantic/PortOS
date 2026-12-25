/** DAW session limits shared by the server validators and the browser workstation, kept free of schema imports. */
import { MUSIC_CODE_MAX } from '../musicCodeLimits.js';

export const DAW_SAMPLE_RATE = 48000;
export const DAW_MAX_CLIPS_PER_LANE = 128;
export const DAW_MAX_SECONDS = 6 * 3600;
// A code lane holds any song the Code editor holds and may last as long as the session.
export const DAW_SYNTH_SOURCE_MAX = MUSIC_CODE_MAX;
export const DAW_BUNDLE_MAX_BYTES = 64 * 1024 * 1024;
export const DAW_AUTOMATION_MAX_POINTS = 4096;
export const DAW_SUPERCOLLIDER_SOURCE_MAX = MUSIC_CODE_MAX;
export const DAW_CODE_SOURCE_MAX = MUSIC_CODE_MAX;
