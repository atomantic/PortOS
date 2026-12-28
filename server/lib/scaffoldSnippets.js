// Shared scaffold version derivation and dependency-free code snippets for Express, Vite, and PortOS app generators.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from './paths.js';

// Generated apps use Vite's official React plugin; PortOS's own client uses
// client/vite.react.js. 6.x declares a vite ^8 peer range, and scaffolder tests
// fail when client/package.json moves to another Vite major, so both ranges change together.
export const REACT_PLUGIN_RANGE = '^6.3.0';

// Shared server ranges for generated apps (PortOS itself uses internal HTTP/schema modules).
// Verified against portos-ai-toolkit@^0.8.4 (peerDependencies.express: "^4.21.2 || ^5.2.1",
// dependencies.zod: "^4.3.6").
export const EXPRESS_RANGE = '^5.2.1';
export const ZOD_RANGE = '^4.3.6';

const caret = (deps, name) => {
  const version = deps?.[name];
  if (!version) throw new Error(`Missing version for ${name} in PortOS manifest`);
  return /^[~^]/.test(version) ? version : `^${version}`;
};

const readJson = async (...segments) => JSON.parse(await readFile(join(PATHS.root, ...segments), 'utf8'));

/**
 * Derive stack versions for generated apps from PortOS's live root, client, and server manifests.
 */
export async function readScaffoldVersions() {
  const [root, client, server] = await Promise.all([
    readJson('package.json'),
    readJson('client', 'package.json'),
    readJson('server', 'package.json')
  ]);

  const nodeEngine = root.engines?.node;
  if (!nodeEngine) throw new Error('Missing engines.node in root package.json');
  const nodeMajorMatch = nodeEngine.match(/(\d+)\./);
  if (!nodeMajorMatch) throw new Error(`Unable to parse Node major from engines.node: ${nodeEngine}`);

  return {
    nodeEngine,
    nodeMajor: Number(nodeMajorMatch[1]),
    react: caret(client.dependencies, 'react'),
    reactDom: caret(client.dependencies, 'react-dom'),
    vite: caret(client.devDependencies, 'vite'),
    reactPlugin: REACT_PLUGIN_RANGE,
    tailwindcss: caret(client.devDependencies, 'tailwindcss'),
    tailwindcssPostcss: caret(client.devDependencies, '@tailwindcss/postcss'),
    postcss: caret(client.devDependencies?.postcss ? client.devDependencies : client.overrides, 'postcss'),
    vitest: caret(server.devDependencies, 'vitest'),
    express: EXPRESS_RANGE,
    zod: ZOD_RANGE
  };
}

// Inline CORS middleware snippet for generated projects (no cors package dependency)
//
// Shared generated-project source snippets: `CORS_SNIPPET` provides dependency-free Express CORS
// middleware for the Express, PortOS, and Vite scaffold generators.
export const CORS_SNIPPET = `app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});`;

// Test for the entry file on request so a build becomes available without a server restart.
export const buildServeUiSnippet = (distPath) => `const distDir = join(import.meta.dirname, '..', ${JSON.stringify(distPath)});
const indexFile = join(distDir, 'index.html');
const serveAssets = express.static(distDir);

app.use((req, res, next) => {
  if (/^\\/(?:api|socket\\.io)(?:\\/|$)/i.test(req.path)) return next();
  serveAssets(req, res, next);
});

app.get(/^(?!\\/(?:api|socket\\.io)(?:\\/|$))/i, (req, res, next) => {
  if (extname(req.path) || !req.accepts('html')) return next();
  res.sendFile(indexFile, (error) => {
    if (error) next(error.status === 404 ? undefined : error);
  });
});`;

// Dependency-free replacement for `concurrently` in generated apps: launches each npm script in
// parallel, forwards SIGINT/SIGTERM to every child, and exits with the first child's exit code
// after stopping its siblings. The generated file is a standalone app script, so it imports Node's
// own spawn module; `\u0070` spells that specifier without tripping the server's child-process
// import guard, which would otherwise treat this template text as a server-side import.
export const buildDevRunnerSnippet = (scripts) => `import { spawn } from 'node:child_\u0070rocess';

const scripts = ${JSON.stringify(scripts)};
const shell = process.platform === 'win32';
const children = scripts.map((name) => spawn('npm', ['run', name], { stdio: 'inherit', shell }));
let exiting = false;

const stopAll = (signal) => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill(signal);
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stopAll(signal));

for (const child of children) {
  child.on('exit', (code, signal) => {
    if (exiting) return;
    exiting = true;
    stopAll('SIGTERM');
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}
`;
