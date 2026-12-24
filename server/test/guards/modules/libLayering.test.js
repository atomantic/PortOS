/**
 * Layering guard: `server/lib/` sits BELOW `server/services/`.
 *
 * lib is the pure/reusable tier — validation schemas, formatters, vocabularies.
 * services is domain orchestration. A lib module that imports upward inverts
 * that contract, and the cost is real, not theoretical: `lib/post/postValidation.js`
 * is loaded by every POST route, and it used to reach `services/
 * meatspacePostDrillCache.js` for a four-string array — dragging in the LLM
 * drill generator behind it.
 *
 * The AI toolkit also receives routes and sockets through its composition
 * inputs, so it must stay below those layers.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { posix } from 'node:path';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { guardCorpus, readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';
import { moduleImports } from '../../../../scripts/lib/sourceTokens.js';

const LIB_ROOT = join(REPO_ROOT, 'server/lib');

// The #4901 burn-down is complete: no server/lib module may import upward into
// services, and there is no allowlist to grow. If you need a service from lib,
// either the dependency belongs below (move the constant/helper down) or the
// module belongs above (promote it).

// Permanently exempt — NOT burn-down rows. Both reach into services through a
// DYNAMIC import for a documented structural reason, and turning either into a
// static import is the bug, not the fix:
//   * peer/peerHttpClient.js  — `services/instances.js` imports THIS module, so a
//     static import back would close an evaluation-order cycle.
//   * settingsTestUtil.js — a test-only helper; suites `vi.resetModules()`
//     between builds, so it must resolve the live module per call.
// Listed separately from the allowlist so nobody "burns them down" by making
// them static.
const DYNAMIC_IMPORT_EXEMPT = new Set([
  'peer/peerHttpClient.js',
  'settingsTestUtil.js',
]);

const SERVER_ROOT = join(REPO_ROOT, 'server');
const TOOLKIT_FORBIDDEN_LAYERS = new Set(['services', 'routes', 'sockets']);

function libSourceFiles(dir = LIB_ROOT, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      out.push(...libSourceFiles(join(dir, entry.name), `${prefix}${entry.name}/`));
    } else if (entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')) {
      out.push({ rel: `${prefix}${entry.name}`, abs: join(dir, entry.name) });
    }
  }
  return out;
}

const offenders = () => libSourceFiles()
  .filter(({ rel }) => !DYNAMIC_IMPORT_EXEMPT.has(rel))
  .filter(({ rel, abs }) => {
    const { statics, deferred } = moduleImports(readText(abs));
    return [...statics, ...deferred].filter(specifier => specifier.startsWith('.')).some(specifier => {
      const [layer] = relative(SERVER_ROOT, resolve(dirname(abs), specifier)).split(sep);
      return layer === 'services' || (rel.startsWith('aiToolkit/') && TOOLKIT_FORBIDDEN_LAYERS.has(layer));
    });
  })
  .map(({ rel }) => rel);

describe('server/lib layering', () => {
  it('keeps lib below services and the AI toolkit below routes and sockets', () => {
    const unlisted = offenders();
    expect(
      unlisted,
      `server/lib modules importing upward into services or forbidden toolkit layers — move the dependency below, or promote the module into services (#4901):\n${unlisted.join('\n')}`,
    ).toEqual([]);
  });
});

describe('root lib layering', () => {
  it('uses only other root lib modules and Node built-ins', () => {
    const corpus = guardCorpus();
    const violations = [];
    for (const { path } of corpus.indexed(['lib/*.js', 'lib/*.mjs'])) {
      const { statics, deferred, computed } = moduleImports(corpus.read(path));
      if (computed) violations.push(`${path} uses a non-literal dynamic import`);
      for (const specifier of [...statics, ...deferred]) {
        if (isBuiltin(specifier) || (path.endsWith('.test.js') && specifier === 'vitest')) continue;
        const normalized = specifier.replaceAll('\\', '/').split(/[?#]/)[0];
        const target = posix.join(posix.dirname(path), normalized);
        if (!/^\.{1,2}\//.test(normalized) || !target.startsWith('lib/') || target.startsWith('lib/slashdo/')) {
          violations.push(`${path} imports '${specifier}'`);
        }
      }
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });
});
