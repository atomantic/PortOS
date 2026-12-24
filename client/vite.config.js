import { defineConfig, loadEnv } from 'vite';
import react from './vite.react.js';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

import { resolveBundleNodeEnv } from '../lib/viteBuildEnv.js';
import { bundleReport } from './vite.bundleReport.js';
import { CHUNK_GROUPS, INLINE_COMMON_CHUNKS } from './vite.chunkGroups.js';
import { splitIcons } from './vite.splitIcons.js';
import { CLIENT_FS_ALLOW } from './vite.fsAllow.js';
import { DEV_PROXY_CLIENT_ADDRESS_HEADER, devProxyForwardedOrigin } from '../lib/portosAuthCore.js';
import {
  EIDOVERSE_HOST_PATH_PREFIX,
  EIDOVERSE_ROOT_EXACT_PATHS,
  EIDOVERSE_ROOT_PREFIX_PATHS,
} from '../server/lib/eidoverse/eidoverseProxyRoutes.js';

const ANALYZE_BUNDLE = process.env.ANALYZE === 'true';
const CONFIG_DIR = import.meta.dirname;
// client/dist is the bundle the running server serves; only publish-client-build.js
// (which sets PORTOS_CLIENT_BUILD_OUT_DIR to its stage dir) may replace it. A bare
// `vite build` lands in a git-ignored scratch dir instead of emptying live chunks.
export function resolveBuildOutDir(env, configDir) {
  return env.PORTOS_CLIENT_BUILD_OUT_DIR || resolve(configDir, '.dist-adhoc');
}
const BUILD_OUT_DIR = resolveBuildOutDir(process.env, CONFIG_DIR);

function guardInitialApiBundle() {
  // Legacy client navigation also contains /universe-builder/ and /cos/tools.
  // Check the rendered API modules so those redirects can stay in the shell.
  const lazyApiModules = /[\\/]services[\\/]api(?:Agents|Apps|Providers|SyncReview|System|UniverseBuilder)\.js$/;
  const lazyEndpoints = ['/image-gen/generate', '/cos/mind/runtime', '/update/execute'];
  return {
    name: 'portos-initial-api-guard',
    apply: (config, { command }) => command === 'build' && resolve(config.root ?? process.cwd()) === CONFIG_DIR,
    generateBundle(_options, bundle) {
      const initial = Object.values(bundle).find((output) => output.type === 'chunk' && output.name === 'app-initial');
      if (!initial) this.error('Expected the app-initial chunk for the lazy API bundle check');

      const modules = Object.entries(initial.modules)
        .filter(([id, module]) => module.renderedLength > 0 && lazyApiModules.test(id))
        .map(([id]) => id.split(/[\\/]/).at(-1));
      const endpoints = lazyEndpoints.filter((endpoint) => initial.code.includes(endpoint));
      const matches = [...modules, ...endpoints];
      if (matches.length) this.error(`Lazy APIs in app-initial: ${matches.join(', ')}`);
    },
  };
}

