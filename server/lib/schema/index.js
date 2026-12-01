/** PortOS schema DSL and JSON Schema conversion for API and tool contracts. */

import { z as builders, ZodError } from '../aiToolkit/internal/schema/index.js';
import { toJSONSchema, fromJSONSchema } from './jsonSchema.js';

// The parser lives in the toolkit so standalone toolkit validation remains
// independent of host-specific PortOS modules.
export const z = Object.freeze({
  ...builders,
  toJSONSchema,
  fromJSONSchema: definition => fromJSONSchema(builders, definition),
});

export { ZodError };
