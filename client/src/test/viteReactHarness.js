// Drives a Vite React plugin through real Vite for the owned plugin's parity
// suite (viteReactPlugin.test.js), reading only what the plugin contributes:
// its JSX and Fast Refresh options, the refresh footer it appends to a module,
// the runtime it serves and the preamble it injects. Inputs are stored code,
// not oxc output, so a Vite upgrade that reformats JSX output leaves the
// recorded expectations valid.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createServer, resolveConfig } from 'vite';

const CLIENT_DIR = resolve(import.meta.dirname, '../..');
// Stands for the scratch root in recorded code, which is machine-specific.
const ROOT_TOKEN = '<root>';

// Configurations PortOS runs the plugin under: `vite build`, `npm run dev`,
// Vitest and the browser fixtures (which turn HMR off), and a dev server
// started with NODE_ENV=production.
export const CONFIG_SCENARIOS = Object.freeze({
  build: { command: 'build', mode: 'production', inline: {} },
  serve: { command: 'serve', mode: 'development', inline: {} },
  serveWithoutHmr: { command: 'serve', mode: 'development', inline: { server: { hmr: false } } },
  serveProductionEnv: { command: 'serve', mode: 'development', inline: {}, nodeEnv: 'production' },
});

const describeFilter = (filter) => (filter instanceof RegExp ? `/${filter.source}/${filter.flags}` : filter ?? null);

/** A private Vite root that resolves the client's installed packages. */
export async function createScratchRoot() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'portos-vite-react-')));
  await symlink(join(CLIENT_DIR, 'node_modules'), join(root, 'node_modules'), 'junction');
  return { root, dispose: () => rm(root, { recursive: true, force: true }) };
}

async function withNodeEnv(value, work) {
  if (value === undefined) return work();
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = value;
  try {
    return await work();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
}

/** The JSX, Fast Refresh and dependency options `plugins` add to a resolved config. */
export async function configContribution(plugins, scenarioName, root) {
  const { command, mode, inline, nodeEnv } = CONFIG_SCENARIOS[scenarioName];
  const inlineConfig = { configFile: false, root, logLevel: 'silent', ...inline };
  return withNodeEnv(nodeEnv, async () => {
    const withPlugin = await resolveConfig({ ...inlineConfig, plugins }, command, mode, mode);
    const without = await resolveConfig(inlineConfig, command, mode, mode);
    const baseline = new Set(without.optimizeDeps.include ?? []);
    const jsx = withPlugin.oxc?.jsx;
    return {
      jsx: jsx && typeof jsx === 'object'
        ? { runtime: jsx.runtime ?? null, importSource: jsx.importSource ?? null, refresh: jsx.refresh ?? null }
        : jsx ?? null,
      jsxRefreshInclude: describeFilter(withPlugin.oxc?.jsxRefreshInclude),
      jsxRefreshExclude: describeFilter(withPlugin.oxc?.jsxRefreshExclude),
      optimizeDepsInclude: (withPlugin.optimizeDeps.include ?? []).filter((entry) => !baseline.has(entry)),
      optimizeDepsJsx: withPlugin.optimizeDeps.rolldownOptions?.transform?.jsx ?? null,
    };
  });
}

// A middleware-mode dev server on `root` with no watcher or HMR socket, which
// is enough to drive transforms, plugin hooks and HTML injection.
const devServer = (plugins, { root, base = '/', serverOptions = {} }) => createServer({
  configFile: false,
  root,
  base,
  logLevel: 'silent',
  cacheDir: join(root, '.vite-cache'),
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, ws: false, watch: null, ...serverOptions },
  plugins,
});

// Vite ids, and the paths a plugin writes into code, use forward slashes on
// every platform.
const idOf = (root, file = '') => `${root.replaceAll('\\', '/')}${file && `/${file}`}`;
const toRoot = (text, root) => text.split(idOf(root)).join(ROOT_TOKEN);
const fromRoot = (text, root) => text.split(ROOT_TOKEN).join(idOf(root));

/**
 * Feed each case's stored `input` to `plugins` at the point Vite's oxc
 * transform hands code to them, and read what comes out before Vite's import
 * analysis rewrites specifiers. `environment` is `client` or `ssr`.
 * Returns the output with the scratch root written as ROOT_TOKEN.
 */
export async function transformCases(plugins, cases, { root, serverOptions = {} }) {
  const inputs = new Map();
  const outputs = new Map();
  for (const testCase of cases) {
    const file = join(root, testCase.file.split('?')[0]);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, 'export {};\n');
    inputs.set(idOf(root, testCase.file), fromRoot(testCase.input, root));
  }
  const keyOf = (id, environment) => `${environment}\0${id}`;
  // Vite's oxc transform runs before normal plugins and its import analysis
  // after post ones, so these two bracket exactly what `plugins` does.
  const bracketed = [
    {
      name: 'parity-input',
      transform(_code, id) {
        if (inputs.has(id)) return { code: inputs.get(id), map: null };
      },
    },
    plugins,
    {
      name: 'parity-output',
      enforce: 'post',
      transform(code, id) {
        if (inputs.has(id)) outputs.set(keyOf(id, this.environment.name), code);
      },
    },
  ];
  const server = await devServer(bracketed, { root, serverOptions });
  try {
    const results = [];
    for (const testCase of cases) {
      const url = `/${testCase.file}`;
      // Import analysis may reject a stored input that is not a complete
      // module; the plugin output was already read by then.
      await server.environments[testCase.environment].transformRequest(url).catch(() => {});
      const output = outputs.get(keyOf(idOf(root, testCase.file), testCase.environment));
      results.push({ name: testCase.name, output: output === undefined ? null : toRoot(output, root) });
    }
    return results;
  } finally {
    await server.close();
  }
}

/** sha256 and size of what the plugin serves for the browser refresh runtime. */
export async function servedRuntime(plugins, { root }) {
  const server = await devServer(plugins, { root });
  try {
    const container = server.environments.client.pluginContainer;
    const id = (await container.resolveId('/@react-refresh'))?.id;
    const loaded = id ? await container.load(id) : null;
    const code = typeof loaded === 'string' ? loaded : loaded?.code;
    if (typeof code !== 'string') return null;
    return { sha256: createHash('sha256').update(code).digest('hex'), bytes: Buffer.byteLength(code) };
  } finally {
    await server.close();
  }
}

const INLINE_MODULE_SCRIPT = /<script type="module">([\s\S]*?)<\/script>/g;

/** The inline module scripts `plugins` inject into a page's HTML in development. */
export async function injectedScripts(plugins, { root, base = '/', serverOptions = {} }) {
  const server = await devServer(plugins, { root, base, serverOptions });
  try {
    const html = await server.transformIndexHtml('/page.html', '<!doctype html><html><head></head><body><div id="root"></div></body></html>');
    return [...html.matchAll(INLINE_MODULE_SCRIPT)].map((match) => match[1]);
  } finally {
    await server.close();
  }
}
