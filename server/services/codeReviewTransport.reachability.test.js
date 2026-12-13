import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';

vi.mock('./lmStudioManager.js', () => ({ getBaseUrl: vi.fn() }));
vi.mock('./ollamaManager.js', () => ({ getBaseUrl: vi.fn() }));
vi.mock('./mtplxServerManager.js', () => ({ getMtplxServerEndpoint: vi.fn() }));

const { getLocalReviewerReachability } = await import('./codeReviewTransport.js');
const ollama = await import('./ollamaManager.js');
const lmstudio = await import('./lmStudioManager.js');
const mtplx = await import('./mtplxServerManager.js');

const servers = [];
const listen = (handler) => new Promise((resolve) => {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
});
const closedPort = async () => {
  const url = await listen(() => {});
  const server = servers.pop();
  await new Promise((resolve) => server.close(resolve));
  return url;
};

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(servers.splice(0).map((server) => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  }));
});

describe('getLocalReviewerReachability', () => {
  it('reports answering, refused, hung and unresolvable backends at their live endpoints', async () => {
    const paths = [];
    const answering = await listen((req, res) => {
      paths.push(req.url);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'example-model' }] }));
    });
    const hung = await listen(() => {});
    ollama.getBaseUrl.mockReturnValue(answering);
    lmstudio.getBaseUrl.mockReturnValue(await closedPort());
    mtplx.getMtplxServerEndpoint.mockResolvedValue(`${hung}/v1`);

    const result = await getLocalReviewerReachability(['ollama', 'lmstudio', 'mtplx', 'codex', 'ollama'], { timeoutMs: 300 });

    expect(result).toEqual({ ollama: true, lmstudio: false, mtplx: null });
    expect(paths).toEqual(['/v1/models']);

    mtplx.getMtplxServerEndpoint.mockRejectedValue(new Error('daemon state unreadable'));
    expect(await getLocalReviewerReachability(['mtplx'], { timeoutMs: 300 })).toEqual({ mtplx: null });
  });

  it('probes nothing when no local reviewer is named', async () => {
    expect(await getLocalReviewerReachability(['codex', 'provider:example'])).toEqual({});
    expect(ollama.getBaseUrl).not.toHaveBeenCalled();
  });
});
