/** Shared control defaults and bounds; also checked at the encoder boundary. */
export const GIF_DEFAULTS = Object.freeze({ startSec: 0, durationSec: 3, width: 480, fps: 12 });
export const GIF_LIMITS = Object.freeze({
  startSec: [0, 86400], durationSec: [0.5, 8], width: [128, 720], fps: [4, 20],
});
