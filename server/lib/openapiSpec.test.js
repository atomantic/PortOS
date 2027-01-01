import { describe, it, expect } from 'vitest';
import { z } from './schema/index.js';
import { buildApiCatalog, expressPathToOpenApiPath } from './apiCatalog.js';
import { zodToOpenApiSchema as toJsonSchema } from './apiContractSchemas.js';
import { getApiRouteInputs } from './apiRouteGraph.js';
import { loadRouteInputContracts } from './apiContracts/routeInputs.js';
import { cosJobListQuerySchema, createCosJobSchema } from './cos/cosValidation.js';
import { localLlmLlamaServerStartSchema } from './mediaValidation.js';
import { galleryLookupSchema } from './image/imageGalleryReadValidation.js';
import { musicVideoProjectCreateRequestSchema } from './musicVideo/routeValidation/project.js';
import { toOpenApi30Schema } from './openapiDowngrade.js';
import { API_OPERATION_CONTRACTS } from './apiOperationContracts.js';
import { buildInternalOpenApiSpec, buildOpenApiSpec } from './openapiSpec.js';
import { synthesizeBodySchema as routeSchema } from '../routes/voicePublic.js';
import { VALID_ENGINES } from './voice/engines.js';
import { voiceSynthesizeBodySchema } from './apiContractSchemas.js';
import { pm2ProcessNameSchema } from './sharedSchemas.js';
import { appListResponse, authSessionsResponse, cosStatusResponse, whoamiResponse } from './apiContracts/responseSchemas.js';

const exposed = (apiAccess) => ({ apiAccess });

// Share the default internal OpenAPI document across read-only assertions instead of rebuilding 15 times.
let cachedInternalSpec;
const getInternalSpec = () => (cachedInternalSpec ??= buildInternalOpenApiSpec({}, {}));

