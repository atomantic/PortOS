import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { parseIconBarrel, VIRTUAL_ICON_PREFIX } from './vite.splitIcons.js';

// Vendor chunk groups for rolldown's `output.codeSplitting.groups` (Vite 8).
//
// Declared as package NAMES rather than as hand-written regexes so the grouping
// can be checked against what is actually installed. A group regex naming a
// package nobody installs matches nothing and quietly stops guaranteeing
// chunk placement.
//
// Conventions for a `packages` entry:
//   'three'        an exact package name
//   '@xterm'       a scope — every package published under it
//   'd3-*'         a family prefix — every `d3-<something>` package
// `buildGroupTest` renders them back into the module-id regex rolldown matches
// with. Use `[\\/]` (not `/`) for the separator so the regexes match on Windows.

const PATH_SEP = '[\\\\/]';

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const packagePattern = (name) =>
  name.endsWith('*')
    ? `${escapeRegex(name.slice(0, -1))}[^\\\\/]+`
    : escapeRegex(name);

/** Module-id regex capturing every module published by one of `packages`. */
const buildGroupTest = (packages, suffix = '') =>
  new RegExp(`${PATH_SEP}node_modules${PATH_SEP}(${packages.map(packagePattern).join('|')})${PATH_SEP}${suffix}`);

// Higher priority wins a module that two groups match. Rolldown reads the value
// as an unsigned 32-bit number, so never use a negative one: it wraps near 2^32
// and outranks every other group, which left the path-matched vendor groups
// empty behind `app-initial` (#20751).
const VENDOR_PRIORITY = 3;
const APP_INITIAL_PRIORITY = 2;
const NAV_ICONS_PRIORITY = 1;
const LAZY_ICONS_PRIORITY = 0;

const VENDOR_CHUNK_GROUPS = [
  { name: 'vendor-react', packages: ['react', 'react-dom'] },
  // The owned Socket.IO-compatible client (server/lib/realtime, shared with the
  // server's protocol code): loaded by the shell on every page but rarely
  // changed, so it keeps the long-cached chunk socket.io-client had. Matched by
  // path.
  { name: 'vendor-realtime', test: new RegExp(`${PATH_SEP}server${PATH_SEP}lib${PATH_SEP}realtime${PATH_SEP}`) },
  // Keep asset-only addons (GLTF, Draco, HDR, USDZ) in their importers'
  // lazy closures. Procedural scenes need only the shared renderer.
  { name: 'vendor-three', packages: ['three'], test: buildGroupTest(['three'], `(?!examples${PATH_SEP})`) },
  // Terminal emulator (xterm) — Shell page only
  { name: 'vendor-term', packages: ['@xterm'] },
].map((group) => ({
  ...group,
  test: group.test ?? buildGroupTest(group.packages),
  // `output.codeSplitting.minSize` is the fallback for a group that omits
  // `minSize`. These named vendor chunks must still emit when they are smaller
  // than the shared-app floor; `0` is rolldown's own default and opts out of
  // that fallback (#17620).
  minSize: 0,
  priority: VENDOR_PRIORITY,
}));

// Application modules (anything that is not a dependency). The path-matched
// vendor groups also match these, and win them by priority.
// `app-initial` is only the cold-load graph (`$initial`): one chunk instead of
// a modulepreload per shared helper, without pulling a lazy route into the
// shell. Everything else is left to rolldown's default placement by consumer
// set, so a page loads only chunks some module of its own reaches. A tuned
// `app-shared` group (merge threshold 3_000) folded tiny helpers into unrelated
// neighbours and made lazy pages download ~24% bytes they never import (#21585).
// Do not reintroduce a shared-app group without re-measuring per-page lazy
// closures; the build test pins a small page's closure.
const APP_MODULE = /\.(?:jsx?|tsx?|mjs|cjs|json)(?:\?.*)?$/;
// Anchor to this checkout. A build that loads vite.config.js with a scratch
// root (the bundle-report fixture) is not the PortOS graph and must keep its
// own single entry chunk.
const REPO_ROOT = resolve(import.meta.dirname, '..');
// Escape each segment on its own. Replacing separators after escaping the
// whole path also rewrites the backslash in `\.`, so `github.com` never matches.
const IN_REPO = new RegExp(`^${REPO_ROOT.split(/[\\/]/).map(escapeRegex).join('[\\\\/]')}[\\\\/]`);

