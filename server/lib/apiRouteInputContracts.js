/**
 * OpenAPI request contracts derived from the schemas route handlers validate.
 *
 * `apiRouteGraph.js` records which imported schema each handler passes its
 * whole `req.body` / `req.query` to. This module loads those schema objects and
 * converts them, so the internal OpenAPI document publishes the same schema the
 * route enforces without a second hand-written copy that could drift.
 *
 * Loading is lazy and dynamic on purpose: the validation modules are already
 * loaded by the running server, and a static import of every one would put the
 * whole route schema graph in the closure of each suite that reaches the
 * OpenAPI builder.
 */

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zodToOpenApiSchema } from './apiContractSchemas.js';
import { getApiRouteInputs } from './apiRouteGraph.js';
import { resolveCodeRootForModule } from './dataRoot.js';

const REPO_ROOT = resolveCodeRootForModule(import.meta.url);
// Requests publish the input side: defaults and coercions make fields optional.
const CONVERSION = Object.freeze({ io: 'input', unrepresentable: 'any' });

/**
 * OpenAPI 3.0.3 has no `$defs` (`openapiDowngrade.js` refuses them), so a
 * recursive schema publishes each definition inline once and accepts any value
 * where it would recurse into itself.
 */
const inlineRecursion = (root) => {
  const { $defs: definitions = {}, ...body } = root;
  const expand = (node, expanding) => {
    if (Array.isArray(node)) return node.map((item) => expand(item, expanding));
    if (!node || typeof node !== 'object') return node;
    if (typeof node.$ref === 'string') {
      const name = node.$ref === '#' ? '#' : node.$ref.slice('#/$defs/'.length);
      if (expanding.has(name)) return {};
      return expand(name === '#' ? body : definitions[name], new Set(expanding).add(name));
    }
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, expand(value, expanding)]));
  };
  return expand(body, new Set(['#']));
};

const loadSchema = async ({ in: location, module, export: name, modifiers }) => {
  const exports = await import(pathToFileURL(join(REPO_ROOT, module)).href);
  const schema = modifiers.reduce((current, modifier) => current?.[modifier]?.(), exports[name]);
  if (typeof schema?.safeParse !== 'function') throw new Error(`${module} exports no schema ${name}${modifiers.map((m) => `.${m}()`).join('')}`);
  const generated = zodToOpenApiSchema(schema, CONVERSION);
  const converted = JSON.stringify(generated).includes('"$ref"') ? inlineRecursion(generated) : generated;
  if (location === 'query' && converted.type !== 'object') throw new Error('a query schema must describe an object');
  return converted;
};

const queryParameters = (schema) => {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {}).map(([name, property]) => ({
    name, in: 'query', required: required.has(name), schema: property,
  }));
};

/** One operation's derived `requestBody` and query `parameters` from its resolved inputs. */
const operationInputs = (inputs, schemas) => {
  const bodies = inputs.filter((input) => input.in === 'body').map((input) => schemas.get(input));
  const parameters = new Map();
  for (const input of inputs.filter((entry) => entry.in === 'query')) {
    // A handler that picks one of several query schemas by view documents the union of their keys.
    for (const parameter of queryParameters(schemas.get(input))) {
      if (!parameters.has(parameter.name)) parameters.set(parameter.name, parameter);
    }
  }
  return {
    ...(bodies.length ? {
      requestBody: {
        required: true,
        content: { 'application/json': { schema: bodies.length === 1 ? bodies[0] : { oneOf: bodies } } },
      },
    } : {}),
    ...(parameters.size ? { parameters: [...parameters.values()] } : {}),
  };
};

const buildRouteInputContracts = async () => {
  const resolved = [...getApiRouteInputs()].map(([key, inputs]) => [key, inputs.filter((input) => input.module)]);
  const schemas = new Map();
  const failures = [];
  await Promise.all(resolved.flatMap(([key, inputs]) => inputs.map((input) => loadSchema(input)
    .then((schema) => { schemas.set(input, schema); })
    .catch((err) => { failures.push({ key, input, message: err.message }); }))));

  const contracts = new Map();
  for (const [key, inputs] of resolved) {
    const loaded = inputs.filter((input) => schemas.has(input));
    if (loaded.length) contracts.set(key, operationInputs(loaded, schemas));
  }
  for (const { key, input, message } of failures) {
    console.warn(`⚠️ OpenAPI could not publish the ${input.in} schema ${input.module}#${input.export} for ${key}: ${message}`);
  }
  return { contracts, failures };
};

let cached = null;
/**
 * `{ contracts, failures }`: `METHOD /path` → `{ requestBody?, parameters? }`
 * for every operation whose validated input resolved, plus any input that
 * could not be loaded or converted. Built once per process.
 */
export const loadRouteInputContracts = () => (cached ??= buildRouteInputContracts());
