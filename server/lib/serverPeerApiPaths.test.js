import { describe, it, expect } from 'vitest';
import { scanServerPeerApiPaths } from '../test/helpers/serverPeerApiPaths.js';

const scan = (sources) => scanServerPeerApiPaths({ sources });
const keys = (sources) => scan(sources).map(({ method, path }) => `${method} ${path}`);
const IMPORT = "import { peerFetch } from '../lib/peer/peerHttpClient.js';";

describe('scanServerPeerApiPaths', () => {
  it('folds a template-literal path, turning interpolations into :p segments and dropping the query string', () => {
    const sites = scan({
      'server/services/probe.js': [
        IMPORT,
        'export const pull = (peer, id, since) => peerFetch(`${peerBaseUrl(peer)}/api/probe/${id}/changes?since=${since}&limit=5`, {}, peer);',
      ].join('\n'),
    });
    expect(sites).toEqual([{ method: 'GET', path: '/api/probe/:p/changes', file: 'server/services/probe.js', line: 2 }]);
  });

  it('reads a non-GET method from the request options and defaults to GET without one', () => {
    expect(keys({
      'server/services/probe.js': [
        IMPORT,
        "const announce = (base) => peerFetch(`${base}/api/probe/announce`, { method: 'post', body: '{}' });",
        'const read = (base, signal) => peerFetch(`${base}/api/probe/read`, { signal });',
        'const bare = (base) => peerFetch(`${base}/api/probe/bare`);',
        'const unknown = (base, method) => peerFetch(`${base}/api/probe/unknown`, { method });',
      ].join('\n'),
    })).toEqual(['POST /api/probe/announce', 'GET /api/probe/bare', 'GET /api/probe/read', 'null /api/probe/unknown']);
  });

  it('follows a module-local wrapper to the path each of its callers passes', () => {
    const sites = scan({
      'server/services/probe.js': [
        IMPORT,
        'async function fetchPeer(peer, path) {',
        '  const url = `${peerBaseUrl(peer)}${path}`;',
        '  return withAbortTimeout(5000, (signal) => peerFetch(url, { signal }, peer));',
        '}',
        "export const catalog = (peer, seq) => fetchPeer(peer, `/api/catalog/sync?since=${seq}`);",
        "export const brain = (peer) => fetchPeer(peer, '/api/brain/sync');",
      ].join('\n'),
    });
    expect(sites).toEqual([
      { method: 'GET', path: '/api/brain/sync', file: 'server/services/probe.js', line: 7 },
      { method: 'GET', path: '/api/catalog/sync', file: 'server/services/probe.js', line: 6 },
    ]);
  });

  it('resolves a wrapper exported through a barrel, with the method its caller passes through an options spread', () => {
    expect(keys({
      'server/services/transport.js': [
        IMPORT,
        'export async function requestPeer(peer, url, options = {}) {',
        '  return peerFetch(url, { redirect: "error", ...options }, peer);',
        '}',
      ].join('\n'),
      'server/services/index.js': "export { requestPeer as sendToPeer } from './transport.js';",
      'server/services/caller.js': [
        "import { sendToPeer } from './index.js';",
        "export const cancel = (peer, base, id) => sendToPeer(peer, `${base}/api/probe/jobs/${id}/cancel`, { method: 'POST' });",
        'export const poll = (peer, base, id) => sendToPeer(peer, `${base}/api/probe/jobs/${id}`);',
      ].join('\n'),
      // Same export name from an unrelated module: not a caller.
      'server/services/other.js': "import { sendToPeer } from './elsewhere.js'; sendToPeer(peer, '/api/probe/not-a-peer-call');",
    })).toEqual(['GET /api/probe/jobs/:p', 'POST /api/probe/jobs/:p/cancel']);
  });

  it('expands a frozen endpoint map, a ternary and a for-of over a constant array', () => {
    expect(keys({
      'server/services/probe.js': [
        IMPORT,
        "const ENDPOINTS = Object.freeze({ plan: '/api/probe/plans', status: '/api/probe/status' });",
        "const exchange = (base, endpoint) => peerFetch(`${base}${ENDPOINTS[endpoint]}`, { method: 'POST' });",
        "const evidence = (base, kind) => { const path = kind === 'a' ? '/api/probe/a' : '/api/probe/b'; return peerFetch(`${base}${path}`); };",
        "async function inventory(base) { const kinds = ['image', 'video']; for (const kind of kinds) await peerFetch(`${base}/api/probe/${kind}-inventory`); }",
      ].join('\n'),
    })).toEqual([
      'GET /api/probe/a', 'GET /api/probe/b', 'GET /api/probe/image-inventory',
      'POST /api/probe/plans', 'POST /api/probe/status', 'GET /api/probe/video-inventory',
    ]);
  });

  it('counts only calls bound to the peerHttpClient transport, under any alias', () => {
    expect(keys({
      'server/services/probe.js': [
        "import { peerFetch as send } from '../lib/peer/peerHttpClient.js';",
        "import { peerFetch } from './unrelated.js';",
        "export const aliased = (base) => send(`${base}/api/probe/aliased`);",
        "export const fallback = (deps, base) => (deps.peerFetch || send)(`${base}/api/probe/fallback`);",
        "export const unrelated = (base) => peerFetch(`${base}/api/probe/unrelated`);",
      ].join('\n'),
      'server/services/shadow.js': [
        IMPORT,
        "export const shadowed = (peerFetch, base) => peerFetch(`${base}/api/probe/shadowed`);",
        'export async function lazy(base) {',
        "  const { peerFetch: dial } = await import('../lib/peer/peerHttpClient.js');",
        '  return dial(`${base}/api/probe/lazy`);',
        '}',
      ].join('\n'),
    })).toEqual(['GET /api/probe/aliased', 'GET /api/probe/fallback', 'GET /api/probe/lazy']);
  });

  it('resolves a method a wrapper forwards as a parameter, and a map entry chosen by a constant key', () => {
    expect(keys({
      'server/services/probe.js': [
        IMPORT,
        "const ENDPOINTS = Object.freeze({ plan: '/api/probe/plans', status: '/api/probe/status' });",
        'const send = (base, path, method) => peerFetch(`${base}${path}`, { method });',
        "export const create = (base) => send(base, '/api/probe/items', 'POST');",
        "export const read = (base) => { const key = 'status'; return peerFetch(`${base}${ENDPOINTS[key]}`); };",
      ].join('\n'),
    })).toEqual(['POST /api/probe/items', 'GET /api/probe/status']);
  });

  it('follows a wrapper exported under another name', () => {
    expect(keys({
      'server/services/transport.js': [IMPORT, 'const send = (url) => peerFetch(url);', 'export { send as requestPeer };'].join('\n'),
      'server/services/caller.js': "import { requestPeer } from './transport.js'; export const go = (base) => requestPeer(`${base}/api/probe/renamed`);",
    })).toEqual(['GET /api/probe/renamed']);
  });

  it('credits only the map entries a wrapper\'s callers select, and the method each caller\'s defaults give', () => {
    expect(keys({
      'server/services/probe.js': [
        IMPORT,
        "const ENDPOINTS = Object.freeze({ plan: '/api/probe/plans', status: '/api/probe/status' });",
        "const exchange = (base, endpoint) => peerFetch(`${base}${ENDPOINTS[endpoint]}`, { method: 'POST' });",
        "export const plan = (base) => exchange(base, 'plan');",
        "const send = (base, path = '/api/probe/default-path', options = { method: 'PUT' }) => peerFetch(`${base}${path}`, options);",
        'export const byDefault = (base) => send(base);',
        "export const explicit = (base) => send(base, undefined, { method: 'DELETE' });",
        "const merged = (base, defaults, overrides) => peerFetch(`${base}/api/probe/merged`, { ...defaults, ...overrides });",
        "export const mergedCall = (base) => merged(base, { method: 'PATCH' }, {});",
      ].join('\n'),
    })).toEqual([
      'DELETE /api/probe/default-path', 'PUT /api/probe/default-path', 'PATCH /api/probe/merged', 'POST /api/probe/plans',
    ]);
  });

  it('ignores a shadowed wrapper, a transport that cannot be the callee, and API text in a query', () => {
    expect(keys({
      'server/services/transport.js': [IMPORT, 'export const requestPeer = (url) => peerFetch(url);'].join('\n'),
      'server/services/caller.js': [
        "import { requestPeer } from './transport.js';",
        "export const shadowed = (requestPeer, base) => requestPeer(`${base}/api/probe/shadowed`);",
        "export const query = (base) => requestPeer(`${base}/health?next=/api/probe/in-query#/api/probe/in-fragment`);",
        "export const real = (base) => requestPeer(`${base}/api/probe/real`);",
      ].join('\n'),
      'server/services/logical.js': [
        IMPORT,
        "export const either = (base, local) => (peerFetch && local)(`${base}/api/probe/not-transport`);",
      ].join('\n'),
    })).toEqual(['GET /api/probe/real']);
  });

  it('reports nothing for a path supplied at run time, a comment or a non-API mount', () => {
    expect(scan({
      'server/services/probe.js': [
        IMPORT,
        '// peerFetch(`${base}/api/probe/commented`)',
        'export const proxy = (base, target) => peerFetch(`${base}${target}`);',
        'const media = (base, name) => peerFetch(`${base}/data/images/${name}`, { method: "HEAD" });',
        "const mention = '/api/probe/mentioned';",
      ].join('\n'),
    })).toEqual([]);
  });
});
