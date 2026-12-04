import { describe, it, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isAlwaysPublicApiPath, isPeerApiRequestAllowed, isPeerBasicBootstrapRequest } from '../../../lib/apiAccessPolicy.js';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const SERVER_ROOT = join(REPO_ROOT, 'server');

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path);
  return entry.name.endsWith('.js') && !entry.name.includes('.test.') ? [path] : [];
});

// Every `/api/…` or `/data/…` literal in a module that dials peers through
// peerFetch or peerStreamRequest. An interpolation right after `/` is a path segment (`x`); any
// other interpolation (a query string or a caller-supplied sub-path) ends the
// literal, and the path is then checked both bare and with a sub-path.
const peerCallSitePaths = () => {
  const found = [];
  for (const file of [...walk(join(SERVER_ROOT, 'services')), ...walk(join(SERVER_ROOT, 'lib'))]) {
    const code = readText(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    // Read after comments are stripped and anchored to a statement start, so prose that mentions importing
    // `peerFetch` does not make a module a peer caller.
    if (!/^[ \t]*import[^;]*\b(?:peerFetch|peerStreamRequest)\b[^;]*from/m.test(code)) continue;
    for (const match of code.matchAll(/(?<=['`}])\/(?:api|data)\/[^'`\s?]*/g)) {
      const literal = match[0].replace(/\/\$\{[^}]*\}/g, '/x').split('${')[0];
      found.push({ file: file.slice(SERVER_ROOT.length + 1), path: literal.toLowerCase() });
    }
  }
  return found;
};

const reachable = (path) => ['GET', 'POST'].some((method) => isAlwaysPublicApiPath(path)
  || isPeerApiRequestAllowed(method, path)
  || isPeerBasicBootstrapRequest(method, path)
  || isPeerApiRequestAllowed(method, `${path}${path.endsWith('/') ? '' : '/'}x`));

describe('peer API surface (#8387)', () => {
  it('admits every endpoint this version of PortOS calls on a peer', () => {
    const sites = peerCallSitePaths();
    // Guard against a scanner that silently stops finding call sites.
    expect(sites.length).toBeGreaterThan(30);
    expect(sites.map((s) => s.path)).toContain('/api/peer-sync/push');
    expect(sites.filter((site) => !reachable(site.path))).toEqual([]);
  });
});
