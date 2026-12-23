import { describe, expect, it, vi } from 'vitest';
import { installLoopbackServe, trustNamesOnLoopback } from './eidoverseSequencerPreload.js';

const wrapped = (env = {}) => {
  const serve = vi.fn((options) => options);
  const bun = { serve };
  installLoopbackServe(bun, env);
  return { bun, serve };
};

describe('Eidoverse sequencer preload', () => {
  it.each([
    ['an explicit port', { port: 8940, hostname: '0.0.0.0' }, {}],
    ['a string port', { port: '8940', hostname: '0.0.0.0' }, {}],
    ['no hostname', { port: 8940 }, {}],
    ['the PORT fallback', { hostname: '::' }, { PORT: '8940' }],
  ])('forces loopback for the sequencer with %s', (_label, options, env) => {
    const { bun, serve } = wrapped(env);
    expect(bun.serve({ ...options, fetch: () => {} })).toMatchObject({ hostname: '127.0.0.1' });
    expect(serve.mock.contexts[0]).toBe(bun);
  });

  it('leaves any other listener unchanged', () => {
    const { bun } = wrapped({ PORT: '8940' });
    const options = { port: 4000, hostname: '0.0.0.0', fetch: () => {} };
    expect(bun.serve(options)).toBe(options);
  });

  const OWN = '127.0.0.1:8940';
  const ask = async (path, headers, method = 'GET') => {
    const { bun } = wrapped();
    const server = {};
    const fetch = vi.fn(function answer() { return this === server ? new Response('sequencer') : null; });
    const served = bun.serve({ port: 8940, fetch });
    const response = await served.fetch.call(server, { url: `http://${headers.host}${path}`, method, headers: new Headers(headers) }, server);
    return { status: response.status, reached: fetch.mock.calls.length, server: fetch.mock.calls[0]?.[1] === server };
  };

  it.each([
    ['a WebSocket from another site', '/ws', { host: OWN, origin: 'https://other.example' }],
    ['a WebSocket from another loopback port', '/ws', { host: OWN, origin: 'http://127.0.0.1:3000' }],
    ['a WebSocket from a sandboxed frame', '/ws', { host: OWN, origin: 'null' }],
    ['the same port over https', '/ws', { host: OWN, origin: `https://${OWN}` }],
    ['the other loopback name', '/ws', { host: OWN, origin: 'http://localhost:8940' }],
    ['an upload', '/upload', { host: OWN, origin: 'https://other.example' }, 'POST'],
    ['a CORS preflight for the proxy header', '/upload', { host: OWN, origin: 'https://other.example', 'access-control-request-headers': 'x-forwarded-host' }, 'OPTIONS'],
    ['a rebound name', '/ws', { host: 'other.example:8940', origin: 'http://other.example:8940' }],
    ['a rebound name with no Origin', '/worlds', { host: 'other.example:8940' }],
    ['a rebound name that sets the proxy header', '/worlds', { host: 'other.example', 'x-forwarded-host': OWN }],
    ['a name that starts like loopback', '/', { host: '127.0.0.1.other.example:8940' }],
  ])('refuses %s before the sequencer sees it', async (_label, path, headers, method) => {
    expect(await ask(path, headers, method)).toEqual({ status: 403, reached: 0, server: false });
  });

  it.each([
    ['a server-side client', '/ws', { host: OWN }],
    ['a server-side client by name', '/ws', { host: 'localhost:8940' }],
    ['the PortOS proxy', '/ws', { host: OWN, origin: 'https://portos.example:5555', 'x-forwarded-host': 'portos.example:5555' }],
    ['the sequencer\'s own page', '/upload', { host: 'localhost:8940', origin: 'http://localhost:8940' }, 'POST'],
    ['its IPv6 loopback name', '/ws', { host: '[::1]:8940', origin: 'http://[::1]:8940' }],
  ])('passes %s through', async (_label, path, headers, method) => {
    expect(await ask(path, headers, method)).toEqual({ status: 200, reached: 1, server: true });
  });

  it('treats typed names as accounts only for the loopback sequencer', () => {
    const managed = { PORT: '8940' };
    trustNamesOnLoopback(managed);
    expect(managed.TRUST_NAMES).toBe('1');

    const elsewhere = { PORT: '4000' };
    trustNamesOnLoopback(elsewhere);
    expect(elsewhere).not.toHaveProperty('TRUST_NAMES');

    const unset = {};
    trustNamesOnLoopback(unset);
    expect(unset).not.toHaveProperty('TRUST_NAMES');
  });

  it('keeps an operator-set TRUST_NAMES', () => {
    const env = { PORT: '8940', TRUST_NAMES: '0' };
    trustNamesOnLoopback(env);
    expect(env.TRUST_NAMES).toBe('0');
  });
});