const isAppModule = (id) =>
  id.startsWith('\0portos-icon:')
  || (APP_MODULE.test(id) && IN_REPO.test(id) && !/[\\/]node_modules[\\/]/.test(id) && !id.startsWith('\0'));

// Inline small automatic common chunks into their consumers via Rolldown's
// `__share` runtime registry (#24225). Path-matched `shared-hooks`/`shared-api`/
// `shared-lib`/`shared-ui` groups with `minShareCount: 2` force unrelated pages
// (e.g. Security, Wiki) to download cross-domain helpers (+39% to +126% brotli
// bytes, regressing #21585) and leave `components/<domain>` common chunks split
// (~930 total JS files). Inlining automatic common chunks below `maxSize` (up
// to `maxDuplicatedSize` total duplication across consumers) eliminates tiny
// HTTP/1.1 requests without cross-route contamination while preserving module
// singleton identity and execution order.
export const INLINE_COMMON_CHUNKS = {
  maxSize: 40_000,
  maxDuplicatedSize: 500_000,
};

// Virtual icon ids the lazy sidebar/tab icon map (src/lib/navItemIconMap.js)
// re-exports. Throws when the map's export list no longer parses, so the group
// can never silently match nothing.
export const navItemIconIds = (
  mapSource = readFileSync(resolve(import.meta.dirname, 'src/lib/navItemIconMap.js'), 'utf8'),
  barrelSource = readFileSync(resolve(import.meta.dirname, 'src/components/icons/index.js'), 'utf8'),
) => {
  const list = mapSource.match(/^export \{([^}]+)\} from '\.\.\/components\/icons';$/m);
  if (!list) throw new Error('chunkGroups: navItemIconMap.js must re-export icons as one export { ... } from list');
  const barrel = parseIconBarrel(barrelSource);
  return new Set(list[1].split(',').map((name) => name.trim()).filter(Boolean).map((name) => {
    const nodeKey = barrel.get(name);
    if (!nodeKey) throw new Error(`chunkGroups: navItemIconMap.js re-exports unknown icon ${name}`);
    return `${VIRTUAL_ICON_PREFIX}${nodeKey}`;
  }));
};

// Read on the first virtual icon id, not at config load: a config loaded with a
// scratch root (the workspace-cache fixture) has no src/ tree to read.
let navIconIds = null;
const isNavItemIcon = (id) => id.startsWith(VIRTUAL_ICON_PREFIX) && (navIconIds ??= navItemIconIds()).has(id);

const APP_CHUNK_GROUPS = [
  {
    name: 'app-initial',
    test: isAppModule,
    tags: ['$initial'],
    priority: APP_INITIAL_PRIORITY,
    minSize: 0,
    includeDependenciesRecursively: false,
  },
  // Sidebar/tab item icons. The shell requests navItemIconMap.js at idle on
  // every page (#23765), so these ship in one chunk of their own that the nav
  // loads, rather than inflating `icons-lazy`, which every lazy route
  // downloads (#23924). `app-initial` still wins any the shell renders at boot.
  {
    name: 'icons-nav',
    test: isNavItemIcon,
    priority: NAV_ICONS_PRIORITY,
    minSize: 0,
    includeDependenciesRecursively: false,
  },
  // Icons not reachable from cold boot (`app-initial` wins `$initial` icons by
  // priority). Single-route icons stay inlined in their route chunk; icons
  // shared across lazy routes coalesce here instead of emitting hundreds of
  // tiny per-consumer-set icon chunks.
  {
    name: 'icons-lazy',
    test: (id) => id.startsWith('\0portos-icon:'),
    priority: LAZY_ICONS_PRIORITY,
    minShareCount: 2,
    minSize: 0,
    includeDependenciesRecursively: false,
  },
];

export const CHUNK_GROUPS = [...VENDOR_CHUNK_GROUPS, ...APP_CHUNK_GROUPS];
