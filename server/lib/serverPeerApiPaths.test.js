import { describe, it, expect } from 'vitest';
import { scanServerPeerApiPaths } from './serverPeerApiPaths.js';

const scan = (sources) => scanServerPeerApiPaths({ sources });
const keys = (sources) => scan(sources).map(({ method, path }) => `${method} ${path}`);
const IMPORT = "import { peerFetch } from '../lib/peerHttpClient.js';";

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
