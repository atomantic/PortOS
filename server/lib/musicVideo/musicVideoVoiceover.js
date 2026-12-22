/** Shared processing settings for the optional Music Video voiceover filter in preview and export. */

export const VOICEOVER_ENHANCE = Object.freeze({
  highpassHz: 85,
  thresholdDb: -24,
  ratio: 3,
  attackSec: 0.005,
  releaseSec: 0.12,
  makeupDb: 12,
});

export const voiceoverDbToGain = db => 10 ** (db / 20);
