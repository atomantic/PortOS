/**
 *  OpenAPI 3.0.3 builders for PortOS's exposed and complete HTTP API surfaces.
 *
 * Builds two OpenAPI 3.0.3 documents: the Settings-controlled exposed public surface and the complete
 * internal HTTP inventory. Detailed operations reuse canonical Zod contracts; generated operations are
 * visibly labeled rather than claiming unmodeled schemas.
 */

import { API_OPERATION_CONTRACTS } from './apiOperationContracts.js';
import {
  buildApiCatalog,
  expressPathToOpenApiPath,
  pathParametersFor,
} from './apiCatalog.js';
import { resolveApiAccess } from './apiRegistry.js';
import { loadRouteInputContracts } from './apiContracts/routeInputs.js';
import { OPENAPI_VERSION, toOpenApi30Operation } from './openapiDowngrade.js';

const SECURITY_SCHEMES = {
  bearerAuth: { type: 'http', scheme: 'bearer', description: 'PortOS session token, when instance authentication is enabled.' },
  basicAuth: { type: 'http', scheme: 'basic', description: 'PortOS password via HTTP Basic; the username is ignored.' },
};

const authenticatedSecurity = [{ bearerAuth: [] }, { basicAuth: [] }];

const applySecurity = (pathItem, requireAuth) => Object.fromEntries(
  Object.entries(pathItem).map(([method, operation]) => [
    method,
    { ...operation, security: requireAuth ? authenticatedSecurity : [] },
  ]),
);

const commonEnvelope = ({ title, description, baseUrl, version, tags, paths }) => ({
  openapi: OPENAPI_VERSION,
  info: { title, version, description },
  servers: baseUrl ? [{ url: baseUrl }] : [],
  tags,
  paths,
  components: { securitySchemes: SECURITY_SCHEMES },
});

const operationHash = (value) => {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
};

export const apiOperationId = (method, path) => {
  const readable = `${method.toLowerCase()}_${path}`
    .replace(/[{}:*?]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return `${readable}_${operationHash(`${method} ${path}`)}`;
};

const generatedOperation = (operation) => {
  const parameters = pathParametersFor(operation.path);
  return {
    operationId: apiOperationId(operation.method, operation.path),
    summary: operation.summary,
    description: `Generated from the mounted Express route inventory. Detailed request and response schemas are not modeled yet. Source: ${operation.sources.join(', ')}.`,
    tags: [operation.domain],
    ...(parameters.length ? { parameters } : {}),
    responses: { default: { description: 'Response shape is not yet modeled.' } },
    security: operation.access === 'always-public' ? [] : authenticatedSecurity,
    'x-portos-contract-status': 'generated',
    'x-portos-express-path': operation.path,
    'x-portos-mount': operation.mountPath,
    'x-portos-source': operation.sources,
    'x-portos-access': operation.access,
    'x-portos-side-effect': operation.sideEffect,
  };
};

const DERIVED_RESPONSES = Object.freeze({
  400: { description: 'Invalid request', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
  default: { description: 'Response shape is not yet modeled.' },
});

// The contract's schemas are JSON Schema; this document declares 3.0.3, so they
// convert on the way in. Generated operations model no schemas and need none.
// A hand-written contract wins over the route-derived request (`derived`) field by field.
const modeledOperation = (operation, contract = {}, derived = {}) => {
  const generated = generatedOperation(operation);
  const contractParams = contract.parameters ?? [];
  const declaredNames = new Set(contractParams.map((param) => `${param.in}:${param.name}`));
  const missingPathParams = (generated.parameters ?? []).filter(
    (param) => param.in === 'path' && !declaredNames.has(`path:${param.name}`),
  );
  const derivedParams = (derived.parameters ?? []).filter((param) => !declaredNames.has(`query:${param.name}`));
  const parameters = [...missingPathParams, ...contractParams, ...derivedParams];
  const requestBody = contract.requestBody ?? derived.requestBody;
  return toOpenApi30Operation({
    ...generated,
    ...(contract.description ? {} : {
      description: `Request schema from the route's own validation; the response shape is not modeled yet. Source: ${operation.sources.join(', ')}.`,
    }),
    responses: DERIVED_RESPONSES,
    ...contract,
    ...(parameters.length ? { parameters } : {}),
    ...(requestBody ? { requestBody } : {}),
    operationId: apiOperationId(operation.method, operation.path),
    tags: [operation.domain],
    security: operation.access === 'always-public' ? [] : authenticatedSecurity,
    'x-portos-contract-status': 'modeled',
  });
};

/** Build the OpenAPI document for public APIs currently exposed in Settings. */
export const buildOpenApiSpec = (settings, { baseUrl, version = '0.0.0' } = {}) => {
  const paths = {};
  const tags = [];

  for (const api of resolveApiAccess(settings)) {
    if (!api.exposed) continue;
    tags.push({ name: api.id, description: api.description });
    for (const path of api.docPaths) {
      const pathItem = API_OPERATION_CONTRACTS[path];
      if (!pathItem) continue;
      const tagged = Object.fromEntries(
        Object.entries(pathItem).map(([method, operation]) => [
          method,
          toOpenApi30Operation({ tags: [api.id], ...operation }),
        ]),
      );
      paths[path] = applySecurity(tagged, api.requireAuth);
    }
  }

  return commonEnvelope({
    title: 'PortOS Public API',
    description: 'Externally callable PortOS services. Only APIs exposed in Settings > API Access appear here.',
    baseUrl,
    version,
    tags,
    paths,
  });
};

/**
 * Build the complete internal API reference from the generated route catalog.
 * Async because route-derived request schemas load their validation modules on first use.
 */
export const buildInternalOpenApiSpec = async (settings, { baseUrl, version = '0.0.0' } = {}) => {
  const catalog = buildApiCatalog(settings);
  const { contracts: derivedInputs } = await loadRouteInputContracts();
  const paths = {};

  for (const operation of catalog.operations) {
    const openApiPath = expressPathToOpenApiPath(operation.path);
    const method = operation.method.toLowerCase();
    const contract = API_OPERATION_CONTRACTS[operation.path]?.[method];
    const derived = derivedInputs.get(`${operation.method} ${operation.path}`);
    paths[openApiPath] ||= {};
    paths[openApiPath][method] = contract || derived
      ? modeledOperation(operation, contract, derived)
      : generatedOperation(operation);
  }

  return commonEnvelope({
    title: 'PortOS Internal HTTP API',
    description: 'Complete mounted HTTP route inventory for developers and local agents. Modeled operations publish the request schema their route validates; generated operations are discoverable but remain explicitly marked until their schemas are modeled.',
    baseUrl,
    version,
    tags: catalog.domains.map((domain) => ({ name: domain.id, description: `${domain.label} API (${domain.operations} operations)` })),
    paths,
  });
};
