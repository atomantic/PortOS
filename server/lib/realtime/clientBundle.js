// Build the classic-script browser bundle of the owned realtime client that the server serves at /socket.io/socket.io.js.
//
// socket.io serves its client bundle at `<path>/socket.io.js` by default and
// pages without a module bundler rely on it (scripts/manual-update-recovery.html
// loads it and calls the global `io()`). This wraps the browser-safe client
// modules (emitter.js, protocol.js, engineClient.js, client.js) in one IIFE:
// each module body runs in its own function scope, its relative imports become
// lookups of earlier modules' exports, and `io` is published on the global.
// The transform only understands the import/export forms these four files use
// and throws on anything else, so a new form fails the build instead of
// shipping a broken script.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MODULE_URLS = {
  './emitter.js': new URL('./emitter.js', import.meta.url),
  './protocol.js': new URL('./protocol.js', import.meta.url),
  './engineClient.js': new URL('./engineClient.js', import.meta.url),
  './client.js': new URL('./client.js', import.meta.url),
};
const MODULES = Object.keys(MODULE_URLS);

const IMPORT_RE = /^import\s*\{([^}]*)\}\s*from\s*'(\.\/[\w.]+\.js)';\s*$/gm;
const EXPORT_DECL_RE = /^export (const|function|let) ([A-Za-z_$][\w$]*)/gm;
const EXPORT_DEFAULT_RE = /^export default ([A-Za-z_$][\w$]*);\s*$/gm;

const splitNames = (list) => list.split(',').map((name) => name.trim()).filter(Boolean);

const transformModule = (specifier, source) => {
  const exported = [];
  let body = source.replace(IMPORT_RE, (_match, names, from) => {
    if (!MODULES.includes(from)) throw new Error(`clientBundle: ${specifier} imports unknown module ${from}`);
    const bindings = splitNames(names).map((name) => name.replace(/\s+as\s+/, ': '));
    return `const { ${bindings.join(', ')} } = modules['${from}'];`;
  });
  body = body.replace(EXPORT_DECL_RE, (_match, kind, name) => {
    exported.push(name);
    return `${kind} ${name}`;
  });
  body = body.replace(EXPORT_DEFAULT_RE, (_match, name) => {
    exported.push(`default: ${name}`);
    return '';
  });
  if (/^\s*(import|export)\b/m.test(body)) throw new Error(`clientBundle: unsupported import/export form in ${specifier}`);
  return `modules['${specifier}'] = (function () {\n'use strict';\n${body}\nreturn { ${exported.join(', ')} };\n})();\n`;
};

export const buildClientBundle = (readSource = (specifier) => readFileSync(fileURLToPath(MODULE_URLS[specifier]), 'utf8')) => {
  const parts = MODULES.map((specifier) => transformModule(specifier, readSource(specifier)));
  return `/* PortOS realtime client (Socket.IO v5 compatible). Includes code derived from socket.io-client, engine.io-client, socket.io-parser and engine.io-parser (MIT, (c) 2014-present Guillermo Rauch and Socket.IO contributors). */\n(function (root) {\nvar modules = {};\n${parts.join('')}root.io = modules['./client.js'].io;\n})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : globalThis);\n`;
};

let cached = null;

// The bundle text and a content ETag, built once per process.
export const getClientBundle = () => {
  if (!cached) {
    const source = buildClientBundle();
    cached = { source, etag: `"${createHash('sha256').update(source).digest('base64url').slice(0, 27)}"` };
  }
  return cached;
};
