import { describe, it, expect } from 'vitest';
import { z } from './schema/index.js';
import { buildApiCatalog } from './apiCatalog.js';
import { API_OPERATION_CONTRACTS } from './apiOperationContracts.js';
import { buildInternalOpenApiSpec, buildOpenApiSpec } from './openapiSpec.js';
import { synthesizeBodySchema as routeSchema } from '../routes/voicePublic.js';
import { VALID_ENGINES } from './voiceEngines.js';
import { voiceSynthesizeBodySchema } from './apiContractSchemas.js';
import { pm2ProcessNameSchema } from './sharedSchemas.js';

const exposed = (apiAccess) => ({ apiAccess });

describe('buildOpenApiSpec', () => {
  it('produces a valid 3.1 envelope with security schemes', () => {
    const spec = buildOpenApiSpec({}, { baseUrl: 'https://host:5555', version: '1.2.3' });
    expect(spec.openapi).toBe('3.0.3');
    expect(spec.info.version).toBe('1.2.3');
    expect(spec.servers).toEqual([{ url: 'https://host:5555' }]);
    expect(spec.components.securitySchemes.bearerAuth).toBeDefined();
    expect(spec.components.securitySchemes.basicAuth).toBeDefined();
  });

  it('documents selected merged cleanup and its fail-closed request scope', () => {
    const spec = buildInternalOpenApiSpec({});
    const body = spec.paths['/api/git/cleanup-merged'].post.requestBody.content['application/json'].schema;
    expect(body.properties.branches).toMatchObject({ type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' } });
    expect(body.required).toEqual(['path']);
    expect(body.additionalProperties).toBe(false);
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
  it('documents every generated operation with unique operation ids', () => {
    const spec = buildInternalOpenApiSpec({}, { baseUrl: 'http://host:5555', version: '1.2.3' });
    const operations = Object.values(spec.paths).flatMap((pathItem) => Object.values(pathItem));
    expect(operations.length).toBeGreaterThan(2000);
    expect(new Set(operations.map((operation) => operation.operationId)).size).toBe(operations.length);
    expect(spec.paths['/api/apps/{id}'].delete.parameters).toContainEqual({
      name: 'id', in: 'path', required: true, schema: { type: 'string' },
    });
  });

  it('distinguishes detailed contracts from generated inventory', () => {
    const spec = buildInternalOpenApiSpec({}, {});
    expect(spec.paths['/api/voice/public/synthesize'].post['x-portos-contract-status']).toBe('modeled');
    expect(spec.paths['/api/voice/public/synthesize'].post.requestBody).toBeDefined();
    expect(spec.paths['/api/apps'].get['x-portos-contract-status']).toBe('generated');
    expect(spec.paths['/api/apps'].get.responses.default).toBeDefined();
  });

  it('documents the settings PATCH input envelope and allowed slice paths', () => {
    const spec = buildInternalOpenApiSpec({});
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

  it('models log endpoints with required path params, query params, pm2 schema, and error codes', () => {
    const spec = buildInternalOpenApiSpec({}, {});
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

  it('documents the review queue query from its route schema', () => {
    const spec = buildInternalOpenApiSpec({}, {});
    const reviewQueue = spec.paths['/api/review/queue'].get;
    expect(reviewQueue.parameters).toContainEqual(expect.objectContaining({
      name: 'view', in: 'query', required: false,
      schema: expect.objectContaining({
        enum: ['today', 'all', 'waiting', 'someday', 'history', 'snoozed'],
      }),
    }));
  });

  it('documents refusal responses on the voice synthesize endpoint', () => {
    const spec = buildInternalOpenApiSpec({}, {});
    expect(spec.paths['/api/voice/public/synthesize'].post.responses[403]).toMatchObject({
      'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'],
    });
  });
});
