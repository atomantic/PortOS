/** Builders shared by the per-domain OpenAPI operation contracts. */

import { zodToOpenApiSchema } from '../apiContractSchemas.js';
import { cancelOperationSchema } from '../sharedSchemas.js';

export const jsonBody = (schema, options) => ({
  required: true,
  content: { 'application/json': { schema: zodToOpenApiSchema(schema, options) } },
});

/** One optional query parameter per key of an object schema. */
export const queryParameters = (schema, options) => Object.entries(schema.shape).map(([name, field]) => ({
  name, in: 'query', required: false, schema: zodToOpenApiSchema(field, options),
}));

/** A response whose JSON body is the published form of `schema`; responses publish what the handler sends, so the output side. */
export const jsonResponse = (description, schema) => ({
  description,
  content: { 'application/json': { schema: zodToOpenApiSchema(schema, { io: 'output', unrepresentable: 'any' }) } },
});

export const validationFailure = (description = 'Invalid request') => ({
  400: { description, 'x-portos-error-codes': ['VALIDATION_ERROR'] },
});

export const notFound = (description) => ({ 404: { description, 'x-portos-error-codes': ['NOT_FOUND'] } });

/**
 * A primary operation's summary and its success response. The request body and
 * query schemas come from the route's own validation (`routeInputs.js`); `schema`
 * models the JSON success body.
 */
export const summarized = (summary, success, { status = 200, description, errors, schema } = {}) => ({
  summary,
  ...(description ? { description } : {}),
  responses: { [status]: schema ? jsonResponse(success, schema) : { description: success }, ...errors },
});

export const operationStatus = (summary, description) => ({
  get: {
    summary,
    responses: {
      200: { description },
      400: { description: 'Invalid query or record ID', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
    },
  },
});

export const cancelOperation = (summary, description, conflict) => ({
  post: {
    summary,
    description,
    requestBody: { ...jsonBody(cancelOperationSchema), required: false },
    responses: {
      202: { description: 'Cancellation requested for the matching run' },
      400: { description: 'Invalid body, query or record ID', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
      403: { description: 'Operator authority required', 'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'] },
      404: { description: 'No matching active run', 'x-portos-error-codes': ['NOT_FOUND'] },
      ...(conflict ? { 409: conflict } : {}),
    },
  },
});
