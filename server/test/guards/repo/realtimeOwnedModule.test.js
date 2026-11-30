import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

// socket.io and socket.io-client were replaced by the owned, wire-compatible
// server/lib/realtime module (#20744). These checks keep the packages from
// coming back through an import, a manifest or a lockfile, and keep `ws` and
// Node built-ins out of the browser half of the module.

const SOURCE_ROOTS = ['server', 'client/src', 'scripts', 'lib', 'autofixer', 'browser'];
// Template strings for apps PortOS scaffolds, which still use the libraries,
// and this guard's own self-test fixtures.
const ALLOWED = new Set(['server/routes/scaffoldPortOS.js', 'server/test/guards/repo/realtimeOwnedModule.test.js']);
const LIBRARY_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bvi\.mock\(\s*)['"]socket\.io(?:-client)?(?:\/[^'"]*)?['"]/;

const libraryImportLines = (source) => source.split(/\r?\n/)
  .map((line, index) => (LIBRARY_IMPORT.test(line) ? index + 1 : 0))
  .filter(Boolean);

// The modules a browser bundle loads, and the only specifiers they may import.
const REALTIME = 'server/lib/realtime';
const BROWSER_MODULES = ['client.js', 'engineClient.js', 'protocol.js', 'emitter.js'];
const NODE_ONLY_MODULES = ['server.js', 'engineServer.js', 'nodeClient.js', 'clientBundle.js'];
const SPECIFIER = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g;

const specifiersOf = (source) => [...source.matchAll(SPECIFIER)].map((match) => match[1] ?? match[2]);

const sourceFiles = () => SOURCE_ROOTS.flatMap((root) => trackedFiles(join(REPO_ROOT, root), ['*.js', '*.jsx', '*.mjs', '*.cjs', '*.html'])
  .map((file) => `${root}/${file}`));

describe('owned realtime module replaces socket.io (#20744)', () => {
  it('finds library imports in every form and ignores the wire path', () => {
    expect(libraryImportLines([
      "import { Server } from 'socket.io';",
      'import { io } from "socket.io-client";',
      "const { Server } = require('socket.io');",
      "await import('socket.io-client');",
      "vi.mock('socket.io-client', () => ({}));",
      "fetch('/socket.io/?EIO=4');",
      "io({ path: '/socket.io' });",
    ].join('\n'))).toEqual([1, 2, 3, 4, 5]);
  });

  it('imports neither socket.io nor socket.io-client outside scaffold templates', () => {
    const offenders = sourceFiles()
      .filter((file) => !ALLOWED.has(file))
      .flatMap((file) => libraryImportLines(readText(join(REPO_ROOT, file))).map((line) => `${file}:${line}`));
    expect(offenders).toEqual([]);
  });

  it('declares and locks neither package nor its override pins', () => {
    const removed = /^(?:socket\.io(?:-client|-parser|-adapter)?|engine\.io(?:-client|-parser)?|@socket\.io\/.+)$/;
    const leftovers = [];
    for (const workspace of ['server', 'client']) {
      const manifest = JSON.parse(readText(join(REPO_ROOT, workspace, 'package.json')));
      for (const field of ['dependencies', 'devDependencies', 'overrides']) {
        for (const name of Object.keys(manifest[field] ?? {})) if (removed.test(name)) leftovers.push(`${workspace}/package.json ${field}.${name}`);
      }
      const lock = JSON.parse(readText(join(REPO_ROOT, workspace, 'package-lock.json')));
      for (const path of Object.keys(lock.packages ?? {})) {
        const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
        if (path && removed.test(name)) leftovers.push(`${workspace}/package-lock.json ${path}`);
      }
    }
    expect(leftovers).toEqual([]);
  });

  it('keeps ws and Node built-ins out of the browser realtime modules', () => {
    const imports = Object.fromEntries(BROWSER_MODULES.map((file) => [file, specifiersOf(readText(join(REPO_ROOT, REALTIME, file)))]));
    const allowed = new Set(BROWSER_MODULES.map((file) => `./${file}`));
    const foreign = Object.entries(imports).flatMap(([file, specifiers]) => specifiers.filter((s) => !allowed.has(s)).map((s) => `${file} -> ${s}`));
    expect(foreign).toEqual([]);
    expect(Object.values(imports).flat().length).toBeGreaterThan(0);
  });

  it('never imports the Node-only realtime modules from client code', () => {
    const nodeOnly = new RegExp(`server/lib/realtime/(?:${NODE_ONLY_MODULES.map((name) => name.replace('.', '\\.')).join('|')})$`);
    const offenders = trackedFiles(join(REPO_ROOT, 'client/src'), ['*.js', '*.jsx']).flatMap((file) => specifiersOf(readText(join(REPO_ROOT, 'client/src', file)))
      .filter((specifier) => nodeOnly.test(specifier)).map((specifier) => `client/src/${file} -> ${specifier}`));
    expect(offenders).toEqual([]);
  });
});
