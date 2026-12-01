/**
 * `assertFlux2InputsCompatible` rejects FLUX.2 selections whose init image or references would be
 * discarded by the selected runner.
 */

import { assertNoImageInputProblem } from './localImageModelInputs.js';
import { isFlux2 } from './runners.js';

/** Reject selected inputs before staging or normalization can discard them. */
export function assertFlux2InputsCompatible(model, inputs) {
  if (isFlux2(model)) assertNoImageInputProblem(model, inputs);
}
