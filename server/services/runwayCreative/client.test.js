import { afterEach, describe, expect, it, vi } from 'vitest';
import { openCreativeMcp, RUNWAY_CREATIVE_RESOURCE } from './client.js';

afterEach(() => vi.unstubAllGlobals());

describe('Runway Creative MCP wire protocol', () => {
  it('negotiates a session and accepts a matching streamed RPC result', async () => {
    const remote = vi.fn(async (_url, request) => {
      if (request.method === 'DELETE') return new Response(null, { status: 204 });
      const { id, method } = JSON.parse(request.body);
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (method === 'initialize') return Response.json(
        { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } },
        { headers: { 'Mcp-Session-Id': 'test-session' } },
      );
      const result = { tools: ['generate_video', 'list_models', 'get_model', 'generate_speech', 'run_workflow'].map(name => ({ name })) };
      const data = (message) => `data: ${JSON.stringify(message)}\r\n\r\n`;
      return new Response(data({ jsonrpc: '2.0', id: id + 1, result: {} }) + data({ jsonrpc: '2.0', id, result }), {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', remote);
    const client = await openCreativeMcp('test-bearer');
    expect(await client.listTools()).toEqual([{ name: 'generate_video' }, { name: 'list_models' }, { name: 'get_model' }, { name: 'generate_speech' }]);
    await expect(client.call('run_workflow', {})).rejects.toThrow('Unsupported');
    await client.close();
    expect(remote.mock.calls[2]).toEqual([
      RUNWAY_CREATIVE_RESOURCE,
      expect.objectContaining({ redirect: 'error', headers: expect.objectContaining({
        Authorization: 'Bearer test-bearer', 'Mcp-Session-Id': 'test-session', 'MCP-Protocol-Version': '2025-06-18',
      }) }),
    ]);
    expect(remote).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['rejected tool result', { result: { isError: true, content: [{ type: 'text', text: 'Content moderation blocked the input image.' }] } }, 'rejected the request'],
    ['JSON-RPC error', { error: { code: -32602, message: 'Content moderation blocked the input image.' } }, 'did not return a valid result'],
  ])('keeps Runway\'s reason from a %s', async (_name, reply, lead) => {
    vi.stubGlobal('fetch', vi.fn(async (_url, request) => {
      const { id, method } = JSON.parse(request.body);
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: '2.0', id, ...(method === 'initialize' ? { result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } } : reply) });
    }));
    const client = await openCreativeMcp('test-bearer');
    await expect(client.call('generate_video', {})).rejects.toThrow(
      new RegExp(`${lead}.*Moderation refusal: Content moderation blocked the input image\\. Change the prompt`),
    );
  });

  it('fails closed on an invalid token', async () => {
    const remote = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', remote);
    await expect(openCreativeMcp('expired')).rejects.toMatchObject({ code: 'RUNWAY_CREATIVE_RECONNECT' });
    expect(remote).toHaveBeenCalledTimes(1);
  });

  // The credit ledger refunds a quote only for an answer Runway definitely did not act on.
  it.each([
    ['a tool rejection', () => ({ isError: true }), true],
    ['a server error', () => new Response(null, { status: 502 }), false],
  ])('marks whether %s refused the call', async (_label, reply, refused) => {
    vi.stubGlobal('fetch', vi.fn(async (_url, request) => {
      const { id, method } = JSON.parse(request.body);
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } });
      const result = reply();
      return result instanceof Response ? result : Response.json({ jsonrpc: '2.0', id, result });
    }));
    const client = await openCreativeMcp('test-bearer');
    await expect(client.call('generate_video', {})).rejects.toMatchObject({ refused });
  });
});
