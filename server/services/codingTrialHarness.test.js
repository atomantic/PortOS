import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { openCodingTrialRelay, resolveCodingTrialExecutable } from './codingTrialHarness.js';
import { verifyCodingTrialModel } from './codingTrialCandidates.js';
import { localServerKeyForUrl } from '../lib/localServerKeys.js';

vi.mock('../lib/localServerKeys.js', async (importOriginal) => ({
  ...await importOriginal(), localServerKeyForUrl: vi.fn(() => ''),
}));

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

it('sends the key of a server PortOS launched to it, in place of what the harness sent', async () => {
  localServerKeyForUrl.mockReturnValueOnce('portos-local-example');
  let sent;
  const server = createServer((req, res) => {
    sent = req.headers.authorization;
    res.writeHead(200).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const relay = await openCodingTrialRelay({ endpoint, harness: 'claude', model: 'example-model' });
  try {
    await fetch(`${relay.url}/v1/messages`, {
      method: 'POST', body: JSON.stringify({ model: 'example-model' }), headers: { Authorization: 'Bearer example' },
    });
    expect(sent).toBe('Bearer portos-local-example');
    expect(localServerKeyForUrl).toHaveBeenLastCalledWith(endpoint);
  } finally {
    await relay.close();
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

it('verifies a keyed PortOS server with its key', async () => {
  localServerKeyForUrl.mockReturnValueOnce('portos-local-example');
  const fetcher = vi.fn(async () => Response.json({ data: [{ id: 'example-model' }] }));
  expect(await verifyCodingTrialModel({ endpoint: 'http://127.0.0.1:8003', runtime: 'omlx', model: 'example-model' }, fetcher)).toBe(true);
  expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:8003/v1/models', { headers: { Authorization: 'Bearer portos-local-example' } }, 5000);
});

it('refuses an interpreter wrapper before a coding trial can occupy the accelerator', async () => {
  const root = await mkdtemp(join(tmpdir(), 'portos-trial-cli-test-'));
  try {
    const command = join(root, 'opencode');
    await writeFile(command, '#!/usr/bin/env node\n', { mode: 0o700 });
    await expect(resolveCodingTrialExecutable({ command, harness: 'opencode' }))
      .rejects.toMatchObject({ code: 'CODING_TRIAL_HARNESS_UNAVAILABLE', message: expect.stringContaining('Script wrappers') });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