function primaryCheckoutDir(configDir) {
  try {
    const paths = execFileSync('git', ['rev-parse', '--git-dir', '--git-common-dir'], {
      cwd: configDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim().split('\n');
    const [gitDir, gitCommonDir] = paths;
    if (!gitDir || !gitCommonDir) return null;
    const resolvedGitDir = resolve(configDir, gitDir);
    const resolvedCommonDir = resolve(configDir, gitCommonDir);
    if (resolve(resolvedGitDir) === resolve(resolvedCommonDir)) return null;
    return resolve(resolvedCommonDir, '..');
  } catch {
    return null;
  }
}

export function resolveApiScheme({ override, configDir, exists = existsSync, getPrimaryDir = primaryCheckoutDir }) {
  if (override === 'http' || override === 'https') return override;

  const certPath = resolve(configDir, '..', 'data', 'certs', 'cert.pem');
  if (exists(certPath)) return 'https';

  const primaryDir = getPrimaryDir(configDir);
  if (primaryDir && resolve(primaryDir) !== resolve(configDir, '..') && exists(resolve(primaryDir, 'data', 'certs', 'cert.pem'))) {
    return 'https';
  }
  return 'http';
}

const rootPkg = JSON.parse(readFileSync(resolve(CONFIG_DIR, '../package.json'), 'utf-8'));

// Which commit this BUNDLE was built from (#4694). package.json's version cannot
// answer that — by project rule it reflects the last RELEASE and is identical
// across every development commit — so a dist/ built three days ago looks exactly
// like one built this minute. Full rationale: server/lib/buildIdentity.js.
//
// Fail-soft: a source-tarball build has no .git and must still build, so every
// probe degrades to `null` — the SAME absent sentinel the server sends, so the
// client comparison has one vocabulary to understand rather than two. Never `''`
// and never a placeholder string: a blank commit compares unequal to every real
// commit, and a branch literally named "unknown" would be swallowed as absent.
function gitStamp(args) {
  try {
    const out = execFileSync('git', args, {
      cwd: CONFIG_DIR,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    });
    return out.trim() || null;
  } catch {
    // No git, no repo, or a timeout.
    return null;
  }
}

// Separate from `gitStamp` on purpose: `status --porcelain` prints NOTHING for
// a clean tree, so that helper's `|| null` would make clean and failed
// identical — and reading a failure as clean is exactly what lets the panel
// claim an agreement it never verified. Here the empty string IS the answer,
// and only a throw means "could not check".
//
// Returns true (dirty) / false (clean) / null (unknown).
function gitDirty() {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--', '.'], {
      cwd: CONFIG_DIR,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    });
    return out.trim() !== '';
  } catch {
    return null;
  }
}

function buildStamp() {
  const head = gitStamp(['rev-parse', '--abbrev-ref', 'HEAD']);
  // Were the CLIENT sources uncommitted when this bundle was built? Scoped to
  // this directory (`-- .`) on purpose: a dirty server file says nothing about
  // what went into the bundle, and repo-wide would mark every dist dirty during
  // ordinary server work. Without this the commit id alone is not enough — a
  // dist built from an edited tree carries its parent's clean commit, and the
  // panel would assert full agreement for code that was never committed.
  return {
    commit: gitStamp(['rev-parse', '--short=7', 'HEAD']),
    // `rev-parse --abbrev-ref` prints the literal string `HEAD` on a detached
    // checkout, which is not a branch name. (git refuses to CREATE a branch
    // named HEAD, so this is never a real branch.)
    branch: head === 'HEAD' ? null : head,
    // null = we could not check, distinct from false = checked and clean.
    dirty: gitDirty(),
    // Commit / branch / dirty / timestamp only. No paths (they embed the OS
    // username), no hostname — this ships to every browser that loads the app.
    builtAt: new Date().toISOString()
  };
}

// Dev proxy target: VITE_API_SCHEME can explicitly choose http or https. If
// unset, probe data/certs/cert.pem here and then in the primary checkout when
// this is a linked worktree. The server's scheme must match or proxied requests
// return "socket hang up". `secure: false` accepts LE and self-signed certs.
// The API sees Vite's loopback connection, not the browser's. Replace
// caller-supplied provenance, including duplicate headers; unknown socket
// peers must never become an implicit local caller. `proxyReqWs` covers a
// websocket upgrade, which never fires `proxyReq`.
function markProxyClientAddress(proxy) {
  const mark = (proxyReq, req) => {
    proxyReq.setHeader(DEV_PROXY_CLIENT_ADDRESS_HEADER, req.socket?.remoteAddress || 'unknown');
  };
  proxy.on('proxyReq', mark);
  proxy.on('proxyReqWs', mark);
}

