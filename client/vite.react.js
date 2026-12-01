// React support for the client's Vite build, dev server, Vitest runs and
// browser fixtures: the automatic JSX runtime, plus React Fast Refresh while a
// dev server has HMR on. Adapted from @vitejs/plugin-react 6.3.0 as PortOS
// called it (`react()`, no options); its notice and React's are in
// LICENSE.vite-plugin-react. src/test/viteReactPlugin.test.js holds this module
// to that plugin's recorded output, and src/test/viteReactRefresh.browser.test.js
// to its Fast Refresh behavior.
//
// Vite's oxc transform does the JSX work, including the `$RefreshReg$` and
// `$RefreshSig$` calls Fast Refresh needs; this plugin configures it, serves
// the refresh runtime, injects the page preamble and appends each component
// module's HMR boundary.
import { readFileSync } from 'node:fs';

const RUNTIME_ID = '/@react-refresh';
const RUNTIME_SOURCE = new URL('./vite.reactRefreshRuntime.js', import.meta.url);
// The runtime's Fast Refresh messages link here.
const README_URL = 'https://github.com/vitejs/vite-plugin-react/tree/main/packages/plugin-react';
// Module ids that get refresh registrations, with or without a query string.
const REFRESH_INCLUDE = /\.[tj]sx?(?:\?.*)?$/;
const REFRESH_EXCLUDE = /\/node_modules\//;
const REACT_DEPENDENCIES = ['react', 'react-dom', 'react/jsx-dev-runtime', 'react/jsx-runtime'];
const JSX_RUNTIMES = ['react/jsx-runtime', 'react/jsx-dev-runtime'];
const REGISTRATION = /\$RefreshReg\$\(/;
const CLASS_COMPONENT = /extends\s+(?:React\.)?(?:Pure)?Component/;

const preamble = (base) => `import { injectIntoGlobalHook } from "${base}@react-refresh";
injectIntoGlobalHook(window);
window.$RefreshReg$ = () => {};
window.$RefreshSig$ = () => (type) => type;`;

// Vitest and the browser fixtures turn HMR off, and a build never refreshes.
const skipsFastRefresh = (command, hmr) => process.env.NODE_ENV === 'production' || command === 'build' || hmr === false;

// The footer that makes a module a Fast Refresh boundary, or null when it has
// nothing to refresh. A module qualifies when it is JSX (by its path, query
// aside) or names a JSX runtime, and registers a component or declares a class
// component. Only registering modules get the `$RefreshReg$`/`$RefreshSig$`
// definitions their registration calls resolve to.
function refreshFooter(id, code) {
  if (!REFRESH_INCLUDE.test(id) || REFRESH_EXCLUDE.test(id)) return null;
  if (!id.split('?')[0].endsWith('x') && !JSX_RUNTIMES.some((runtime) => code.includes(runtime))) return null;
  const registers = REGISTRATION.test(code);
  if (!registers && !CLASS_COMPONENT.test(code)) return null;
  const file = JSON.stringify(id);
  const definitions = registers
    ? `function $RefreshReg$(type, id) { return RefreshRuntime.register(type, ${file} + ' ' + id); }
function $RefreshSig$() { return RefreshRuntime.createSignatureFunctionForTransform(); }
`
    : '';
  return `import * as RefreshRuntime from "${RUNTIME_ID}";
const inWebWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;
import * as __vite_react_currentExports from ${file};
if (import.meta.hot && !inWebWorker) {
  if (!window.$RefreshReg$) {
    throw new Error(
      "client/vite.react.js can't detect preamble. Something is wrong."
    );
  }

  const currentExports = __vite_react_currentExports;
  queueMicrotask(() => {
    RefreshRuntime.registerExportsForReactRefresh(${file}, currentExports);
    import.meta.hot.accept((nextExports) => {
      if (!nextExports) return;
      const invalidateMessage = RefreshRuntime.validateRefreshBoundaryAndEnqueueUpdate(${file}, currentExports, nextExports);
      if (invalidateMessage) import.meta.hot.invalidate(invalidateMessage);
    });
  });
}
${definitions}`;
}

export default function react() {
  // Settled by the post-order config hook, once every plugin has had its say on HMR.
  let skipFastRefresh = true;
  let base = '/';
  return [
    {
      name: 'portos-react',
      enforce: 'pre',
      config: (_config, { command }) => ({
        oxc: {
          jsx: { runtime: 'automatic', refresh: command === 'serve' },
          jsxRefreshInclude: REFRESH_INCLUDE,
          jsxRefreshExclude: REFRESH_EXCLUDE,
        },
        optimizeDeps: {
          include: REACT_DEPENDENCIES,
          rolldownOptions: { transform: { jsx: { runtime: 'automatic' } } },
        },
      }),
      configResolved(config) {
        base = config.base;
      },
      resolveId: (id) => (id === RUNTIME_ID ? id : undefined),
      load: (id) => (id === RUNTIME_ID ? readFileSync(RUNTIME_SOURCE, 'utf-8').replace(/__README_URL__/g, README_URL) : undefined),
      transformIndexHtml: () => (skipFastRefresh ? undefined : [{ tag: 'script', attrs: { type: 'module' }, children: preamble(base) }]),
    },
    {
      name: 'portos-react-refresh-boundary',
      apply: 'serve',
      applyToEnvironment: (environment) => environment.config.consumer === 'client' && !skipFastRefresh,
      transform(code, id) {
        const footer = refreshFooter(id, code);
        // Appending moves no existing code, so the incoming source map still holds.
        return footer === null ? undefined : { code: code + footer, map: null };
      },
    },
    {
      name: 'portos-react-refresh-switch',
      enforce: 'post',
      config(config, { command }) {
        skipFastRefresh = skipsFastRefresh(command, config.server?.hmr);
        if (skipFastRefresh) return { oxc: { jsx: { refresh: false } } };
      },
    },
  ];
}
