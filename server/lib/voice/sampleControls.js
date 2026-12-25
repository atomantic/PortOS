// Voice Studio's shared PCM format, sample bounds and editable processing ranges.

export const SAMPLE_RATE = 48000;
export const MAX_SAMPLE_SECONDS = 120;
export const MAX_SAMPLE_FRAMES = SAMPLE_RATE * MAX_SAMPLE_SECONDS;
export const MIN_SAMPLE_FRAMES = SAMPLE_RATE / 10;
export const MAX_SAMPLE_OUTPUTS = 48;

export const SAMPLE_CONTROLS = {
  pitch: { min: -12, max: 12, step: 0.1, unit: 'st' },
  formant: { min: -6, max: 6, step: 0.1, unit: 'st' },
  pace: { min: 0.6, max: 1.6, step: 0.01, unit: '×', initial: 1 },
  warmth: { min: -12, max: 12, step: 0.5, unit: 'dB' },
  presence: { min: -12, max: 12, step: 0.5, unit: 'dB' },
  air: { min: -12, max: 12, step: 0.5, unit: 'dB' },
  lowCut: { min: 0, max: 200, step: 5, unit: 'Hz' },
  deEss: { min: 0, max: 100, step: 1, unit: '%' },
  drive: { min: 0, max: 100, step: 1, unit: '%' },
  compression: { min: 0, max: 100, step: 1, unit: '%' },
  gain: { min: -18, max: 18, step: 0.5, unit: 'dB' },
};
export const NEUTRAL_VOICE = Object.fromEntries(Object.entries(SAMPLE_CONTROLS).map(([key, range]) => [key, range.initial ?? 0]));
