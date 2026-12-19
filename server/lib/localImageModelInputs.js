/**
 * Validate inputs shared by local image request admission and runtime argument construction.
 *
 * Throws what `localImageInputRules.js` reports; the rules themselves live there so the
 * browser can read them too.
 */

import { ServerError } from './errorHandler.js';
import { IMAGE_RUNTIME } from './image/imageRuntimeRemedies.js';
import { localImageInputProblem, localImageRequestInputs } from './localImageInputRules.js';
import { isFlux2 } from './runners.js';

export { DEFAULT_LOCAL_IMAGE_DIMENSION, MINIMAX_H3_IMAGE_STEPS } from './localImageInputRules.js';

/** Throw the rule these resolved inputs break on `model`, if any. */
export function assertNoImageInputProblem(model, inputs) {
  const problem = localImageInputProblem(model, inputs);
  if (problem) throw new ServerError(problem.message, { status: 400, code: problem.code });
}

/** Reject selected FLUX.2 inputs before staging or normalization can discard them. */
export function assertFlux2InputsCompatible(model, inputs) {
  if (isFlux2(model)) assertNoImageInputProblem(model, inputs);
}

export function assertFlux3Inputs({ initImagePath, referenceImagePaths = [], loraPaths = [], hasInitImage = Boolean(initImagePath), referenceCount = referenceImagePaths.length, loraCount = loraPaths.length, ...inputs }) {
  assertNoImageInputProblem({ runner: IMAGE_RUNTIME.FLUX3 }, { ...inputs, hasInitImage, referenceCount, loraCount });
}

export function assertMinimaxH3ImageInputs(inputs) {
  assertNoImageInputProblem({ runner: IMAGE_RUNTIME.MINIMAX_H3_IMAGE }, inputs);
}

export function assertMossInputs(inputs) {
  assertNoImageInputProblem({ runner: IMAGE_RUNTIME.MOSS_SWIFT }, inputs);
}

/**
 * Validate prepared job params; compose callers can supply counts for inputs
 * whose paths are still unstaged.
 */
export function assertLocalImageModelInputs(model, params, {
  hasInitImage = Boolean(params.initImagePath),
  referenceCount = params.referenceImagePaths?.length ?? 0,
  loraCount = (params.loraFilenames?.length ?? 0) + (params.loraPaths?.length ?? 0),
} = {}) {
  if (!model) return;
  assertNoImageInputProblem(model, { ...localImageRequestInputs(model, params), hasInitImage, referenceCount, loraCount });
}
