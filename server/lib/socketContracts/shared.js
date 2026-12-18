/** Builds inbound Socket.IO contracts from their runtime validation schemas. */

import { zodToOpenApiSchema } from '../apiContractSchemas.js';

export const input = (schema, summary) => Object.freeze({
  direction: 'client-to-server',
  summary,
  payloadSchema: zodToOpenApiSchema(schema),
});

export const output = (summary, payloadSchema) => Object.freeze({ direction: 'server-to-client', summary, payloadSchema });

/** Client-to-server event that carries no payload. */
export const signal = (summary) => Object.freeze({ direction: 'client-to-server', summary });

/** Plain object payload schema; `required` defaults to none and extra keys are refused. */
export const shape = (properties, required = [], extra = {}) => ({
  type: 'object', required, properties, additionalProperties: false, ...extra,
});
