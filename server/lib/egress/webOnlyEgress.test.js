import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { startWebOnlyEgress } from './webOnlyEgress.js';

const open = [];
afterEach(async () => { await Promise.all(open.splice(0).map((close) => close())); });

const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  open.push(() => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }));
  return server.address().port;
};
const start = async (layers) => {
  const guard = await startWebOnlyEgress(layers);
  open.push(guard.close);
  return guard;
};
const connect = (guard, authority) => new Promise((resolve, reject) => {
  const { port, username, password } = new URL(guard.url);
  const req = http.request({
    host: '127.0.0.1', port, method: 'CONNECT', path: authority, agent: false,
    headers: { 'proxy-authorization': `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` },
  });
  req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
  req.on('error', reject);
  req.end();
});

describe('startWebOnlyEgress', () => {
  it('reaches a model gateway the user configured on a private address, and nothing else there', async () => {
    const gateway = await listen(http.createServer((_req, res) => res.end()));
    const other = await listen(http.createServer((_req, res) => res.end()));
    const guard = await start([{ ANTHROPIC_BASE_URL: `https://127.0.0.1:${gateway}/v1` }, null, { ANTHROPIC_BASE_URL: `https://127.0.0.1:${other}` }]);
    expect(guard.endpointHosts).toEqual(['127.0.0.1']);
    expect(await connect(guard, `127.0.0.1:${gateway}`)).toBe(200);
    expect(await connect(guard, `127.0.0.1:${other}`)).toBe(403);
  });

  it('sends the model connection through the user\'s proxy by name', async () => {
    const asked = [];
    const upstream = http.createServer();
    upstream.on('connect', (req, socket) => { asked.push(req.url); socket.on('error', () => {}); socket.end('HTTP/1.1 200 OK\r\n\r\n'); });
    const port = await listen(upstream);
    const guard = await start([{ HTTPS_PROXY: `http://127.0.0.1:${port}` }]);
    expect(guard.endpointHosts).toEqual([]);
    expect(await connect(guard, 'api.anthropic.com:443')).toBe(200);
    expect(asked).toEqual(['api.anthropic.com:443']);
  });

  it('listens on loopback only', async () => {
    const guard = await start([{}]);
    expect(new URL(guard.url).hostname).toBe('127.0.0.1');
    const socket = net.connect(Number(new URL(guard.url).port), '::1');
    await expect(once(socket, 'connect')).rejects.toMatchObject({ code: expect.stringMatching(/ECONNREFUSED|EADDRNOTAVAIL|ENETUNREACH/) });
  });

  it('does not start on a proxy setting it cannot honor', async () => {
    await expect(startWebOnlyEgress([{ HTTPS_PROXY: 'socks5://proxy.example.com' }])).rejects.toThrow(/http:\/\/ or https:\/\//);
  });
});
