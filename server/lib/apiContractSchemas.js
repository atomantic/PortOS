/**
 * Shared request contracts for externally callable PortOS APIs.
 *
 * Canonical Zod request contracts for externally callable APIs plus `zodToOpenApiSchema` (plain JSON
 * Schema — the 3.0.3 conversion happens at the OpenAPI document boundary, not here); runtime routes
 * and OpenAPI use the same schema objects.
 *
 * Routes validate these schemas and OpenAPI converts the same schema objects
 * to JSON Schema, so runtime validation and published contracts cannot drift.
 */

import { z } from './schema/index.js';
import { TTS_ENGINE_IDS } from './voice/engines.js';

export const VOICE_TEXT_MAX_CHARS = 4000;

export const voiceSynthesizeBodySchema = z.object({
  text: z.string().trim().min(1).max(VOICE_TEXT_MAX_CHARS),
  engine: z.enum(TTS_ENGINE_IDS).optional(),
  voice: z.string().max(128).optional(),
  rate: z.number().min(0.25).max(4).optional()
    .describe('Speech rate. Validated 0.25-4 (Piper).'),
}).strict();

/**
 * Convert a Zod contract to plain JSON Schema (draft 2020-12, minus `$schema`).
 *
 * Stays JSON Schema on purpose. Consumers that need it are the AsyncAPI
 * document's `payload`, the CoS provider tool definitions, and the semantic
 * tool resource — all JSON Schema dialects. The OpenAPI 3.0.3 documents convert
 * at their own boundary via `toOpenApi30Operation`; doing it here instead
 * silently corrupts the other three (see `openapiDowngrade.js`).
 */
export const zodToOpenApiSchema = (schema, options) => {
  const jsonSchema = z.toJSONSchema(schema, options);
  delete jsonSchema.$schema;
  return jsonSchema;
};
