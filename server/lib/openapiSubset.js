/**
 * Narrow a built OpenAPI document to the operations one caller asked about.
 *
 * The complete internal document is far larger than an agent can read. A subset
 * keeps the same envelope and the same operations, whose schemas are all inline
 * (`openapiDowngrade.js` refuses `$ref`), so one answer needs no second request.
 * A filter that matches nothing is an error, never an empty document.
 */

import { expressPathToOpenApiPath } from './apiCatalog.js';
import { ServerError } from './errorHandler.js';

const SUGGESTION_LIMIT = 5;

const normalizePath = (path) => expressPathToOpenApiPath(path).replace(/(?<=.)\/+$/, '');

const segmentsOf = (path) => path.split('/').filter(Boolean).map((part) => (part.startsWith('{') ? '{}' : part));

// Shared leading segments count double; a shared word elsewhere once; extra or missing segments cost a little.
const closeness = (wanted, candidate) => {
  const parts = segmentsOf(candidate);
  let leading = 0;
  while (leading < wanted.length && wanted[leading] === parts[leading]) leading += 1;
  const shared = wanted.filter((part) => part !== '{}' && parts.includes(part)).length;
  return (2 * leading) + shared - (Math.abs(parts.length - wanted.length) / 2);
};

const closestPaths = (paths, wanted) => {
  const parts = segmentsOf(wanted);
  return paths
    .map((path) => ({ path, score: closeness(parts, path) }))
    .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
    .slice(0, SUGGESTION_LIMIT)
    .map((entry) => entry.path);
};

const notFound = (message) => new ServerError(message, { status: 404, code: 'NOT_FOUND' });

/**
 * The document with only the matching operations. `path` and `prefix` accept Express
 * or OpenAPI parameter spelling; every given filter must match.
 */
export const subsetOpenApiSpec = (spec, { path, prefix, tag, method }) => {
  if (tag && !spec.tags.some((entry) => entry.name === tag)) {
    throw new ServerError(`Unknown tag "${tag}"`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  const exact = path && normalizePath(path);
  const under = prefix && normalizePath(prefix).replace(/\/$/, '');
  const pathMatches = (candidate) => (!exact || candidate === exact)
    && (under === undefined || candidate === under || candidate.startsWith(`${under}/`));
  const paths = {};
  const usedTags = new Set();

  for (const [candidate, item] of Object.entries(spec.paths)) {
    if (!pathMatches(candidate)) continue;
    const operations = Object.entries(item).filter(([verb, operation]) => (!method || verb === method)
      && (!tag || operation.tags.includes(tag)));
    if (!operations.length) continue;
    paths[candidate] = Object.fromEntries(operations);
    for (const [, operation] of operations) operation.tags.forEach((name) => usedTags.add(name));
  }

  if (!Object.keys(paths).length) {
    const wanted = exact || under;
    if (exact && spec.paths[exact]) {
      throw notFound(`No matching operation on ${exact}. Methods: ${Object.keys(spec.paths[exact]).join(', ')}`);
    }
    if (wanted) {
      throw notFound(`No operation matches ${wanted}. Closest paths: ${closestPaths(Object.keys(spec.paths), wanted).join(', ')}`);
    }
    throw notFound('No operation matches these filters');
  }

  return { ...spec, tags: spec.tags.filter((entry) => usedTags.has(entry.name)), paths };
};
