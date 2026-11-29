/**
 * Weight pins for the shipped LTX-2.5 MLX Q8 model (`ltx25_mlx_q8`), current and retired.
 *
 * Shared by the catalog, its disclosure and speed-profile decorators, the
 * load-time registry upgrade and migration 455. Keep this module pure: a
 * migration importing mediaModels.js would seed the live registry.
 *
 * #20707 moved the model from a one-off community quantization to the runtime
 * author's own conversion, so the weights and the upstream ltx-2-mlx runtime
 * (server/services/videoGen/runtimes.js) come from the same project. The model
 * id is unchanged so existing projects, history and settings keep resolving.
 */

export const LTX25_MLX_Q8_ID = 'ltx25_mlx_q8';

// dgrauet/ltx-2.5-mlx-q8 — int8 (group 64) conversion of Lightricks/LTX-2.5 by
// the dgrauet/ltx-2-mlx author. Gated on Hugging Face (auto-approved once the
// LTX-2 community license is accepted), so a download needs a saved HF token.
// Text encoder ships flat (`text_encoder.safetensors` + `_config.json`), VAEs
// as `vae_{encoder,decoder}_conv`, and the distilled adapter as
// `ltx-2.5-22b-distilled-lora-450-bf16.safetensors` — the layout the pinned
// upstream runtime reads.
export const LTX25_MLX_Q8_WEIGHTS = Object.freeze({
  repo: 'dgrauet/ltx-2.5-mlx-q8',
  revision: '746ca9aacb697d2c739f544d68b584214dedcc75',
  name: 'LTX-2.5 MLX Q8 (~75 GB, Apple Silicon)',
  // Hugging Face file sizes for the pinned snapshot, summed (decimal GB).
  estimatedDownloadGb: 74.7,
  distilledLora: 'ltx-2.5-22b-distilled-lora-450-bf16.safetensors',
});

// The shipped Fast speed profile's description. The pinned upstream runtime
// refuses TeaCache on any LTX-2.5 pack (`_check_teacache_supported`: its
// coefficients are calibrated for LTX-2.3 only), so the schedule is 8+3 steps
// at CFG 1.0 without it. The two earlier shipped descriptions are what a
// persisted profile that still enables TeaCache can carry.
export const LTX25_FAST_PROFILE_DESCRIPTION = '8+3-step two-stage schedule at CFG 1.0. Detail and prompt adherence may be reduced. No TeaCache: the LTX-2.5 runtime refuses it.';
export const LTX25_RETIRED_FAST_PROFILE_DESCRIPTIONS = Object.freeze([
  'Validated 8+3-step two-stage schedule at CFG 1.0 with stage-1 TeaCache. Softer detail and weaker prompt adherence than Quality.',
  '8+3-step two-stage schedule at CFG 1.0 with experimental TeaCache. Detail and prompt adherence may be reduced; TeaCache is not calibrated for LTX-2.5.',
]);

// The retired shipped pin. Its `text_encoder/` directory layout is not what the
// upstream runtime loads, so an untouched shipped entry on it is repointed.
export const LTX25_MLX_Q8_RETIRED_WEIGHTS = Object.freeze({
  repo: 'MrMofer/ltx-2.5-mlx-q8',
  revision: 'f1b56e7dc89f71a9af2cddac787b89ed22a8b7fc',
  name: 'LTX-2.5 MLX Q8 (~68 GB, Apple Silicon)',
  estimatedDownloadGb: 67.7,
  distilledLora: 'ltx-2.5-22b-distilled-lora-450.safetensors',
});
