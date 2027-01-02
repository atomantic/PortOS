import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';

// Drive the docs route off a controllable settings mock so we can flip exposure.
let store = {};
vi.mock('../services/settings.js', async () => ({
  getSettings: vi.fn(async () => ({ ...store })),
  settingsEvents: new (await import('node:events')).EventEmitter(),
}));
// A password is set and one synthetic session is valid; the real gate decides.
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isAuthEnabled: vi.fn(async () => true),
  verifyRequestSessionIdentity: vi.fn(async (req) => (req.headers.authorization === 'Bearer synthetic-session'
    ? { kind: 'session', sessionId: null, label: null }
    : null)),
}));

import apiDocsRoutes from './apiDocs.js';
import { authGate } from '../services/authGate.js';
import { OPENAPI_VERSION } from '../lib/openapiDowngrade.js';
import { getRunningVersion } from '../lib/runningVersion.js';
import { buildInternalOpenApiSpec } from '../lib/openapiSpec.js';
import { buildApiCatalog, expressPathToOpenApiPath } from '../lib/apiCatalog.js';
import { openapiSubsetQuerySchema } from '../lib/openapiSubsetValidation.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const buildApp = () => {
  const app = express();
  app.use('/api/api-docs', apiDocsRoutes);
  app.use(errorMiddleware);
  return app;
};