describe('buildOpenApiSpec', () => {
  it('produces a valid 3.1 envelope with security schemes', () => {
    const spec = buildOpenApiSpec({}, { baseUrl: 'https://host:5555', version: '1.2.3' });
    expect(spec.openapi).toBe('3.0.3');
    expect(spec.info.version).toBe('1.2.3');
    expect(spec.servers).toEqual([{ url: 'https://host:5555' }]);
    expect(spec.components.securitySchemes.bearerAuth).toBeDefined();
    expect(spec.components.securitySchemes.basicAuth).toBeDefined();
  });

  it('documents selected merged cleanup and its fail-closed request scope', async () => {
    const spec = await getInternalSpec();
    const body = spec.paths['/api/git/cleanup-merged'].post.requestBody.content['application/json'].schema;
    expect(body.properties.branches).toMatchObject({ type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' } });
    expect(body.required).toEqual(['path']);
    expect(body.additionalProperties).toBe(false);
  });

  it('publishes all Brain CRUD paths with distinct create and partial update body schemas', async () => {
    const spec = await getInternalSpec();
    for (const [entity, requiredField] of [['people', 'name'], ['projects', 'name'], ['ideas', 'title'], ['admin', 'title'], ['memories', 'title']]) {
      const listPath = spec.paths[`/api/brain/${entity}`];
      const recordPath = spec.paths[`/api/brain/${entity}/{id}`];
      expect(listPath.get, entity).toBeDefined();
      expect(recordPath.get, entity).toBeDefined();
      expect(recordPath.delete, entity).toBeDefined();
      const create = listPath.post.requestBody.content['application/json'].schema;
      const update = recordPath.put.requestBody.content['application/json'].schema;
      expect(create.required, entity).toContain(requiredField);
      expect(update.required ?? [], entity).toEqual([]);
      expect(update.properties[requiredField], entity).toEqual(create.properties[requiredField]);
      if (create.properties.status) {
        expect(create.properties.status.default, entity).toBeDefined();
        expect(update.properties.status.default, entity).toBeUndefined();
      }
    }
  });

  it('includes NO paths when nothing is exposed', () => {
    const spec = buildOpenApiSpec({}, {});
    expect(Object.keys(spec.paths)).toHaveLength(0);
    expect(spec.tags).toHaveLength(0);
  });

  it('includes voice paths only when voice is exposed', () => {
    const spec = buildOpenApiSpec(exposed({ voice: { exposed: true, requireAuth: false } }), {});
    expect(spec.paths['/api/voice/public/synthesize']).toBeDefined();
    expect(spec.paths['/api/voice/public/voices']).toBeDefined();
    expect(spec.tags.map((t) => t.name)).toContain('voice');
  });

  it('reuses the synthesize Zod schema as the request body JSON Schema', () => {
    const spec = buildOpenApiSpec(exposed({ voice: { exposed: true, requireAuth: false } }), {});
    const body = spec.paths['/api/voice/public/synthesize'].post.requestBody.content['application/json'].schema;
    expect(body.type).toBe('object');
    expect(body.properties.text).toBeDefined();
    expect(body.required).toContain('text');
    expect(body.properties.engine.enum).toEqual([...VALID_ENGINES]);
    expect(body.properties.engine.enum).toContain('qwen3-tts');
    // OpenAPI path schemas must not carry the JSON-Schema dialect marker.
    expect(body.$schema).toBeUndefined();
  });

  it('omits security on passwordless operations, requires it when requireAuth', () => {
    const passwordless = buildOpenApiSpec(exposed({ voice: { exposed: true, requireAuth: false } }), {});
    expect(passwordless.paths['/api/voice/public/synthesize'].post.security).toEqual([]);

    const gated = buildOpenApiSpec(exposed({ voice: { exposed: true, requireAuth: true } }), {});
    expect(gated.paths['/api/voice/public/synthesize'].post.security).toEqual([
      { bearerAuth: [] },
      { basicAuth: [] },
    ]);
  });

  it('tags each operation with its API id', () => {
    const spec = buildOpenApiSpec(exposed({ voice: { exposed: true, requireAuth: false } }), {});
    expect(spec.paths['/api/voice/public/synthesize'].post.tags).toEqual(['voice']);
  });

  it('emits empty servers when no baseUrl given', () => {
    const spec = buildOpenApiSpec({}, {});
    expect(spec.servers).toEqual([]);
  });

  it('route validation and OpenAPI consume the same synthesize schema object', () => {
    expect(routeSchema).toBe(voiceSynthesizeBodySchema);
    const spec = buildOpenApiSpec(exposed({ voice: { exposed: true, requireAuth: false } }), {});
    const documented = spec.paths['/api/voice/public/synthesize'].post.requestBody.content['application/json'].schema;
    const route = z.toJSONSchema(routeSchema);
    delete route.$schema;
    expect(documented).toEqual(route);
    expect((documented.required || []).sort()).toEqual((route.required || []).sort());
  });
});

describe('buildInternalOpenApiSpec', () => {
  it('documents every generated operation with unique operation ids', async () => {
    const spec = await buildInternalOpenApiSpec({}, { baseUrl: 'http://host:5555', version: '1.2.3' });
    const operations = Object.values(spec.paths).flatMap((pathItem) => Object.values(pathItem));
    expect(operations.length).toBeGreaterThan(2000);
    expect(new Set(operations.map((operation) => operation.operationId)).size).toBe(operations.length);
    expect(spec.paths['/api/apps/{id}'].delete.parameters).toContainEqual({
      name: 'id', in: 'path', required: true, schema: { type: 'string' },
    });
  });

  it('distinguishes detailed contracts from generated inventory', async () => {
    const spec = await getInternalSpec();
    expect(spec.paths['/api/voice/public/synthesize'].post['x-portos-contract-status']).toBe('modeled');
    expect(spec.paths['/api/voice/public/synthesize'].post.requestBody).toBeDefined();
    expect(spec.paths['/api/cos/mind/runtime'].get['x-portos-contract-status']).toBe('generated');
    expect(spec.paths['/api/cos/mind/runtime'].get.responses.default).toBeDefined();
  });

  it('models the Splash Glimmer companion operations and omits the upgrade and uninstall the primary has', async () => {
    const spec = await getInternalSpec();
    const base = '/api/local-llm/splash-companion';
    const status = spec.paths[`${base}/status`].get;
    const install = spec.paths[`${base}/install`].post;
    const cancel = spec.paths[`${base}/cancel`].post;
    for (const action of ['start', 'stop']) expect(spec.paths[`${base}/${action}`].post['x-portos-contract-status'], action).toBe('modeled');
    expect(status['x-portos-contract-status']).toBe('modeled');
    expect(install['x-portos-contract-status']).toBe('modeled');
    expect(cancel['x-portos-contract-status']).toBe('modeled');
    expect(spec.paths[`${base}/upgrade`]).toBeUndefined();
    expect(spec.paths[`${base}/uninstall`]).toBeUndefined();
    expect(status.responses.default).toBeUndefined();
    expect(install.responses['202']).toBeDefined();
    expect(cancel.requestBody).toBeDefined();
  });

  it('documents the settings PATCH input envelope and allowed slice paths', async () => {
    const spec = await getInternalSpec();
    const body = spec.paths['/api/settings/slice'].patch.requestBody.content['application/json'].schema;
    expect(body.required).toEqual(['slicePath', 'partial']);
    expect(body.properties.slicePath.enum).toContain('videoGen.google');
    expect(body.properties.partial.type).toBe('object');
    expect(body.additionalProperties).toBe(false);
  });

  it('resolves every key in API_OPERATION_CONTRACTS to a modeled route in buildApiCatalog', () => {
    const catalog = buildApiCatalog({});
    const byKey = new Map(catalog.operations.map((operation) => [`${operation.method} ${operation.path}`, operation]));
    for (const [path, pathItem] of Object.entries(API_OPERATION_CONTRACTS)) {
      for (const method of Object.keys(pathItem)) {
        const key = `${method.toUpperCase()} ${path}`;
        expect(byKey.get(key)?.contractStatus, `Expected ${key} to resolve as modeled`).toBe('modeled');
      }
    }
  });

  it('models log endpoints with required path params, query params, pm2 schema, and error codes', async () => {
    const spec = await getInternalSpec();
    const pm2Pattern = z.toJSONSchema(pm2ProcessNameSchema).pattern;

    const processLogs = spec.paths['/api/logs/{processName}'].get;
    expect(processLogs['x-portos-contract-status']).toBe('modeled');
    expect(processLogs.parameters).toContainEqual(expect.objectContaining({
      name: 'processName', in: 'path', required: true, schema: expect.objectContaining({ type: 'string', pattern: pm2Pattern }),
    }));
    expect(processLogs.parameters.map((parameter) => parameter.name)).toEqual(
      expect.arrayContaining(['processName', 'lines', 'follow']),
    );
    expect(processLogs.responses[400]['x-portos-error-codes']).toEqual(['INVALID_PROCESS_NAME', 'UNKNOWN_PROCESS', 'VALIDATION_ERROR']);

    const appLogs = spec.paths['/api/apps/{id}/logs'].get;
    expect(appLogs['x-portos-contract-status']).toBe('modeled');
    expect(appLogs.parameters).toContainEqual({
      name: 'id', in: 'path', required: true, schema: { type: 'string' },
    });
    expect(appLogs.parameters).toContainEqual(expect.objectContaining({
      name: 'process', in: 'query', required: false, schema: expect.objectContaining({ type: 'string', pattern: pm2Pattern }),
    }));
    expect(appLogs.parameters).toContainEqual(expect.objectContaining({
      name: 'lines', in: 'query', required: false,
      schema: expect.objectContaining({ minimum: 1, maximum: 5000 }),
    }));
    expect(appLogs.responses[400]['x-portos-error-codes']).toEqual(['MISSING_PROCESS', 'INVALID_PROCESS_NAME', 'VALIDATION_ERROR']);
  });

  it('documents the review queue query from its route schema', async () => {
    const spec = await getInternalSpec();
    const reviewQueue = spec.paths['/api/review/queue'].get;
    expect(reviewQueue.parameters).toContainEqual(expect.objectContaining({
      name: 'view', in: 'query', required: false,
      schema: expect.objectContaining({
        enum: ['today', 'all', 'waiting', 'someday', 'history', 'snoozed'],
      }),
    }));
  });

  it('documents refusal responses on the voice synthesize endpoint', async () => {
    const spec = await getInternalSpec();
    expect(spec.paths['/api/voice/public/synthesize'].post.responses[403]).toMatchObject({
      'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'],
    });
  });
});

// The core control plane (auth and shell bootstrap, system health, apps, providers, settings,
// notifications and Chief of Staff) publishes its success bodies; losing them returns agents to guessing.
const MODELED_RESPONSE_FLOOR = 50;

describe('modeled 2xx response schemas', () => {
  const successSchema = (operation) => Object.entries(operation.responses)
    .filter(([status]) => /^2\d\d$/.test(status))
    .map(([, response]) => response.content?.['application/json']?.schema)
    .find(Boolean);

  it(`publishes at least ${MODELED_RESPONSE_FLOOR} JSON success schemas for core operations`, async () => {
    const spec = await getInternalSpec();
    const modeled = Object.entries(spec.paths).flatMap(([path, item]) => Object.entries(item)
      .filter(([, operation]) => successSchema(operation))
      .map(([method]) => `${method.toUpperCase()} ${path}`));
    expect(modeled.length).toBeGreaterThanOrEqual(MODELED_RESPONSE_FLOOR);
    expect(modeled).toEqual(expect.arrayContaining([
      'GET /api/auth/whoami', 'GET /api/system/health', 'GET /api/apps', 'GET /api/providers',
      'GET /api/settings', 'GET /api/notifications', 'GET /api/cos', 'GET /api/cos/tasks',
    ]));
  });

  it('publishes the schema objects the route tests parse real responses with', async () => {
    const spec = await getInternalSpec();
    const published = (schema) => toOpenApi30Schema(toJsonSchema(schema, { io: 'output', unrepresentable: 'any' }));
    expect(successSchema(spec.paths['/api/auth/whoami'].get)).toEqual(published(whoamiResponse));
    expect(successSchema(spec.paths['/api/auth/sessions'].get)).toEqual(published(authSessionsResponse));
    expect(successSchema(spec.paths['/api/apps'].get)).toEqual(published(appListResponse));
    expect(successSchema(spec.paths['/api/cos'].get)).toEqual(published(cosStatusResponse));
  });

  it('marks fields a handler can omit as optional and keeps responses open to additions', async () => {
    const spec = await getInternalSpec();
    const sessions = successSchema(spec.paths['/api/auth/sessions'].get).properties.sessions.items;
    expect(sessions.required).toEqual(['id', 'expiresAt']);
    expect(sessions.additionalProperties).toEqual({});
    expect(successSchema(spec.paths['/api/shell/bootstrap'].get).required).toBeUndefined();
  });

  it('keeps an operation with no body documented without a schema', async () => {
    const spec = await getInternalSpec();
    expect(spec.paths['/api/apps/{id}'].delete.responses[204]).toEqual({ description: expect.any(String) });
  });
});

// The domains #23769 brought into the internal document.
const CORE_DOMAIN = /^\/api\/(cos|music-video|image-gen|video-gen|local-llm)(\/|$)/;
// Core inputs validated through a value the builder cannot load as-is.
const UNPUBLISHED_CORE_INPUTS = new Map([
  ['PUT /api/cos/schedule/task/:taskType body', 'a per-task-type schema factory'],
  ['POST /api/image-gen/generate body', 'multipart fields are coerced first; the media contract declares generateSchema itself'],
]);

describe('route-derived request contracts', () => {
  const published = (schema) => toOpenApi30Schema(toJsonSchema(schema, { io: 'input' }));
  const operation = (spec, key) => {
    const [method, path] = key.split(' ');
    return spec.paths[expressPathToOpenApiPath(path)][method.toLowerCase()];
  };

  it('loads and converts every schema a route validates its whole body or query with', async () => {
    const { contracts, failures } = await loadRouteInputContracts();
    expect(failures.map(({ key, input, message }) => `${key} ${input.module}#${input.export}: ${message}`)).toEqual([]);
    expect(contracts.size).toBeGreaterThan(1000);
  });

  it('publishes the validated request of every core CoS, Mind, media, Music Video and local runtime route', async () => {
    const spec = await getInternalSpec();
    const { contracts } = await loadRouteInputContracts();
    const missing = [];
    const unpublished = [];
    for (const [key, inputs] of getApiRouteInputs()) {
      if (!CORE_DOMAIN.test(key.split(' ')[1])) continue;
      const documented = operation(spec, key);
      const queryNames = new Set((documented.parameters ?? []).filter((param) => param.in === 'query').map((param) => param.name));
      for (const input of inputs) {
        if (!input.module) {
          unpublished.push(`${key} ${input.in}`);
          continue;
        }
        const derived = contracts.get(key);
        const ok = input.in === 'body'
          ? documented.requestBody !== undefined
          : (derived.parameters ?? []).every((param) => queryNames.has(param.name));
        if (!ok || documented['x-portos-contract-status'] !== 'modeled') missing.push(`${key} ${input.in}`);
      }
    }
    expect(missing).toEqual([]);
    expect(unpublished.sort()).toEqual([...UNPUBLISHED_CORE_INPUTS.keys()].sort());
    expect(operation(spec, 'POST /api/image-gen/generate').requestBody.content['multipart/form-data']).toBeDefined();
    const runway = operation(spec, 'POST /api/video-gen/runway-creative/generate').requestBody.content;
    expect(runway['application/json'].schema).toHaveProperty('anyOf');
    expect(runway['multipart/form-data'].schema).toMatchObject({
      required: ['kind', 'model', 'prompt', 'video'],
      properties: { video: { type: 'string', format: 'binary' } },
    });
  });

  it('publishes the same schema objects the routes validate with', async () => {
    const spec = await getInternalSpec();
    const body = (key) => operation(spec, key).requestBody.content['application/json'].schema;
    expect(body('POST /api/cos/jobs')).toEqual(published(createCosJobSchema));
    expect(body('POST /api/music-video')).toEqual(published(musicVideoProjectCreateRequestSchema));
    expect(body('POST /api/local-llm/llama-server/start')).toEqual(published(localLlmLlamaServerStartSchema));
    expect(operation(spec, 'GET /api/cos/jobs').parameters).toEqual([
      { name: 'view', in: 'query', required: false, schema: published(cosJobListQuerySchema).properties.view },
    ]);
  });

  it('publishes the gallery lookup body its factory handler validates', async () => {
    const spec = await getInternalSpec();
    expect(operation(spec, 'POST /api/image-gen/gallery/lookup').requestBody.content['application/json'].schema)
      .toEqual(published(galleryLookupSchema));
  });

  it('labels derived operations honestly and keeps hand-written summaries over them', async () => {
    const spec = await getInternalSpec();
    const derivedOnly = operation(spec, 'POST /api/cos/mind/annotations');
    expect(derivedOnly['x-portos-contract-status']).toBe('modeled');
    expect(derivedOnly.responses.default.description).toBe('Response shape is not yet modeled.');
    expect(derivedOnly.responses[400]['x-portos-error-codes']).toEqual(['VALIDATION_ERROR']);
    const primary = operation(spec, 'GET /api/cos/jobs');
    expect(primary.summary).toBe('List autonomous jobs');
    expect(primary.responses[200].description).toMatch(/stats/);
  });

  it('documents GET /api/tabletop summary projection and points callers to GET /api/tabletop/:id for full records', async () => {
    const spec = await getInternalSpec();
    const listOp = operation(spec, 'GET /api/tabletop');
    expect(listOp['x-portos-contract-status']).toBe('modeled');
    expect(listOp.description).toMatch(/GET \/api\/tabletop\/:id/);
    expect(listOp.description).toMatch(/components/);
    expect(listOp.description).toMatch(/rules/);
    expect((listOp.parameters ?? []).map((p) => p.name)).toEqual(expect.arrayContaining(['limit', 'offset']));
    const detailOp = operation(spec, 'GET /api/tabletop/:id');
    expect(detailOp['x-portos-contract-status']).toBe('modeled');
    expect(detailOp.responses[200].description).toMatch(/components.*rulebook.*rules/i);
  });

  it('agrees with the catalog about which operations are modeled', async () => {
    const spec = await getInternalSpec();
    const disagreements = buildApiCatalog({}).operations
      .filter((entry) => (operation(spec, `${entry.method} ${entry.path}`)['x-portos-contract-status'] === 'modeled') !== (entry.contractStatus === 'modeled'))
      .map((entry) => `${entry.method} ${entry.path}`);
    expect(disagreements).toEqual([]);
  });
});