// The API's browser-relay guard compares Origin with Host in both auth modes;
// changeOrigin rewrites Host to the target, so re-stamp a same-origin Origin
// to match (a foreign one is forwarded as-is and refused). Covers the HTTP
// hop and the websocket upgrade.
function forwardSameOrigin(target) {
  const stamp = (proxyReq, req) => {
    const origin = devProxyForwardedOrigin(req, target);
    if (origin) proxyReq.setHeader('origin', origin);
  };
  return (proxy) => {
    proxy.on('proxyReq', stamp);
    proxy.on('proxyReqWs', stamp);
  };
}

// Dev proxies for the same-origin Eidoverse iframe. Root routes only forward
// while the API host is active; `/node_modules/` + `/shared/` keep a Referer
// bypass so Vite's own dependency graph is not stolen.
function eidoverseDevProxies(target) {
  const configure = (proxy) => {
    markProxyClientAddress(proxy);
    forwardSameOrigin(target)(proxy);
  };
  const entries = {
    [`^${EIDOVERSE_HOST_PATH_PREFIX}(?:/|$)`]: {
      target,
      changeOrigin: true,
      ws: true,
      secure: false,
      configure,
    },
  };
  for (const exact of EIDOVERSE_ROOT_EXACT_PATHS) {
    entries[`^${exact}$`] = {
      target,
      changeOrigin: true,
      ws: exact === '/ws',
      secure: false,
      configure,
    };
  }
  for (const prefix of EIDOVERSE_ROOT_PREFIX_PATHS) {
    entries[`^${prefix}`] = {
      target,
      changeOrigin: true,
      secure: false,
      configure,
      bypass(req) {
        if (prefix !== '/node_modules/' && prefix !== '/shared/') return undefined;
        const referer = String(req.headers.referer || '');
        if (!referer.includes(EIDOVERSE_HOST_PATH_PREFIX)) return req.url;
        return undefined;
      },
    };
  }
  return entries;
}


