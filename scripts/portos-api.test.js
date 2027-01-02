/**
 * portos-api CLI: argv parsing (the part an agent gets wrong silently — a body
 * that never reaches the request, or a path missing its /api prefix) and which
 * credential wins when both the spawn env and the key file are present.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createServer, request as httpRequest } from 'node:http';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

vi.mock('node:http', async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, request: vi.fn(original.request) };
});
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer, request as httpsRequest } from 'node:https';
import { PORTS } from '../server/lib/ports.js';
import { DISPOSABLE_ROOT_MARKER } from '../server/lib/dataRoot.js';
import { main, parseArgs, resolveCredentials } from './portos-api.js';
import { createPortosClient } from './portos-acp.js';

vi.mock('node:https', async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, request: vi.fn(original.request) };
});

describe.each([
  ['portos-api', (url, token) => main(['get', '/api/example'], {
    PORTOS_URL: url,
    PORTOS_API_TOKEN: token,
    PORTOS_AGENT_KEY_FILE: join(tmpdir(), 'portos-missing-key.json'),
  })],
  ['portos-acp', (url, token) => createPortosClient({ url, token }).json('GET', '/api/example')],
])('%s credential transport', (_name, send) => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it.each([
    ['http://127.0.0.1:5553', httpRequest],
    ['http://localhost:5553', httpRequest],
    ['http://[::1]:5553', httpRequest],
    ['https://peer.example.test:5555', httpsRequest],
  ])('sends credentials to %s', async (url, transport) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(transport).mockImplementationOnce((_target, _options, onResponse) => {
      const request = new EventEmitter();
      request.end = () => {
        const response = Readable.from([Buffer.from('{}')]);
        response.statusCode = 200;
        onResponse(response);
      };
      return request;
    });

    await send(url, 'synthetic-token');
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      new URL('/api/example', url),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer synthetic-token' }) }),
      expect.any(Function),
    );
  });

  it('refuses remote HTTP before opening a connection', async () => {
    await expect(send('http://peer.example.test:5555', 'synthetic-token')).rejects.toThrow(/Use https:\/\/ in PORTOS_URL/);
    expect(httpRequest).not.toHaveBeenCalled();
    expect(httpsRequest).not.toHaveBeenCalled();
  });
});



// Synthetic TLS material; used only by isolated loopback fixtures.
const TLS_KEY = '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgsmTM3L/sbDmQbdMy\nhB0Cr2yvl2GrcWmbQM+zu8RjsFyhRANCAASSt8pu/qVh51sOU9YpdzAkKufDGjbq\n4HHPRUwKYqQlDM2fVIKOqO+NqjyOlCiBX21gzbnYU057iXRVJZgEH8jH\n-----END PRIVATE KEY-----\n';
const TLS_CERT = '-----BEGIN CERTIFICATE-----\nMIIBfTCCASKgAwIBAgIURm+4Ws6hBxzNDDslU4mibL+EV3QwCgYIKoZIzj0EAwIw\nJDEiMCAGA1UEAwwZc3ludGhldGljLXBvcnRvcy1hcGkudGVzdDAeFw0yNjEwMTcw\nMTU3NDlaFw0zNjEwMTQwMTU3NDlaMCQxIjAgBgNVBAMMGXN5bnRoZXRpYy1wb3J0\nb3MtYXBpLnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASSt8pu/qVh51sO\nU9YpdzAkKufDGjbq4HHPRUwKYqQlDM2fVIKOqO+NqjyOlCiBX21gzbnYU057iXRV\nJZgEH8jHozIwMDAdBgNVHQ4EFgQUk3SePqT2M4mcfL9y9Y8MhK226oswDwYDVR0T\nAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNJADBGAiEAsh5/nlEF2WXrJGDsdm2NrD81\nj5omkDkpxyJHHgjH8+wCIQD2U6RF+9aXsztQ/o27GH+/DZluuBgdNiQOVwK8nM0F\nfA==\n-----END CERTIFICATE-----\n';

describe('parseArgs', () => {
  it('builds a CoS task from the task shorthand', () => {
    const parsed = parseArgs(['task', 'Fix', 'the', 'upload', 'test', '--app', 'portos', '--priority', 'high']);
    expect(parsed).toMatchObject({ method: 'POST', path: '/api/cos/tasks' });
    expect(JSON.parse(parsed.body)).toEqual({ description: 'Fix the upload test', app: 'portos', priority: 'HIGH' });
  });

  it('prefixes /api, and reads inline, @file and stdin bodies', () => {
    expect(parseArgs(['get', 'cos/tasks'])).toEqual({ method: 'GET', path: '/api/cos/tasks', body: null });
    expect(parseArgs(['get', '/data/images/x.png']).path).toBe('/data/images/x.png');
    expect(parseArgs(['post', '/api/x', '{"a":1}']).body).toBe('{"a":1}');
    expect(parseArgs(['post', '/api/x', '@brief.json']).body).toEqual({ file: 'brief.json' });
    expect(parseArgs(['put', '/api/x', '-']).body).toEqual({ stdin: true });
  });

  it('rejects what it cannot send', () => {
    expect(() => parseArgs(['task'])).toThrow(/description/);
    expect(() => parseArgs(['task', 'x', '--priority', 'urgent'])).toThrow(/priority/);
    expect(() => parseArgs(['fetch', '/api/x'])).toThrow(/Unknown command/);
    expect(() => parseArgs(['post'])).toThrow(/needs a path/);
    for (const timeout of ['0', '-1', 'NaN', 'Infinity', '2147484']) {
      expect(() => parseArgs(['get', '/api/x', '--timeout', timeout])).toThrow(/--timeout/);
    }
    expect(() => parseArgs(['upload', '/api/tracks/library/upload', 'voice.wav', '--file-field'])).toThrow(/--file-field needs a value/);
    for (const value of ['', '   ', '--timeout']) {
      expect(() => parseArgs(['upload', '/api/tracks/library/upload', 'voice.wav', '--file-field', value])).toThrow(/--file-field must be a non-empty field name/);
    }
    expect(() => parseArgs(['upload', '/api/tracks/library/upload', 'voice.wav', '--bogus', 'x'])).toThrow(/Unknown upload flag/);
  });

  it('parses upload --file-field and defaults the multipart field name to file', () => {
    expect(parseArgs(['upload', '/api/video-gen/upload', 'clip.mp4'])).toEqual({
      method: 'POST', path: '/api/video-gen/upload', body: { upload: 'clip.mp4', fileField: 'file', fields: null },
    });
    expect(parseArgs(['upload', '/api/tracks/library/upload', 'voice.wav', '--file-field', 'track'])).toEqual({
      method: 'POST', path: '/api/tracks/library/upload', body: { upload: 'voice.wav', fileField: 'track', fields: null },
    });
  });

  it('accepts a seconds deadline for every command without putting it into the task body', () => {
    expect(parseArgs(['get', '/api/x', '--timeout', '3600']).timeoutMs).toBe(3_600_000);
    expect(parseArgs(['whoami', '--timeout', '10']).timeoutMs).toBe(10_000);
    const task = parseArgs(['task', 'Example task', '--timeout', '60']);
    expect(task.timeoutMs).toBe(60_000);
    expect(JSON.parse(task.body)).toEqual({ description: 'Example task' });
  });
});

describe('API request lifecycle', () => {
  let server;
  afterEach(async () => {
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('waits beyond five minutes for headers and body, then enforces and cleans up an explicit deadline', async () => {
    // Advance only the request deadline; a real local HTTP socket exercises the transport.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let received;
    const nextRequest = () => new Promise(resolve => { received = resolve; });
    server = createServer((request, response) => {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => received({ request, response, body: Buffer.concat(chunks).toString('utf8') }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = {
      PORTOS_URL: `http://127.0.0.1:${server.address().port}`,
      PORTOS_API_TOKEN: 'synthetic-agent-token',
      PORTOS_AGENT_KEY_FILE: join(tmpdir(), 'portos-missing-key.json'),
    };
    const incoming = nextRequest();
    let complete = false;
    const command = main(['post', '/api/example', '{"example":true}'], env).then(code => { complete = true; return code; });
    const { request, response, body } = await incoming;
    expect(request.headers.authorization).toBe('Bearer synthetic-agent-token');
    expect(request.headers['content-type']).toBe('application/json');
    expect(body).toBe('{"example":true}');
    await vi.advanceTimersByTimeAsync(300_001);
    expect(complete).toBe(false);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.write('{"done":');
    await vi.advanceTimersByTimeAsync(300_001);
    expect(complete).toBe(false);
    response.end('true}');
    await expect(command).resolves.toBe(0);
    expect(log).toHaveBeenCalledWith(JSON.stringify({ done: true }, null, 2));
    expect(vi.getTimerCount()).toBe(0);

    const stalled = nextRequest();
    const timeout = expect(main(['get', '/api/example', '--timeout', '30'], env))
      .rejects.toThrow('Request timed out after 30 seconds; server work may still be running.');
    const pending = await stalled;
    pending.response.writeHead(200);
    pending.response.write('unfinished body');
    await vi.advanceTimersByTimeAsync(30_000);
    await timeout;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delivers a JSON body on DELETE', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let seen;
    server = createServer((request, response) => {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => { seen = { method: request.method, body: Buffer.concat(chunks).toString('utf8') }; response.writeHead(204); response.end(); });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await expect(main(['delete', '/api/example', '{"key":"value"}'], {
      PORTOS_URL: `http://127.0.0.1:${server.address().port}`,
      PORTOS_AGENT_KEY_FILE: join(tmpdir(), 'portos-missing-key.json'),
    })).resolves.toBe(0);
    expect(seen).toEqual({ method: 'DELETE', body: '{"key":"value"}' });
  });

  it('uploads a file as multipart with default or custom --file-field and each top-level JSON key as a field', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const seen = [];
    server = createServer((request, response) => {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        seen.push({ url: request.url, type: request.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') });
        response.writeHead(204);
        response.end();
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const dir = await mkdtemp(join(tmpdir(), 'portos-api-upload-'));
    const env = {
      PORTOS_URL: `http://127.0.0.1:${server.address().port}`,
      PORTOS_AGENT_KEY_FILE: join(dir, 'missing-key.json'),
    };
    try {
      await writeFile(join(dir, 'clip.mp4'), 'example-bytes');
      await writeFile(join(dir, 'voice.wav'), 'audio-bytes');
      await expect(main(['upload', '/video-gen/upload', join(dir, 'clip.mp4'), '{"target":{"kind":"film"}}'], env)).resolves.toBe(0);
      await expect(main(['upload', '/api/tracks/library/upload', join(dir, 'voice.wav'), '--file-field', 'track'], env)).resolves.toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(seen[0].url).toBe('/api/video-gen/upload');
    expect(seen[0].type).toMatch(/^multipart\/form-data; boundary=/);
    expect(seen[0].body).toContain('name="target"\r\n\r\n{"kind":"film"}');
    expect(seen[0].body).toContain('name="file"; filename="clip.mp4"');
    expect(seen[0].body).toContain('example-bytes');
    expect(seen[1].url).toBe('/api/tracks/library/upload');
    expect(seen[1].type).toMatch(/^multipart\/form-data; boundary=/);
    expect(seen[1].body).toContain('name="track"; filename="voice.wav"');
    expect(seen[1].body).toContain('audio-bytes');
  });

  it('describes one call on one line, and fails with the server\'s message for a wrong path', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen = [];
    server = createServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      seen.push([request.method, url.pathname, Object.fromEntries(url.searchParams)]);
      const found = url.searchParams.get('method') === 'put';
      response.writeHead(found ? 200 : 404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(found
        ? { openapi: '3.0.3', paths: { '/api/items/{id}': { put: { summary: 'Save one item' } } } }
        : { error: 'Closest paths: /api/items/{id}' }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = {
      PORTOS_URL: `http://127.0.0.1:${server.address().port}`,
      PORTOS_AGENT_KEY_FILE: join(tmpdir(), 'portos-missing-key.json'),
    };

    await expect(main(['describe', 'put', '/items/:id'], env)).resolves.toBe(0);
    expect(seen).toEqual([['GET', '/api/api-docs/internal/openapi.json', { path: '/api/items/:id', method: 'put' }]]);
    expect(log.mock.calls).toEqual([['{"method":"PUT","path":"/api/items/{id}","summary":"Save one item"}']]);
    await expect(main(['describe', 'get', '/items/:id'], env)).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Closest paths'));
    expect(() => parseArgs(['describe', '/items'])).toThrow('describe needs');
  });

  it('identifies a rejected injected token without falling back to a working Agent API key or printing either', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = await mkdtemp(join(tmpdir(), 'portos-api-rejection-'));
    const file = join(dir, 'agent-key.json');
    const requests = [];
    server = createServer((request, response) => {
      requests.push(request.headers.authorization);
      const accepted = request.headers.authorization === 'Bearer synthetic-working-key';
      response.writeHead(accepted ? 200 : 401, { 'Content-Type': 'application/json' });
      response.end(accepted ? '{"found":true}' : '{"code":"AUTH_REQUIRED"}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = { PORTOS_AGENT_KEY_FILE: file };
    try {
      await writeFile(file, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token: 'synthetic-working-key' }));
      await expect(main(['get', '/api/cos/agents/example'], { ...env, PORTOS_API_TOKEN: 'synthetic-rejected-token' })).resolves.toBe(1);
      expect(requests).toEqual(['Bearer synthetic-rejected-token']);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('selected PORTOS_API_TOKEN credential; the API responded'));
      expect(error).toHaveBeenCalledWith(expect.stringContaining('no fallback was attempted'));
      expect(error).toHaveBeenCalledWith(expect.stringContaining('shell_environment_policy.set.PORTOS_API_TOKEN'));
      expect(error.mock.calls.flat().join(' ')).not.toMatch(/synthetic-rejected-token|synthetic-working-key/);
      await expect(main(['get', '/api/cos/agents/example'], env)).resolves.toBe(0);
      expect(requests).toEqual(['Bearer synthetic-rejected-token', 'Bearer synthetic-working-key']);
      expect(log).toHaveBeenCalledWith(JSON.stringify({ found: true }, null, 2));
      error.mockClear();
      await writeFile(file, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token: 'synthetic-rejected-key' }));
      await expect(main(['get', '/api/cos/agents/example'], env)).resolves.toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('selected Agent API key credential; the API responded'));
      expect(error.mock.calls.flat().join(' ')).not.toContain('shell_environment_policy.set.PORTOS_API_TOKEN');
      expect(error.mock.calls.flat().join(' ')).not.toContain('synthetic-rejected-key');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports a refusal and missing credentials without presenting it as a transport failure', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    server = createServer((_request, response) => {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end('{"code":"AUTH_REQUIRED"}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await expect(main(['whoami'], {
      PORTOS_URL: `http://127.0.0.1:${server.address().port}`,
      PORTOS_AGENT_KEY_FILE: join(tmpdir(), 'portos-missing-key.json'),
    })).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith('❌ portos-api: GET /api/auth/whoami → 401');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('AUTH_REQUIRED'));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('No credential found'));
  });
});

describe('resolveCredentials', () => {
  let dir;
  afterEach(async () => {
    vi.unstubAllEnvs();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('reads the key file, with PORTOS_API_TOKEN and PORTOS_URL taking precedence', async () => {
    dir = await mkdtemp(join(tmpdir(), 'portos-api-cli-'));
    const file = join(dir, 'agent-key.json');
    await writeFile(file, JSON.stringify({ url: 'http://127.0.0.1:5553/', token: 'from-file' }));

    await expect(resolveCredentials({ PORTOS_AGENT_KEY_FILE: file }))
      .resolves.toEqual({ url: 'http://127.0.0.1:5553', token: 'from-file' });
    await expect(resolveCredentials({ PORTOS_AGENT_KEY_FILE: file, PORTOS_API_TOKEN: 'spawned', PORTOS_URL: 'http://127.0.0.1:9' }))
      .resolves.toEqual({ url: 'http://127.0.0.1:9', token: 'spawned' });
  });

  it('falls back to the default URL and no token without a key file', async () => {
    dir = await mkdtemp(join(tmpdir(), 'portos-api-no-cert-'));
    await writeFile(join(dir, DISPOSABLE_ROOT_MARKER), 'test fixture');
    vi.stubEnv('PORTOS_DATA_ROOT', dir);
    await expect(resolveCredentials({ PORTOS_AGENT_KEY_FILE: join(dir, 'missing-key.json') }))
      .resolves.toEqual({ url: `http://127.0.0.1:${PORTS.API}`, token: null });
  });
});


describe('local install URL selection', () => {
  let root;
  const servers = [];
  const listen = async (server) => {
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return server.address().port;
  };
  const setup = async (tls = false) => {
    root = await mkdtemp(join(tmpdir(), 'portos-api-config-'));
    await writeFile(join(root, DISPOSABLE_ROOT_MARKER), 'test fixture');
    vi.stubEnv('PORTOS_DATA_ROOT', root);
    await mkdir(join(root, 'data/certs'), { recursive: true });
    if (tls) {
      await writeFile(join(root, 'data/certs/cert.pem'), TLS_CERT);
      await writeFile(join(root, 'data/certs/key.pem'), TLS_KEY);
    }
    return { PORTOS_AGENT_KEY_FILE: join(root, 'missing-key.json'), PORTOS_API_TOKEN: 'synthetic-token' };
  };
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('reaches the configured TLS mirror and preserves credentials', async () => {
    const env = await setup(true);
    const seen = [];
    const port = await listen(createServer((req, res) => {
      seen.push({ path: req.url, auth: req.headers.authorization });
      res.end('{"authenticated":true}');
    }));
    await writeFile(join(root, '.env'), `PORTOS_HTTP_PORT=${port}\n`);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(main(['whoami'], env)).resolves.toBe(0);
    expect(seen).toEqual([{ path: '/api/auth/whoami', auth: 'Bearer synthetic-token' }]);
    await expect(resolveCredentials({ ...env, PORTOS_HTTP_PORT: '12345' }))
      .resolves.toMatchObject({ url: 'http://127.0.0.1:12345' });
    await expect(resolveCredentials({ ...env, PORTOS_HTTP_PORT: 'invalid' }))
      .resolves.toMatchObject({ url: `http://127.0.0.1:${port}` });
  });

  it('uses the shared defaults and treats unusable certificate files like the server', async () => {
    const env = await setup(true);
    await expect(resolveCredentials(env)).resolves.toMatchObject({ url: `http://127.0.0.1:${PORTS.API_LOCAL}` });
    await writeFile(join(root, 'data/certs/key.pem'), 'incomplete key');
    await expect(resolveCredentials({ ...env, PORT: String(PORTS.COS) })).resolves.toMatchObject({ url: `http://127.0.0.1:${PORTS.API}` });
  });

  it('keeps explicit and key-file URLs ahead of TLS-derived defaults without rewriting their audience', async () => {
    const env = await setup(true);
    await writeFile(env.PORTOS_AGENT_KEY_FILE, JSON.stringify({ url: 'https://peer.example.test:9443/', token: 'from-file' }));
    await expect(resolveCredentials(env)).resolves.toEqual({ url: 'https://peer.example.test:9443', token: 'synthetic-token' });
    await expect(resolveCredentials({ ...env, PORTOS_URL: 'https://explicit.example.test/' }))
      .resolves.toEqual({ url: 'https://explicit.example.test', token: 'synthetic-token' });
  });

  it('explains a local TLS-port reset without retrying or sending credentials to the mirror', async () => {
    const env = await setup(true);
    const tlsPort = await listen(createTlsServer({ key: TLS_KEY, cert: TLS_CERT }));
    const mirrorRequests = vi.fn();
    const mirrorPort = await listen(createServer((_req, res) => { mirrorRequests(); res.end('{}'); }));
    const config = { ...env, PORTOS_HTTP_PORT: String(mirrorPort), PORTOS_URL: `http://127.0.0.1:${PORTS.API}` };
    const resetRequest = () => {
      const request = new EventEmitter();
      request.end = () => queueMicrotask(() => request.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })));
      return request;
    };
    vi.mocked(httpRequest).mockImplementationOnce(resetRequest);
    await expect(main(['whoami'], config)).rejects.toThrow(`PORTOS_URL=http://127.0.0.1:${mirrorPort}`);
    vi.mocked(httpRequest).mockImplementationOnce(resetRequest);
    await expect(main(['whoami'], { ...config, PORTOS_API_TOKEN: '', PORTOS_URL: `http://external.example.test:${PORTS.API}` }))
      .rejects.toMatchObject({ code: 'ECONNRESET', message: 'socket hang up' });
    expect(mirrorRequests).not.toHaveBeenCalled();
    await expect(main(['whoami'], { ...config, PORTOS_URL: `http://127.0.0.1:${tlsPort}` })).rejects.toMatchObject({ code: 'ECONNRESET', message: 'socket hang up' });
  });
});


describe('FableLoom export CLI handoff', () => {
  it('passes exact ordered export options and rejects implicit or incompatible consent', () => {
    const parsed = parseArgs(['fableloom-export', 'preflight', 'loom/id', '--episodes', 'two,one', '--player', 'true', '--characters', 'true', '--voice', 'true', '--allow-draft', 'true', '--profile', 'web-720p']);
    expect(parsed.path).toBe('/api/fableloom/loom%2Fid/export/preflight');
    expect(JSON.parse(parsed.body)).toEqual({ episodeIds: ['two', 'one'], includePlayer: true, includeCharacters: true, includeVoice: true, allowDraft: true, mediaProfile: 'web-720p' });
    expect(() => parseArgs(['fableloom-export', 'start', 'loom', '--voice', 'true'])).toThrow(/characters/);
    expect(() => parseArgs(['fableloom-export', 'start', 'loom', '--allow-draft', 'yes'])).toThrow(/true or false/);
  });

  it('downloads protected ZIP bytes without printing the credential and refuses overwrite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'portos-export-cli-'));
    const output = join(dir, 'story.zip');
    const bytes = Buffer.from([80, 75, 3, 4, 0, 255, 128]);
    const received = [];
    const server = createServer((request, response) => {
      received.push({ path: request.url, authorization: request.headers.authorization });
      response.writeHead(200, { 'Content-Type': 'application/zip' }); response.end(bytes);
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = { PORTOS_URL: `http://127.0.0.1:${server.address().port}`, PORTOS_API_TOKEN: 'synthetic-export-token', PORTOS_AGENT_KEY_FILE: join(dir, 'absent') };
    try {
      expect(await main(['fableloom-export', 'download', 'loom', 'job', '--output', output], env)).toBe(0);
      expect(await readFile(output)).toEqual(bytes);
      expect(received[0]).toEqual({ path: '/api/fableloom/loom/export/job/download', authorization: 'Bearer synthetic-export-token' });
      expect(JSON.stringify(log.mock.calls)).not.toContain('synthetic-export-token');
      await expect(main(['fableloom-export', 'download', 'loom', 'job', '--output', output], env)).rejects.toMatchObject({ code: 'EEXIST' });
    } finally {
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
      log.mockRestore(); await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('job notepad CLI', () => {
  it('maps each action to its notepad route and rejects malformed invocations', () => {
    expect(parseArgs(['notepad', 'list', 'job-1'])).toMatchObject({ method: 'GET', path: '/api/cos/jobs/job-1/notepad', body: null });
    expect(parseArgs(['notepad', 'get', 'job-1', 'cursor'])).toMatchObject({ method: 'GET', path: '/api/cos/jobs/job-1/notepad/cursor' });
    expect(parseArgs(['notepad', 'delete', 'job-1', 'cursor'])).toMatchObject({ method: 'DELETE', path: '/api/cos/jobs/job-1/notepad/cursor' });
    expect(parseArgs(['notepad', 'clear', 'job-1'])).toMatchObject({ method: 'DELETE', path: '/api/cos/jobs/job-1/notepad' });
    expect(parseArgs(['notepad', 'set', 'job-1', 'cursor', '42'])).toMatchObject({ method: 'PUT', path: '/api/cos/jobs/job-1/notepad/cursor' });
    expect(() => parseArgs(['notepad', 'set', 'job-1', 'cursor'])).toThrow(/needs a value/);
    expect(() => parseArgs(['notepad', 'get', 'job-1'])).toThrow(/needs a key/);
    expect(() => parseArgs(['notepad', 'bogus', 'job-1'])).toThrow(/needs an action/);
    expect(() => parseArgs(['notepad', 'list', 'job-1', 'extra'])).toThrow(/Unexpected/);
  });

  it('sends raw text and file contents as a JSON { value } body', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'portos-notepad-cli-'));
    await writeFile(join(dir, 'note.txt'), 'line one\n"quoted"');
    const received = [];
    const server = createServer((request, response) => {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        received.push({ method: request.method, path: request.url, body: Buffer.concat(chunks).toString('utf8') });
        response.writeHead(200, { 'Content-Type': 'application/json' }); response.end('{}');
      });
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = { PORTOS_URL: `http://127.0.0.1:${server.address().port}`, PORTOS_API_TOKEN: 'synthetic-token', PORTOS_AGENT_KEY_FILE: join(dir, 'absent') };
    try {
      expect(await main(['notepad', 'set', 'job-1', 'cursor', '{"not":"json-body"}'], env)).toBe(0);
      expect(await main(['notepad', 'set', 'job-1', 'doc', `@${join(dir, 'note.txt')}`], env)).toBe(0);
      expect(received).toEqual([
        { method: 'PUT', path: '/api/cos/jobs/job-1/notepad/cursor', body: JSON.stringify({ value: '{"not":"json-body"}' }) },
        { method: 'PUT', path: '/api/cos/jobs/job-1/notepad/doc', body: JSON.stringify({ value: 'line one\n"quoted"' }) },
      ]);
    } finally {
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
      log.mockRestore(); await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('decide CLI', () => {
  const base = ['decide', '--question', 'Is this a bug report?', '--option', 'yes', '--option', 'no'];

  it('maps flags to the decide route, screens by default and never takes the text from argv', () => {
    expect(parseArgs(base)).toEqual({
      method: 'POST', path: '/api/local-llm/decide',
      body: { stdin: true, decide: { question: 'Is this a bug report?', options: ['yes', 'no'], untrusted: true } },
    });
    expect(parseArgs([...base, '--option', 'unclear', '--premise-file', 'note.txt', '--profile', 'fast', '--min-margin', '0.4', '--untrusted', 'false', '--timeout', '30'])).toEqual({
      method: 'POST', path: '/api/local-llm/decide', timeoutMs: 30_000,
      body: { file: 'note.txt', decide: { question: 'Is this a bug report?', options: ['yes', 'no', 'unclear'], untrusted: false, profile: 'fast', minMargin: 0.4 } },
    });
    // A flag-shaped value is a value: only an `--option` in flag position adds an option.
    expect(parseArgs(['decide', '--question', '--option', '--option', 'yes', '--option', 'no']).body.decide)
      .toMatchObject({ question: '--option', options: ['yes', 'no'] });
    expect(() => parseArgs(['decide', '--option', 'yes', '--option', 'no'])).toThrow(/needs --question/);
    // A registered decision brings its own wording.
    expect(parseArgs(['decide', '--decision', 'brain-destination', '--premise-file', 'note.txt', '--min-margin', '0.5'])).toEqual({
      method: 'POST', path: '/api/local-llm/decide',
      body: { file: 'note.txt', decide: { decisionId: 'brain-destination', untrusted: true, minMargin: 0.5 } },
    });
    for (const extra of [['--question', 'q'], ['--option', 'yes'], ['--profile', 'fast']]) {
      expect(() => parseArgs(['decide', '--decision', 'brain-destination', ...extra])).toThrow(/brings its own question, options and profile/);
    }
    expect(() => parseArgs(['decide', '--question', 'q', '--option', 'yes'])).toThrow(/needs at least two --option/);
    expect(() => parseArgs([...base, 'the text itself'])).toThrow(/--premise-file or stdin/);
    expect(() => parseArgs([...base, '--premise', 'the text itself'])).toThrow(/--premise-file or stdin/);
    expect(() => parseArgs([...base, '--profile', 'cheap'])).toThrow(/must be accurate or fast/);
    expect(() => parseArgs([...base, '--min-margin', '2'])).toThrow(/must be a number from 0 to 1/);
    expect(() => parseArgs([...base, '--untrusted', 'no'])).toThrow(/must be true or false/);
  });

  it('sends the file contents as the premise and exits 1 with the refusal code', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'portos-decide-cli-'));
    await writeFile(join(dir, 'note.txt'), 'Synthetic text with "quotes"\nand a second line.');
    const received = [];
    const replies = [
      [200, { ok: true, kind: 'decided', choice: 'yes', index: 0, margin: 0.6, confidence: 0.9, engine: 'jev' }],
      [503, { error: 'No decision-classifier engine that may answer this profile is installed.', code: 'classifiers-not-installed' }],
    ];
    const server = createServer((request, response) => {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        received.push({ method: request.method, path: request.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        const [status, reply] = replies.shift();
        response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(reply));
      });
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = { PORTOS_URL: `http://127.0.0.1:${server.address().port}`, PORTOS_API_TOKEN: 'synthetic-token', PORTOS_AGENT_KEY_FILE: join(dir, 'absent') };
    try {
      expect(await main([...base, '--premise-file', join(dir, 'note.txt')], env)).toBe(0);
      expect(received).toEqual([{
        method: 'POST', path: '/api/local-llm/decide',
        body: { question: 'Is this a bug report?', options: ['yes', 'no'], untrusted: true, premise: 'Synthetic text with "quotes"\nand a second line.' },
      }]);
      expect(log.mock.calls.flat().join('\n')).toContain('"engine": "jev"');
      expect(await main([...base, '--premise-file', join(dir, 'note.txt'), '--profile', 'fast'], env)).toBe(1);
      expect(error.mock.calls.flat().join('\n')).toContain('classifiers-not-installed');
    } finally {
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
      log.mockRestore(); error.mockRestore(); await rm(dir, { recursive: true, force: true });
    }
  });
});
