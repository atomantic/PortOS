import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { createTailcatIngressServer } from '../services/tailcatIngress.js';
import { Server } from '../lib/realtime/server.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cosToolRequestIdSchema } from '../lib/cos/cosToolContracts.js';

const mocks = vi.hoisted(() => ({
  getAgentContextManifest: vi.fn(),
  callAgentContextTool: vi.fn(),
}));

vi.mock('../services/agent/agentContextMcp.js', () => ({
  getAgentContextManifest: mocks.getAgentContextManifest,
  callAgentContextTool: mocks.callAgentContextTool,
}));

import agentContextMcpRoutes, { isAllowedAgentContextOrigin, isLoopbackAddress } from './agentContextMcp.js';

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/agent-context', agentContextMcpRoutes);
  app.use(errorMiddleware);
  return app;
};

const enabledManifest = {
  enabled: true,
  configurationValid: true,
  profile: 'metadata',
  scopes: ['navigation', 'workspaces'],
  actions: { readPortos: false, writePortos: false, manageEidoverse: false },
  tools: [{ name: 'context_profile', inputSchema: { type: 'object' } }],
};

const mcpPost = (body) => request(buildApp())
  .post('/api/agent-context/mcp')
  .set('Accept', 'application/json, text/event-stream')
  .send(body);

