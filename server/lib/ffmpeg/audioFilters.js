/** Shared FFmpeg time formatting, audio normalization and playback-rate filters. */

/** ffmpeg-safe number formatting (six decimals, no exponent). */
export const fmtSec = (n) => String(Math.round(Number(n) * 1e6) / 1e6);

// Every audio branch entering a mix/concat must present identical link parameters.
export const AUDIO_NORM = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';

// Staying within 0.5–2 per stage avoids atempo's sample-skipping path above 2x.
export function atempoChain(rate) {
  const stages = [];
  let left = rate;
  while (left > 2) { stages.push(2); left /= 2; }
  while (left < 0.5) { stages.push(0.5); left /= 0.5; }
  if (Math.abs(left - 1) > 1e-6) stages.push(left);
  return stages.map((stage) => `atempo=${fmtSec(stage)}`).join(',');
}