export default defineConfig(({ command, mode }) => {
  // Pin the build's NODE_ENV before Vite reads it. resolveConfig() only defaults
  // it to 'production' when it is UNSET, and PortOS reaches this build from
  // inside a PM2 tree carrying NODE_ENV=development — which Vite would then
  // inline, shipping the DEVELOPMENT react/react-dom to every user. The config
  // file is loaded BEFORE Vite derives `isProduction`, its
  // `process.env.NODE_ENV` define, and the plugin JSX runtime, so all three
  // agree on the value set here. See lib/viteBuildEnv.js.
  process.env.NODE_ENV = resolveBundleNodeEnv(command, process.env.NODE_ENV);

  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const API_HOST = env.VITE_API_HOST || 'localhost';
  const API_SCHEME = resolveApiScheme({ override: env.VITE_API_SCHEME, configDir: CONFIG_DIR });
  const API_TARGET = `${API_SCHEME}://${API_HOST}:5555`;

  return {
    // Dependencies may be shared by symlink; mutable caches belong to this checkout.
    cacheDir: resolve(CONFIG_DIR, '.cache/vite'),
    define: {
      __APP_VERSION__: JSON.stringify(rootPkg.version),
      __BUILD_STAMP__: JSON.stringify(buildStamp())
    },
    plugins: [
      react(),
      splitIcons(),
      command === 'build' && import('./vite.navShell.js').then(({ projectNavShell }) => projectNavShell()),
      guardInitialApiBundle(),
      command === 'build' && ANALYZE_BUNDLE && bundleReport(),
    ].filter(Boolean),
    resolve: {
      // Share Three.js without bypassing its package exports with a directory alias.
      dedupe: ['three'],
    },
    server: {
      host: '0.0.0.0',
      port: 5554,
      // Fail loudly if 5554 is taken instead of auto-incrementing. Without this,
      // Vite walks up to the next free port and can land on a reserved PortOS
      // port (5555 API, 5556 browser CDP) — squatting on the CDP port makes the
      // browser keep-alive read Vite's HTML index and spam JSON-parse errors.
      strictPort: true,
      open: false,
      allowedHosts: ['.ts.net', 'localhost'],
      fs: { allow: CLIENT_FS_ALLOW },
      proxy: {
        '^/instance-icon(?:/|$)': { target: API_TARGET, changeOrigin: true, secure: false },
        // Anchor the API namespace so client routes such as `/api-reference`
        // stay on Vite. A plain `/api` context uses `startsWith` and would
        // steal every client page whose first segment begins with those
        // characters.
        '^/api(?:/|$)': {
          target: API_TARGET,
          changeOrigin: true,
          secure: false,
          configure(proxy) {
            markProxyClientAddress(proxy);
            forwardSameOrigin(API_TARGET)(proxy);
          }
        },
        // Every `/data/**` asset mount at once, instead of a hand-maintained
        // list that silently fell behind the server's (see docs/PORTS.md:
        // an unproxied `/data` path is answered by Vite's SPA fallback with
        // index.html and a 200, so a binary loader parses HTML). Anchored as a
        // regex on purpose: Vite matches a plain context with a bare
        // `url.startsWith`, so a `'/data'` key would also swallow the `/data`
        // (Data Manager) and `/datadog` client routes and hand them the API's
        // stale built index.html. `server/test/guards/repo/dev-proxy-drift.test.js` holds both
        // halves of that — mounts covered, client routes untouched.
        '^/data/': {
          target: API_TARGET,
          changeOrigin: true,
          secure: false,
          configure: forwardSameOrigin(API_TARGET)
        },
        // The socket carries host-control events (shell, iTerm2, app updates)
        // gated on a local caller, so its handshake needs the same marker —
        // on both the polling requests and the websocket upgrade (#8708).
        '/socket.io': {
          target: API_TARGET,
          changeOrigin: true,
          ws: true,
          secure: false,
          configure(proxy) {
            markProxyClientAddress(proxy);
            forwardSameOrigin(API_TARGET)(proxy);
          }
        },
        ...eidoverseDevProxies(API_TARGET),
      }
    },
    build: {
      outDir: BUILD_OUT_DIR,
      rolldownOptions: {
        // SPA entry (`index.html`) exports nothing to external consumers; required
        // alongside `output.format: 'es'` by `experimentalInlineCommonChunks`.
        preserveEntrySignatures: false,
        output: {
          format: 'es',
          // Vite 8 ships the rolldown bundler, whose canonical chunking API is
          // `output.codeSplitting.groups` — each group captures the modules whose
          // id matches `test` into a named chunk. This replaces the legacy
          // `rollupOptions.output.manualChunks` function (still accepted via
          // rolldown's compat layer, but slated to drop in a future Vite). The
          // groups themselves are declared as package names in
          // `vite.chunkGroups.js`, so a group naming an uninstalled package fails
          // a test instead of silently grouping nothing.
          codeSplitting: {
            // Floor for groups that don't set their own `minSize`. Vendor
            // groups and `app-initial` set `minSize: 0` so they still emit.
            minSize: 15_000,
            // Pass every rolldown-recognized field through — not just
            // `name`/`test`. A narrower destructure here silently drops group
            // options like `includeDependenciesRecursively` before rolldown
            // ever sees them (#8146): the config value looks right when you
            // print `CHUNK_GROUPS`, but the build behaves as if it were never
            // set. `packages` is `vite.chunkGroups.js`'s own bookkeeping (used
            // to derive `test` and by its installed-package test), not a
            // rolldown option, so it's the one field left out here.
            groups: CHUNK_GROUPS.map(({ packages, ...group }) => group),
            experimentalInlineCommonChunks: INLINE_COMMON_CHUNKS,
          },
          // Application groups disable recursive capture. Preserve initialization order across their chunks.
          strictExecutionOrder: true,
        }
      },
      // Enable source maps for debugging in production
      sourcemap: false,
      // Budget for Three and its renderer, shared by lazy 3D routes (#8146).
      chunkSizeWarningLimit: 1200
    }
  };
});
