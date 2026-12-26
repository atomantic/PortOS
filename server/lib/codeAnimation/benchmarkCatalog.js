/** Code Animation benchmark ids and lengths shared by the pickers, validators and story briefs. */

export const CODE_ANIMATION_FIXED_BENCHMARK_ID = 'story-baseline-v5';
export const CODE_ANIMATION_VARIATIONS_ID = 'story-last-resort-variations-v4';
export const CODE_ANIMATION_BENCHMARK_DURATIONS = Object.freeze([30, 60, 90, 150]);

export const CODE_ANIMATION_BEAT_VIDEO = Object.freeze({
  id: 'story-beat-video-v2',
  label: 'Beat-aware music video',
  durations: Object.freeze(Array.from({ length: 90 - 45 + 1 }, (_, index) => 45 + index)),
  defaultDurationSec: 75,
});
