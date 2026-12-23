/**
 * The "Edit with" choices for a reference-driven image edit: every enabled backend that takes an
 * input image, with the specific models of the metered providers listed one by one.
 *
 * Pure: `useImageEditChoices` supplies the enabled backends and the live local and Runway lists.
 * Each choice carries the request fields that route an edit to it (`mode`, plus `cloudModel` for a
 * cloud catalog model or `modelId` for a local model).
 */

import {
  FAL_IMAGE_FAMILIES, FAL_IMAGE_MODEL_OPTIONS, GOOGLE_IMAGE_FAMILIES, GOOGLE_IMAGE_MODEL_OPTIONS,
  HIGGSFIELD_IMAGE_FAMILIES, HIGGSFIELD_IMAGE_MODEL_OPTIONS, IMAGE_GEN_MODE, isI2iCapableMode, modeLabel,
} from './imageGenModes.js';
import { localImageInputLimits } from '../../../server/lib/localImageInputRules.js';

// Plan-included backends first, then metered catalogs, then this machine.
const EDIT_MODE_ORDER = Object.freeze([
  IMAGE_GEN_MODE.CODEX, IMAGE_GEN_MODE.GROK, IMAGE_GEN_MODE.AGY, IMAGE_GEN_MODE.GEMINI,
  IMAGE_GEN_MODE.FAL, IMAGE_GEN_MODE.GOOGLE, IMAGE_GEN_MODE.HIGGSFIELD, IMAGE_GEN_MODE.RUNWAY,
  IMAGE_GEN_MODE.LOCAL,
]);

// Agy renders with Gemini's image model and Gemini mode drives the Gemini web app; name what renders.
const GROUP_LABELS = Object.freeze({
  [IMAGE_GEN_MODE.AGY]: 'Gemini via Agy',
  [IMAGE_GEN_MODE.GEMINI]: 'Gemini (web)',
  [IMAGE_GEN_MODE.LOCAL]: 'This machine',
});

const refsText = (count) => `up to ${count} ref${count === 1 ? '' : 's'}`;
const labelFrom = (options, id, fallback) => options.find((row) => row.id === id)?.label || fallback;

function modelsFor(mode, { localModels, runwayModels }) {
  switch (mode) {
    case IMAGE_GEN_MODE.FAL:
      return FAL_IMAGE_FAMILIES.filter((family) => family.editEndpoint && family.maxInputImages > 0)
        .map((family) => ({ cloudModel: family.editEndpoint, label: labelFrom(FAL_IMAGE_MODEL_OPTIONS, family.editEndpoint, family.label) }));
    case IMAGE_GEN_MODE.GOOGLE:
      return GOOGLE_IMAGE_FAMILIES.filter((family) => family.maxInputImages > 0)
        .map((family) => ({ cloudModel: family.id, label: labelFrom(GOOGLE_IMAGE_MODEL_OPTIONS, family.id, family.label) }));
    case IMAGE_GEN_MODE.HIGGSFIELD:
      // Picker ids are the text endpoints; the provider switches to the edit endpoint for an input image.
      return HIGGSFIELD_IMAGE_FAMILIES.filter((family) => family.editEndpoint && family.maxInputImages > 0)
        .map((family) => ({ cloudModel: family.textEndpoint, label: labelFrom(HIGGSFIELD_IMAGE_MODEL_OPTIONS, family.textEndpoint, family.label) }));
    case IMAGE_GEN_MODE.RUNWAY:
      return runwayModels.filter((model) => model.maxReferences > 0)
        .map((model) => ({ cloudModel: model.id, label: `${model.label} (${refsText(model.maxReferences)})` }));
    case IMAGE_GEN_MODE.LOCAL:
      return localModels.filter((model) => localImageInputLimits(model).maxReferences > 0)
        .map((model) => ({ modelId: model.id, label: model.name || model.id }));
    default:
      return null;
  }
}

/**
 * @param {object} opts
 * @param {Array<{id:string}>} opts.backends - enabled image backends (`deriveAvailableBackends`).
 * @param {Array<object>} [opts.localModels] - this install's local image models that are ready to run.
 * @param {Array<object>} [opts.runwayModels] - Runway image models this account can run.
 * @returns {Array<{ mode:string, label:string, single?:boolean, options:Array<{ value:string, label:string, request:object }> }>}
 *   One group per backend that has something to offer; `single` marks a backend with no model catalog.
 */
export function imageEditChoices({ backends = [], localModels = [], runwayModels = [] } = {}) {
  const enabled = new Set(backends.map((backend) => backend.id));
  return EDIT_MODE_ORDER.filter((mode) => enabled.has(mode) && isI2iCapableMode(mode)).flatMap((mode) => {
    const label = GROUP_LABELS[mode] || modeLabel(mode);
    const models = modelsFor(mode, { localModels, runwayModels });
    if (!models) return [{ mode, label, single: true, options: [{ value: mode, label, request: { mode } }] }];
    if (!models.length) return [];
    return [{
      mode,
      label,
      options: models.map(({ label: modelLabel, ...model }) => ({
        value: `${mode}::${model.cloudModel || model.modelId}`,
        label: modelLabel,
        request: { mode, ...model },
      })),
    }];
  });
}

/** The choice a select value names, or null for the install's current image render. */
export const findImageEditChoice = (groups, value) => (value
  ? groups.flatMap((group) => group.options).find((option) => option.value === value) || null
  : null);