describe('agentContextMcp route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAgentContextManifest.mockResolvedValue(enabledManifest);
    mocks.callAgentContextTool.mockResolvedValue({ content: [{ type: 'text', text: '{}' }], structuredContent: {} });
  });

  it('recognizes loopback addresses and origins only', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('127.0.0.999')).toBe(false);
    expect(isLoopbackAddress('192.0.2.10')).toBe(false);
    expect(isAllowedAgentContextOrigin('http://localhost:5555')).toBe(true);
    expect(isAllowedAgentContextOrigin('https://example.com')).toBe(false);
  });

  it('serves a local manifest even while context is disabled', async () => {
    mocks.getAgentContextManifest.mockResolvedValue({ ...enabledManifest, enabled: false });
    const response = await request(buildApp()).get('/api/agent-context/manifest');
    expect(response.status).toBe(200);
    expect(response.body.enabled).toBe(false);
  });

  it('rejects remote Vite proxy clients while allowing direct and proxied local requests', async () => {
    const remoteManifest = await request(buildApp())
      .get('/api/agent-context/manifest')
      .set('X-PortOS-Dev-Proxy-Client-Address', '192.0.2.10');
    expect(remoteManifest.status).toBe(403);
    expect(remoteManifest.body.code).toBe('AGENT_CONTEXT_LOCAL_ONLY');

    const remoteMcp = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'ping' })
      .set('X-PortOS-Dev-Proxy-Client-Address', '192.0.2.10');
    expect(remoteMcp.status).toBe(403);
    expect(remoteMcp.body.code).toBe('AGENT_CONTEXT_LOCAL_ONLY');

    const directManifest = await request(buildApp()).get('/api/agent-context/manifest');
    expect(directManifest.status).toBe(200);

    const localProxyMcp = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'ping' })
      .set('X-PortOS-Dev-Proxy-Client-Address', '127.0.0.5');
    expect(localProxyMcp.status).toBe(200);
    expect(localProxyMcp.body.result).toEqual({});
  });

  it('rejects MCP calls while disabled and rejects non-loopback Origins', async () => {
    mocks.getAgentContextManifest.mockResolvedValue({ ...enabledManifest, enabled: false });
    const disabled = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(disabled.status).toBe(403);
    expect(disabled.body.code).toBe('AGENT_CONTEXT_DISABLED');

    mocks.getAgentContextManifest.mockResolvedValue(enabledManifest);
    const origin = await request(buildApp())
      .get('/api/agent-context/manifest')
      .set('Origin', 'https://example.com');
    expect(origin.status).toBe(403);
    expect(origin.body.code).toBe('AGENT_CONTEXT_ORIGIN_REJECTED');
  });

  it('implements initialize negotiation and stateless tools/list', async () => {
    const initialize = await mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Example Client', version: '1.0' } },
    });
    expect(initialize.status).toBe(200);
    expect(initialize.body.result.protocolVersion).toBe('2025-11-25');
    expect(initialize.body.result.capabilities.tools).toEqual({ listChanged: false });
    expect(initialize.body.result.serverInfo.name).toBe('PortOS Agent Tools');
    expect(initialize.body.result.instructions).toMatch(/semantic actions/i);

    const tools = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(tools.body.result.tools).toEqual(enabledManifest.tools);
  });

  it('dispatches tools/call and acknowledges notifications without a body', async () => {
    const called = await mcpPost({
      jsonrpc: '2.0',
      id: 'call-1',
      method: 'tools/call',
      params: { name: 'context_profile', arguments: {} },
    });
    expect(called.status).toBe(200);
    expect(mocks.callAgentContextTool).toHaveBeenCalledWith('context_profile', {}, {
      agentContext: {
        enabled: true,
        profile: 'metadata',
        scopes: ['navigation', 'workspaces'],
        actions: { readPortos: false, writePortos: false, manageEidoverse: false },
      },
    }, {
      requestId: expect.stringMatching(/^agent-mcp:/),
    });

    const notification = await mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notification.status).toBe(202);
    expect(notification.text).toBe('');
  });

  it('hashes quoted and base64 Idempotency-Key headers into stable schema-valid request IDs', async () => {
    const body = {
      jsonrpc: '2.0',
      id: 'call-idem',
      method: 'tools/call',
      params: { name: 'context_profile', arguments: {} },
    };
    for (const key of ['"quoted value"', 'YWJj+/==']) {
      await mcpPost(body).set('Idempotency-Key', key);
      await mcpPost(body).set('Idempotency-Key', key);
      const requestIds = mocks.callAgentContextTool.mock.calls
        .slice(-2)
        .map((call) => call[3].requestId);
      expect(requestIds[0]).toBe(requestIds[1]);
      expect(cosToolRequestIdSchema.safeParse(requestIds[0]).success).toBe(true);
      expect(requestIds[0]).toMatch(/^agent-mcp:idem:[a-f0-9]{32}$/);
    }
  });

  it('rejects oversized Idempotency-Key headers before dispatching a tool call', async () => {
    const response = await mcpPost({
      jsonrpc: '2.0',
      id: 'call-too-large',
      method: 'tools/call',
      params: { name: 'context_profile', arguments: {} },
    }).set('Idempotency-Key', 'x'.repeat(513));
    expect(response.status).toBe(400);
    expect(response.body.error).toEqual({ code: -32600, message: 'Invalid Idempotency-Key header' });
    expect(response.body.id).toBe('call-too-large');
    expect(mocks.callAgentContextTool).not.toHaveBeenCalled();
  });

  it('enforces transport headers and validated JSON-RPC envelopes', async () => {
    const accept = await request(buildApp())
      .post('/api/agent-context/mcp')
      .set('Accept', 'application/json')
      .send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(accept.status).toBe(406);

    const version = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'ping' })
      .set('MCP-Protocol-Version', '1900-01-01');
    expect(version.status).toBe(400);

    const invalid = await mcpPost({ jsonrpc: '2.0', method: 42 });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe(-32600);
  });

  it('returns 405 for unsupported GET transport', async () => {
    const response = await request(buildApp()).get('/api/agent-context/mcp');
    expect(response.status).toBe(405);
    expect(response.headers.allow).toBe('POST');
  });
});

it('denies remote ingress MCP even without Origin or with forged locality headers', async () => {
  mocks.callAgentContextTool.mockClear();
  mocks.getAgentContextManifest.mockResolvedValue(enabledManifest);
  const app = buildApp();
  app.get('/api/system/health', (_req, res) => res.json({ status: 'ok' }));
  const { server } = createTailcatIngressServer(app);
  const io = new Server(server);
  // Engine.IO wraps the request listener; the remote marker must survive it.
  const ingress = server.listeners('request')[0];
  expect((await request(ingress).get('/api/system/health')).body).toEqual({ status: 'ok' });
  const response = await request(ingress).post('/api/agent-context/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('X-Forwarded-For', '127.0.0.1')
    .set('X-PortOS-Local', 'true')
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'context_profile', arguments: {} } });
  expect(response.status).toBe(403);
  expect(response.body.code).toBe('AGENT_CONTEXT_LOCAL_ONLY');
  expect(mocks.callAgentContextTool).not.toHaveBeenCalled();
  const direct = await request(app).get('/api/agent-context/manifest');
  expect(direct.status).toBe(200);
  io.close();
});
