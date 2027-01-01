/**
 * Searchable metadata projection of the HTTP route inventory.
 *
 * Searchable projection of the Express route inventory (`getApiRouteCatalog()` from
 * `apiRouteGraph.js`): domain, access, side-effect, contract coverage, summaries, and
 * Express-to-OpenAPI path conversion.
 *
 * `apiRouteGraph.js` answers what is mounted, derived from the route modules
 * on first use. This module adds stable, explicitly-inferred documentation
 * metadata without importing Express route modules or their service graphs.
 */

import { ALWAYS_PUBLIC_API_PATHS } from './apiAccessPolicy.js';
import { modeledApiOperationKeys } from './apiOperationContracts.js';
import { API_REGISTRY, resolveApiAccess } from './apiRegistry.js';
import { getApiRouteCatalog, getApiRouteInputs } from './apiRouteGraph.js';
import { OPENAPI_VERSION } from './openapiDowngrade.js';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const PROCESS_ACTION_RE = /\/(start|stop|restart|launch|open|install|uninstall|execute|run|cancel|interrupt|resume|pause|reload|sync|update)(?:\/|$)/i;
const DESTRUCTIVE_ACTION_RE = /\/(delete|remove|clear|reset|revoke|terminate|logout|archive)(?:\/|$)/i;
const alwaysPublicPaths = new Set(ALWAYS_PUBLIC_API_PATHS);
const modeledOperationKeys = modeledApiOperationKeys();

const titleCase = (value) => value
  .replace(/[-_]+/g, ' ')
  .replace(/\b\w/g, (char) => char.toUpperCase());

export const expressPathToOpenApiPath = (path) => path
  .replace(/:([A-Za-z0-9_]+)\??/g, '{$1}')
  .replace(/\*([A-Za-z0-9_]+)/g, '{$1}');

const apiDomainForPath = (path) => {
  const parts = path.split('/').filter(Boolean);
  if (parts[0] === 'api') return parts[1] || 'api';
  return parts[0] || 'root';
};

export const apiSideEffectFor = (method, path) => {
  if (READ_METHODS.has(method) || (method === 'POST' && path === '/api/video-gen/prompt-preview')) return 'read';
  if (method === 'DELETE' || DESTRUCTIVE_ACTION_RE.test(path)) return 'destructive';
  if (PROCESS_ACTION_RE.test(path)) return 'process-control';
  return 'write';
};

export const apiAccessForPath = (path) => {
  if (alwaysPublicPaths.has(path)) return 'always-public';
  if (path.startsWith('/api/agent-context/')) return 'loopback';
  if (API_REGISTRY.some((entry) => entry.publicPrefixes.some((prefix) => path.startsWith(prefix)))) {
    return 'externally-exposable';
  }
  return 'authenticated-ui';
};

const apiSummaryFor = (method, path) => {
  const segments = path.split('/').filter(Boolean).slice(path.startsWith('/api/') ? 2 : 1);
  const resource = segments
    .filter((segment) => !segment.startsWith(':') && !segment.startsWith('*'))
    .slice(-2)
    .join(' ');
  const verbs = { GET: 'Read', POST: 'Create or run', PUT: 'Replace', PATCH: 'Update', DELETE: 'Delete' };
  return `${verbs[method] || titleCase(method.toLowerCase())} ${titleCase(resource || apiDomainForPath(path))}`;
};

export const pathParametersFor = (path) => {
  const matches = [...path.matchAll(/(?:^|\/)(?::([A-Za-z0-9_]+)\??|\*([A-Za-z0-9_]+))/g)];
  return matches.map((match) => ({
    name: match[1] || match[2],
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));
};

// Modeled: a hand-written contract, or a request/query schema the route validates
// with an imported schema the OpenAPI builder publishes (`apiContracts/routeInputs.js`).
const isModeled = (key, routeInputs) => modeledOperationKeys.has(key)
  || (routeInputs.get(key)?.some((input) => input.module) ?? false);

export const buildApiCatalog = (settings = {}, { version = null } = {}) => {
  const routeManifest = getApiRouteCatalog();
  const routeInputs = getApiRouteInputs();
  const operations = routeManifest.routes.map((route) => {
    const domain = apiDomainForPath(route.path);
    const key = `${route.method} ${route.path}`;
    return {
      ...route,
      openApiPath: expressPathToOpenApiPath(route.path),
      domain,
      domainLabel: titleCase(domain),
      summary: apiSummaryFor(route.method, route.path),
      access: apiAccessForPath(route.path),
      sideEffect: apiSideEffectFor(route.method, route.path),
      contractStatus: isModeled(key, routeInputs) ? 'modeled' : 'generated',
    };
  });

  const domains = [...new Set(operations.map((operation) => operation.domain))]
    .map((id) => ({ id, label: titleCase(id), operations: operations.filter((operation) => operation.domain === id).length }));
  const modeled = operations.filter((operation) => operation.contractStatus === 'modeled').length;

  return {
    schemaVersion: 2,
    derivedFrom: routeManifest.derivedFrom,
    stats: {
      ...routeManifest.stats,
      domains: domains.length,
      modeled,
      generated: operations.length - modeled,
      specVersion: version,
      openApiVersion: OPENAPI_VERSION,
    },
    domains,
    externallyExposableApis: resolveApiAccess(settings),
    operations,
  };
};
