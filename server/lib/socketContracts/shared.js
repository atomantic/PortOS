/** Builds inbound Socket.IO contracts from their runtime validation schemas. */

import { zodToOpenApiSchema } from '../apiContractSchemas.js';

export const input = (schema, summary) => Object.freeze({
  direction: 'client-to-server',
  summary,
  payloadSchema: zodToOpenApiSchema(schema),
});
