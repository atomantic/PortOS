/** Reviewed checkpoints PortOS can download for the managed oMLX server, and how oMLX must load each one. Pure. */

import { PORTS } from './ports.js';

export const OMLX_ORIGIN = `http://127.0.0.1:${PORTS.OMLX}`;

/**
 * Each repo is pinned to an exact Hugging Face commit. `id` is the model directory's name, which is also the name
 * oMLX serves it under. `adapterDir` holds a LoRA adapter the checkpoint is incomplete without.
 * `zeroCenteredMtpNorms` marks an MTP head stored at the original +0 scale next to a backbone already at MLX's +1.
 */
export const OMLX_MODELS = Object.freeze([
  Object.freeze({
    id: 'ajax-9b-4bit',
    label: 'Ajax 9B (4-bit)',
    repo: 'pewdsiepie/Ajax-9B-MLX-4bit',
    revision: '182724dd0cd7f3e1a1dac6992e9452a55643c25d',
    downloadBytes: 8_401_290_988,
    contextWindow: 262_144,
    license: 'Apache-2.0',
    adapterDir: 'ajax-adapter',
    zeroCenteredMtpNorms: true,
  }),
  Object.freeze({
    id: 'ajax-9b-8bit',
    label: 'Ajax 9B (8-bit)',
    repo: 'pewdsiepie/Ajax-9B-MLX-8bit',
    revision: '504dc6356e80725d213318776bbbff4071e483c1',
    downloadBytes: 11_279_606_008,
    contextWindow: 262_144,
    license: 'Apache-2.0',
    adapterDir: 'ajax-adapter',
    zeroCenteredMtpNorms: true,
  }),
]);

export const OMLX_DEFAULT_MODEL = OMLX_MODELS[0].id;

/** The reviewed oMLX checkpoint with this id, or null for anything unlisted. */
export const omlxModelById = (id) => OMLX_MODELS.find((model) => model.id === id) ?? null;

const CHECKPOINT_FILE_RE = /^[\w.-]+\.(?:safetensors|json|jinja)$/;

/** The repo files oMLX reads: the checkpoint at the root plus its adapter. Scripts, images and other adapters stay out. */
export function selectOmlxRepoFiles(model, siblings) {
  const names = (Array.isArray(siblings) ? siblings : []).map((row) => row?.rfilename).filter((name) => typeof name === 'string');
  const prefix = `${model.adapterDir}/`;
  return [...new Set(names)]
    .filter((name) => CHECKPOINT_FILE_RE.test(name.startsWith(prefix) ? name.slice(prefix.length) : name))
    .sort();
}

/**
 * oMLX's per-model settings with what each installed reviewed checkpoint needs. An operator's own choices survive,
 * except the adapter path: without it the server would answer as a different model under this name.
 * @param {object} settings - parsed `model_settings.json`
 * @param {Array<{id: string, adapterPath: string}>} installed
 */
export function withOmlxModelSettings(settings, installed) {
  const models = { ...settings?.models };
  for (const { id, adapterPath } of installed) {
    models[id] = { mtp_enabled: true, ...models[id], lora_adapter: adapterPath };
  }
  return { version: 3, ...settings, models };
}
