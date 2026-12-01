import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { openCodingTrialRelay } from './codingTrialHarness.js';
import { verifyCodingTrialModel } from './codingTrialCandidates.js';

it('relays only pinned-model inference and strips credentials and redirects', async () => {
  const upstream = vi.fn((req, res) => {
    expect(req.headers.authorization).toBeUndefined();
    expect(req.headers['x-api-key']).toBeUndefined();
    res.writeHead(307, { location: 'https://example.com' }).end();
  });
  const server = createServer(upstream);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const relay = await openCodingTrialRelay({
    endpoint: `http://127.0.0.1:${server.address().port}`, harness: 'claude', model: 'example-model',
  });
  try {
    const post = (path, model) => fetch(`${relay.url}${path}`, {
      method: 'POST', body: JSON.stringify({ model }), headers: { Authorization: 'Bearer example', 'X-Api-Key': 'example' },
    });
    expect((await post('/api/delete', 'example-model')).status).toBe(404);
    expect((await post('/v1/messages', 'example-fallback')).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
    expect((await post('/v1/messages', 'example-model')).status).toBe(502);
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally {
    relay.close();
    server.close();
  }
});

it('requires local Ollama weights even when a cloud alias responds on loopback', async () => {
  const endpoint = { endpoint: 'http://localhost:11434', runtime: 'ollama', model: 'example-model' };
  const metadata = { model_info: { 'general.architecture': 'example' } };
  const fetcher = vi.fn();
  fetcher.mockResolvedValueOnce(Response.json({ ...metadata, remote_host: 'https://example.com' }));
  fetcher.mockResolvedValueOnce(Response.json(metadata));
  expect(await verifyCodingTrialModel(endpoint, fetcher)).toBe(false);
  expect(await verifyCodingTrialModel(endpoint, fetcher)).toBe(true);
  expect(fetcher).toHaveBeenCalledWith('http://localhost:11434/api/show', expect.objectContaining({
    method: 'POST', body: '{"model":"example-model"}',
  }), 5000);
});