describe('GET /api/api-docs/openapi.json', () => {
  beforeEach(() => { store = {}; });

  it('returns an empty-paths 3.0.3 spec when nothing exposed', async () => {
    const res = await request(buildApp()).get('/api/api-docs/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.0.3');
    expect(Object.keys(res.body.paths)).toHaveLength(0);
    expect(res.body.info.version).not.toBe('0.0.0'); // real package.json version
  });

  it('documents voice paths and ignores retired exposure settings', async () => {
    store = {
      apiAccess: { voice: { exposed: true, requireAuth: false }, sdapi: { exposed: true, requireAuth: false } },
      imageGen: { expose: { a1111: true } },
    };
    const res = await request(buildApp()).get('/api/api-docs/openapi.json');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.paths).some((path) => path.startsWith('/sdapi/'))).toBe(false);
    expect(res.body.paths['/api/voice/public/synthesize']).toBeDefined();
    expect(res.body.paths['/api/voice/public/synthesize'].post.security).toEqual([]);
  });

  it('derives the server URL from the request Host header', async () => {
    store = { apiAccess: { voice: { exposed: true, requireAuth: false } } };
    const res = await request(buildApp()).get('/api/api-docs/openapi.json');
    expect(res.body.servers[0].url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('serves the complete internal spec independently of public exposure', async () => {
    const res = await request(buildApp()).get('/api/api-docs/internal/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body.paths['/api/cos/mind/tools'].get).toBeDefined();
    expect(Object.keys(res.body.paths).some((path) => path.startsWith('/sdapi/'))).toBe(false);
    const works = res.body.paths['/api/writers-room/works'].get;
    expect(works.parameters.find(param => param.name === 'limit').schema.maximum).toBe(100);
    expect(works.parameters.some(param => param.name === 'cursor')).toBe(true);
    expect(works.responses[200].content['application/json'].schema.anyOf).toHaveLength(2);
    expect(works.responses[409]['x-portos-error-codes']).toContain('CURSOR_EXPIRED');
    expect(Object.keys(res.body.paths).length).toBeGreaterThan(1000);
  });

  it('serves searchable catalog metadata and registry cards', async () => {
    const res = await request(buildApp()).get('/api/api-docs/catalog.json');
    expect(res.status).toBe(200);
    expect(res.body.stats.operations).toBeGreaterThan(2000);
    expect(res.body.stats.specVersion).toBe(getRunningVersion());
    expect(res.body.stats.openApiVersion).toBe(OPENAPI_VERSION);
    expect(res.body.operations[0].contractStatus).toMatch(/modeled|generated/);
    expect(res.body.externallyExposableApis.map((entry) => entry.id)).toEqual(['voice']);
  });

  it('documents weight downloads as POST mutations alongside read-only GET status', async () => {
    const res = await request(buildApp()).get('/api/api-docs/catalog.json');
    for (const path of [
      '/api/image-gen/models/:modelId/download', '/api/video-gen/models/:modelId/download',
      '/api/video-gen/ic-loras/:mode/download', '/api/video-gen/text-encoders/:id/download',
      '/api/video-gen/text-encoder/download',
    ]) {
      const operations = res.body.operations.filter(operation => operation.path === path);
      expect(operations.find(operation => operation.method === 'GET')).toMatchObject({ sideEffect: 'read' });
      expect(operations.find(operation => operation.method === 'POST')).toMatchObject({ sideEffect: 'write' });
    }
  });

  it('serves the generated Socket.IO catalog and AsyncAPI 3 document', async () => {
    const events = await request(buildApp()).get('/api/api-docs/events.json');
    expect(events.status).toBe(200);
    expect(events.body.stats.events).toBeGreaterThan(100);
    expect(events.body.events.some((event) => event.event === 'cos:mind:event')).toBe(true);
    expect(events.body.events.find(event => event.event === 'usage:native-history-updated')).toMatchObject({
      contractStatus: 'modeled',
      payloadSchemas: { 'server-to-client': { type: 'object', properties: {}, additionalProperties: false } },
    });

    const asyncapi = await request(buildApp()).get('/api/api-docs/asyncapi.json');
    expect(asyncapi.status).toBe(200);
    expect(asyncapi.body.asyncapi).toBe('3.0.0');
    expect(Object.values(asyncapi.body.channels).some((channel) => channel.address === 'shell:start')).toBe(true);
  });

  it('serves the minimized semantic tool resource', async () => {
    const res = await request(buildApp()).get('/api/api-docs/tools.min.json');
    expect(res.status).toBe(200);
    expect(res.body.type).toBe('portos_tool_resource');
    expect(res.body.source.version).toBe('3.0.3');
    expect(res.body.tools.map((tool) => tool.name)).toEqual([
      'media.search-footage', 'devtools.video-download.analyze', 'voice.synthesize', 'voice.list-voices', 'voice.list-engines',
    ]);
    expect(res.body.errors.some((error) => error.code === 'VALIDATION_ERROR')).toBe(true);
  });
});

const FINISHING = '/api/writers-room/works/{id}/versions/{draftId}/finishing';

describe('GET /api/api-docs/internal/openapi.json — one call at a time (#28338)', () => {
  beforeEach(() => { store = {}; });

  const get = (query = {}) => request(buildApp()).get(`/api/api-docs/internal/openapi.json?${new URLSearchParams(query)}`);

  it('answers one operation by path and method, in either parameter spelling', async () => {
    const res = await get({ path: '/api/writers-room/works/:id/versions/:draftId/finishing', method: 'PUT' });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.paths)).toEqual([FINISHING]);
    expect(Object.keys(res.body.paths[FINISHING])).toEqual(['put']);
    expect(res.body.tags.map((tag) => tag.name)).toEqual(['writers-room']);
    const published = JSON.stringify(res.body);
    expect(published.length).toBeLessThan(40_000);
    expect(published).toContain('"film-burn"');
    expect(published).not.toContain('"$ref"');
    expect((await get({ path: `${FINISHING}/`, method: 'put' })).body.paths).toEqual(res.body.paths);
  });

  it('describes every field of a shot and of its text, in the full save and the partial one', async () => {
    const res = await get({ path: FINISHING });
    for (const method of ['put', 'patch']) {
      const body = res.body.paths[FINISHING][method].requestBody.content['application/json'].schema;
      let shot = body.properties.shots.additionalProperties;
      shot = shot.anyOf?.[0] ?? shot;
      const fields = { ...shot.properties, ...shot.properties.textEffect.properties };
      expect(Object.keys(fields).length, method).toBeGreaterThan(30);
      expect(Object.keys(fields).filter((field) => !fields[field].description), method).toEqual([]);
    }
  });

  it('describes every field of each Film shot edit', async () => {
    const path = '/api/writers-room/works/{id}/versions/{draftId}/shot-edits';
    const body = (await get({ path })).body.paths[path].post.requestBody.content['application/json'].schema;
    const edits = body.properties.edits.items.oneOf ?? body.properties.edits.items.anyOf;
    expect(edits).toHaveLength(8);
    const fields = [body, ...edits].flatMap(({ properties }) => Object.entries(properties));
    expect(fields.filter(([, field]) => !field.description).map(([name]) => name)).toEqual([]);
  });

  it('answers a path prefix or a tag, and the filters combine', async () => {
    const full = (await get()).body;
    const prefix = (await get({ prefix: '/api/writers-room/works/:id/versions' })).body;
    expect(Object.keys(prefix.paths)).toContain(FINISHING);
    expect(Object.keys(prefix.paths).every((path) => path === '/api/writers-room/works/{id}/versions'
      || path.startsWith('/api/writers-room/works/{id}/versions/'))).toBe(true);

    const tagged = (await get({ tag: 'writers-room', method: 'put' })).body;
    expect(tagged.paths[FINISHING].put).toEqual(full.paths[FINISHING].put);
    const operations = Object.values(tagged.paths).flatMap((item) => Object.entries(item));
    expect(operations.every(([method, operation]) => method === 'put' && operation.tags[0] === 'writers-room')).toBe(true);
  });

  it('accepts every mounted route path, as Express and as OpenAPI spell it', () => {
    const mounted = buildApiCatalog(store).operations.map((operation) => operation.path);
    const paths = [...mounted, ...mounted.map(expressPathToOpenApiPath)];
    expect(paths.filter((path) => !openapiSubsetQuerySchema.safeParse({ path }).success)).toEqual([]);
  });

  it('refuses a path built to make a backtracking pattern hang, at once', async () => {
    const path = `/${':aaaaaaaa'.repeat(30)}!`;
    const started = performance.now();
    expect(openapiSubsetQuerySchema.safeParse({ path }).success).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
    expect((await get({ path })).status).toBe(400);
    expect((await get({ prefix: path })).status).toBe(400);
  });

  it('answers 404 with close paths, never an empty document', async () => {
    const res = await get({ path: '/api/writers-room/works/:id/versions/:draftId/finish' });
    expect(res.status).toBe(404);
    expect(res.body.error).toContain(FINISHING);
    expect(res.body.error.split('Closest paths: ')[1].split(', ')).toHaveLength(5);
    const method = await get({ path: FINISHING, method: 'delete' });
    expect(method.status).toBe(404);
    expect(method.body.error).toContain('put');
    expect((await get({ prefix: '/api/nothing-here' })).status).toBe(404);
  });

  it('refuses input that is not a path, a method or a known tag', async () => {
    for (const query of [{ path: 'writers-room' }, { path: '/api/x?limit=1' }, { prefix: '/api/(a+)+' },
      { method: 'trace' }, { tag: 'no-such-tag' }]) {
      expect((await get(query)).status, JSON.stringify(query)).toBe(400);
    }
    expect((await request(buildApp()).get('/api/api-docs/internal/openapi.json?path=/api/a&path=/api/b')).status).toBe(400);
  });

  it('stays behind the password gate', async () => {
    const app = express();
    app.use(authGate);
    app.use('/api/api-docs', apiDocsRoutes);
    const url = `/api/api-docs/internal/openapi.json?${new URLSearchParams({ path: FINISHING })}`;
    expect((await request(app).get(url)).status).toBe(401);
    expect((await request(app).get(url).set('Authorization', 'Bearer synthetic-session')).status).toBe(200);
  });

  it('keeps the unfiltered document as the builder makes it', async () => {
    const res = await request(buildApp()).get('/api/api-docs/internal/openapi.json');
    const built = await buildInternalOpenApiSpec(store, { baseUrl: res.body.servers[0].url, version: getRunningVersion() });
    expect(res.text).toBe(JSON.stringify(built));
  });
});

describe('GET /api/api-docs/internal/openapi.json — provider contracts (#24436)', () => {
  it('publishes the active provider as nullable and PUT /bootstraps with a request body', async () => {
    const res = await request(buildApp()).get('/api/api-docs/internal/openapi.json');
    const active = res.body.paths['/api/providers/active'].get.responses[200].content['application/json'].schema;
    expect(active.nullable).toBe(true);
    const bootstraps = res.body.paths['/api/providers/bootstraps'].put;
    expect(bootstraps.requestBody.required).toBe(true);
    expect(bootstraps.requestBody.content['application/json'].schema).toBeDefined();
  });
});
