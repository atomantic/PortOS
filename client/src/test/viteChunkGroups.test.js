// @vitest-environment node
// test-memo: never (the build reads the whole client tree; the memo key covers only the Vite config closure)
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { build, createLogger } from 'vite';

import { CHUNK_GROUPS, INLINE_COMMON_CHUNKS, navItemIconIds } from '../../vite.chunkGroups.js';
import viteConfig from '../../vite.config.js';
import { parseIconBarrel } from '../../vite.splitIcons.js';
import {
  evaluateRouteClosureBudgets,
  measureRouteClosures,
  REPRESENTATIVE_ROUTE_BUDGETS,
  TOTAL_JS_CHUNK_BUDGET,
} from '../../../scripts/lib/repoHealthBundle.js';

const CLIENT_DIR = resolve(import.meta.dirname, '../..');

// Resolve against the checked-in lockfiles, not an installed `node_modules`
// tree: the lockfile is deterministic, covers nested (unflattened) transitive
// dependencies the group regexes still match at any depth, and cannot be
// satisfied by a stale directory left behind by an uninstalled package.
const lockedPackageNames = () => {
  const names = new Set();
  for (const lockfile of ['package-lock.json', '../package-lock.json']) {
    const file = resolve(CLIENT_DIR, lockfile);
    if (!existsSync(file)) continue;
    for (const key of Object.keys(JSON.parse(readFileSync(file, 'utf-8')).packages ?? {})) {
      const marker = key.lastIndexOf('node_modules/');
      if (marker !== -1) names.add(key.slice(marker + 'node_modules/'.length));
    }
  }
  return [...names];
};

const LOCKED_PACKAGES = lockedPackageNames();

const isInstalled = (name) => {
  if (name.endsWith('*')) return LOCKED_PACKAGES.some((pkg) => pkg.startsWith(name.slice(0, -1)));
  // A bare `@scope` entry stands for every package published under it.
  if (name.startsWith('@') && !name.includes('/')) {
    return LOCKED_PACKAGES.some((pkg) => pkg.startsWith(`${name}/`));
  }
  return LOCKED_PACKAGES.includes(name);
};

const groupNamed = (name) => CHUNK_GROUPS.find((group) => group.name === name);

// Static import graph of the emitted chunks. A lazy entry is the target of a
// dynamic `import()`; its closure is every chunk reachable through static
// `from"./x.js"` / `import"./x.js"`. This is what a route downloads before it
// can run, which the modulepreload tags in index.html do not show (#18630).
// The minifier quotes dynamic specifiers with backticks. A `__vite__mapDeps`
// list names an entry's dependencies too, so it does not identify entries.
const staticClosures = (outDir) => {
  const assets = join(outDir, 'assets');
  const files = readdirSync(assets).filter((name) => name.endsWith('.js'));
  const known = new Set(files);
  const sizes = new Map();
  const edges = new Map();
  const lazy = new Set();
  for (const file of files) {
    const code = readFileSync(join(assets, file), 'utf8');
    sizes.set(file, statSync(join(assets, file)).size);
    const targets = (re) => [...code.matchAll(re)].map((m) => m[1]).filter((name) => known.has(name));
    edges.set(file, new Set(targets(/(?:\bfrom\s*|\bimport\s*)["'`]\.\/([^"'`]+\.js)["'`]/g)));
    for (const name of targets(/import\(\s*["'`]\.\/([^"'`]+\.js)["'`]\s*\)/g)) lazy.add(name);
  }
  const closure = (entry) => {
    const seen = new Set();
    const stack = [entry];
    while (stack.length) {
      const file = stack.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      for (const next of edges.get(file)) stack.push(next);
    }
    return seen;
  };
  return { files, lazy, sizes, closure };
};

const assertRouteClosures = (outDir, preloads) => {
  const { files, lazy, sizes, closure } = staticClosures(outDir);
  const initial = new Set();
  for (const href of preloads) for (const file of closure(href.split('/').pop())) initial.add(file);
  // The shell requests the sidebar/tab icon map at idle on every page
  // (src/lib/navItemIcons.js), so a route finds it loaded. It must stay its own
  // icon chunk: when its icons fell into `icons-lazy`, every lazy route paid
  // for them (#23924). Measured: navItemIconMap 4 KB + icons-nav 29 KB.
  const navIcons = files.find((file) => file.startsWith('navItemIconMap-') && lazy.has(file));
  expect(navIcons, 'navItemIconMap').toBeDefined();
  const navClosure = [...closure(navIcons)].filter((file) => !initial.has(file));
  expect(navClosure.filter((file) => !/^(?:navItemIconMap|icons-nav)-/.test(file))).toEqual([]);
  expect(navClosure.reduce((sum, file) => sum + sizes.get(file), 0)).toBeLessThan(45_000);
  for (const file of navClosure) initial.add(file);
  const reaches = (set, prefix) => [...set].some((file) => file.startsWith(prefix));
  const reachCount = (prefix) => [...lazy].filter((entry) => reaches(closure(entry), prefix)).length;
  expect(lazy.size).toBeGreaterThan(0);
  // The file count grows with the lazy surface: each entry, plus one shared
  // chunk per distinct set of entries using a helper (`entriesAware`). Merging
  // to cut the count widens closures (a 6 KB merge threshold doubled
  // Dashboard's bytes), so the budget is per entry; a split into one chunk per
  // module blows through it (#21535). At 400 entries the build emits ~2.5 each.
  expect(files.length).toBeLessThanOrEqual(3 * lazy.size);
  // Under HTTP/1.1 each file a route loads costs a request (largest: ~190).
  const extraFiles = (entry) => [...closure(entry)].filter((file) => !initial.has(file)).length;
  const lazyBytes = (entry, include) =>
    [...closure(entry)].filter((file) => !initial.has(file) && include(file)).reduce((sum, file) => sum + sizes.get(file), 0);
  const widest = Math.max(...[...lazy].map(extraFiles));
  expect(widest).toBeLessThanOrEqual(250);
  // A small page with no media/provider UI must not inherit unrelated chunks via
  // a merged helper (Security measured 15 KB; the old merge rule made it 263 KB, #21585).
  const security = files.find((file) => file.startsWith('Security-') && lazy.has(file));
  expect(security, 'Security').toBeDefined();
  // The common icon chunk is a deliberate shared download. Bound it separately
  // from route code so this budget still catches unrelated application helpers.
  const isSharedIconChunk = (file) => file.startsWith('icons-lazy-');
  expect(lazyBytes(security, (file) => !isSharedIconChunk(file))).toBeLessThan(60_000);
  expect(lazyBytes(security, isSharedIconChunk)).toBeLessThan(70_000);
  expect(lazyBytes(security, () => true)).toBeLessThan(90_000);
  expect(files.filter((file) => file.startsWith('_portos-icon_'))).toEqual([]);
  expect(files.some(file => file.startsWith('vendor-charts-'))).toBe(false);
  expect(reachCount('vendor-three-')).toBeLessThanOrEqual(30);
  expect(reachCount('vendor-term-')).toBeLessThanOrEqual(3);
  // The Film library loads neither the editor nor the 3D engine, and the
  // editor gets the engine only when 3D is turned on (#25545).
  const lazyChunk = (prefix) => {
    const file = files.find((name) => name.startsWith(prefix) && lazy.has(name));
    expect(file, prefix).toBeDefined();
    return file;
  };
  const library = closure(lazyChunk('Film-'));
  expect(reaches(library, 'FilmWorkspace-'), 'Film reaches the editor').toBe(false);
  expect(reaches(library, 'vendor-three-'), 'Film reaches three').toBe(false);
  expect(reaches(closure(lazyChunk('FilmWorkspace-')), 'vendor-three-'), 'Film editor reaches three').toBe(false);
  expect(reaches(closure(lazyChunk('PrevizCanvas-')), 'vendor-three-'), '3D view').toBe(true);
  for (const route of ['Dashboard-', 'Settings-', 'NotFound-']) {
    const entry = files.find((file) => file.startsWith(route) && lazy.has(file));
    expect(entry, route).toBeDefined();
    const extra = [...closure(entry)].filter((file) => !initial.has(file));
    for (const vendor of ['vendor-three-', 'vendor-term-']) {
      expect(reaches(new Set(extra), vendor), `${route} reaches ${vendor}`).toBe(false);
    }
    if (route === 'Dashboard-') {
      const bytes = extra.reduce((sum, file) => sum + sizes.get(file), 0);
      expect(bytes).toBeLessThan(1_500_000);
    }
  }
};

describe('vite chunk groups', () => {
  // The regression: a group regex naming a package that is not installed matches
  // nothing, so the named chunk quietly stops capturing what its comment claims.
  // `vendor-three` shipped that way against the removed `three-fenestra` (#5725).
  it('only names packages that are actually installed', () => {
    const missing = CHUNK_GROUPS.flatMap(({ name, packages }) =>
      (packages ?? []).filter((pkg) => !isInstalled(pkg)).map((pkg) => `${name} -> ${pkg}`));
    expect(LOCKED_PACKAGES.length).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  it('captures the whole three stack on both path separators', () => {
    const { test } = groupNamed('vendor-three');
    expect(test.test('/app/node_modules/three/build/three.module.js')).toBe(true);
    expect(test.test('/app/node_modules/three/examples/jsm/loaders/GLTFLoader.js')).toBe(false);
    expect(test.test('C:\\app\\node_modules\\three\\build\\three.module.js')).toBe(true);
    expect(test.test('C:\\app\\node_modules\\three\\examples\\jsm\\loaders\\HDRLoader.js')).toBe(false);
    // A `three`-prefixed package we do not depend on must not be swept in.
    expect(test.test('/app/node_modules/three-globe/index.js')).toBe(false);
  });

  it('splits owned icons instead of forcing a global vendor-icons preload chunk', () => {
    expect(groupNamed('vendor-icons')).toBeUndefined();
    const lazyIcons = groupNamed('icons-lazy');
    expect(lazyIcons).toBeDefined();
    expect(lazyIcons.test('\0portos-icon:Bell')).toBe(true);
    expect(lazyIcons.test('/app/client/src/components/iconsPanel/index.js')).toBe(false);
    expect(lazyIcons.priority).toBeLessThan(groupNamed('app-initial').priority);
  });

  it('keeps sidebar/tab item icons in their own chunk, below app-initial and above icons-lazy', () => {
    const navIcons = groupNamed('icons-nav');
    expect(navIcons).toBeDefined();
    expect(navItemIconIds().has('\0portos-icon:Activity')).toBe(true);
    expect(navIcons.test('\0portos-icon:Activity')).toBe(true);
    expect(navIcons.test('\0portos-icon:AlarmClock')).toBe(false);
    expect(navIcons.priority).toBeLessThan(groupNamed('app-initial').priority);
    expect(navIcons.priority).toBeGreaterThan(groupNamed('icons-lazy').priority);
  });

  it('refuses a nav icon map it cannot read instead of matching nothing', () => {
    const barrel = 'export const Bell = createIcon(nodes.Bell);\n';
    expect([...navItemIconIds("export {\n  Bell,\n} from '../components/icons';\n", barrel)]).toEqual(['\0portos-icon:Bell']);
    expect(() => navItemIconIds("export * from '../components/icons';\n", barrel)).toThrow(/one export/);
    expect(() => navItemIconIds("export { Nope } from '../components/icons';\n", barrel)).toThrow(/unknown icon Nope/);
  });

  it('keeps the owned realtime client in its own chunk on both path separators', () => {
    const { test } = groupNamed('vendor-realtime');
    expect(test.test('/app/server/lib/realtime/client.js')).toBe(true);
    expect(test.test('C:\\app\\server\\lib\\realtime\\protocol.js')).toBe(true);
    expect(test.test('/app/server/lib/realtimeStats.js')).toBe(false);
  });

  it('passes every CHUNK_GROUPS field and inlineCommonChunks config through to rolldown', () => {
    const resolved = viteConfig({ command: 'build', mode: 'production' });
    const { preserveEntrySignatures, output } = resolved.build.rolldownOptions;
    const { groups, experimentalInlineCommonChunks } = output.codeSplitting;
    expect(preserveEntrySignatures).toBe(false);
    expect(output.format).toBe('es');
    expect(experimentalInlineCommonChunks).toEqual(INLINE_COMMON_CHUNKS);
    expect(groups).toHaveLength(CHUNK_GROUPS.length);
    CHUNK_GROUPS.forEach(({ packages, ...expected }, i) => {
      expect(groups[i]).toEqual(expected);
    });
    // Pin the specific field the regression dropped: without it, this
    // assertion is silently vacuous (both sides simply lack the key).
    const initial = groups.find((g) => g.name === 'app-initial');
    expect(initial.includeDependenciesRecursively).toBe(false);
  });

  it('preserves singleton module state across lazy chunks when inlining common chunks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-inline-singleton-'));
    const outputDir = join(root, 'dist');
    try {
      writeFileSync(join(root, 'package.json'), '{"type":"module"}');
      writeFileSync(join(root, 'state.js'), 'let count = 0;\nexport const inc = () => ++count;\n');
      writeFileSync(join(root, 'a.js'), "import { inc } from './state.js';\nexport const runA = () => inc();\n");
      writeFileSync(join(root, 'b.js'), "import { inc } from './state.js';\nexport const runB = () => inc();\n");
      writeFileSync(join(root, 'entry.js'), "globalThis.__loadA = () => import('./a.js');\nglobalThis.__loadB = () => import('./b.js');\n");
      writeFileSync(join(root, 'run.mjs'), [
        "await import('./dist/entry.js');",
        'const { runA } = await globalThis.__loadA();',
        'const { runB } = await globalThis.__loadB();',
        'console.log(JSON.stringify({ first: runA(), second: runB() }));',
      ].join('\n'));

      await build({
        configFile: false,
        root,
        logLevel: 'silent',
        build: {
          outDir: outputDir,
          emptyOutDir: true,
          minify: false,
          modulePreload: false,
          rolldownOptions: {
            input: resolve(root, 'entry.js'),
            preserveEntrySignatures: false,
            output: {
              format: 'es',
              strictExecutionOrder: true,
              entryFileNames: '[name].js',
              chunkFileNames: '[name].js',
              codeSplitting: {
                experimentalInlineCommonChunks: INLINE_COMMON_CHUNKS,
              },
            },
          },
        },
      });

      const emitted = readdirSync(outputDir);
      expect(emitted).not.toContain('state.js');
      const result = execFileSync(process.execPath, [join(root, 'run.mjs')], { encoding: 'utf-8', timeout: 10_000 });
      expect(JSON.parse(result)).toEqual({ first: 1, second: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails the route closure budget evaluator when a route exceeds its file budget', () => {
    const passing = evaluateRouteClosureBudgets({
      totalJsChunks: 550,
      initialJsChunks: 7,
      routes: [
        { name: 'Dashboard', path: '/', budget: 60, files: 13, missingEntries: [], overBudget: false },
        { name: 'Wiki', path: '/wiki', budget: 45, files: 15, missingEntries: [], overBudget: false },
      ],
    });
    expect(passing.ok).toBe(true);
    expect(passing.violations).toEqual([]);
    expect(passing.summary).toContain('Wiki (/wiki): 15/45 JS files');

    const failing = evaluateRouteClosureBudgets({
      totalJsChunks: TOTAL_JS_CHUNK_BUDGET,
      initialJsChunks: 7,
      routes: [
        { name: 'Dashboard', path: '/', budget: 60, files: 61, missingEntries: [], overBudget: true },
        { name: 'Wiki', path: '/wiki', budget: 45, files: 46, missingEntries: [], overBudget: true },
        { name: 'Apps', path: '/apps', budget: 45, files: 7, missingEntries: ['Apps-'], overBudget: false },
      ],
    });
    expect(failing.ok).toBe(false);
    expect(failing.violations).toEqual([
      `Total JS chunks ${TOTAL_JS_CHUNK_BUDGET} reached budget ${TOTAL_JS_CHUNK_BUDGET}`,
      'Dashboard (/) loads 61 JS files (budget 60)',
      'Wiki (/wiki) loads 46 JS files (budget 45)',
      'Apps (/apps) missing entry chunks: Apps-',
    ]);
    expect(failing.summary).toContain('Wiki (/wiki): 46/45 JS files [OVER BUDGET]');
  });

  it('preserves module execution order when a group opts out of recursive capture', () => {
    const resolved = viteConfig({ command: 'build', mode: 'production' });
    expect(CHUNK_GROUPS.some((group) => group.includeDependenciesRecursively === false)).toBe(true);
    expect(resolved.build.rolldownOptions.output.strictExecutionOrder).toBe(true);
  });

  it('executes cross-chunk superclass modules before their lazy subclass', async () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-chunk-order-'));
    const outputDir = join(root, 'dist');

    try {
      writeFileSync(join(root, 'package.json'), '{"type":"module"}');
      writeFileSync(join(root, 'entry.js'), "globalThis.__portosFeaturePromise = import('./feature.js');\n");
      writeFileSync(join(root, 'base.js'), "globalThis.__portosChunkOrder.push('base'); export class Base {}\n");
      writeFileSync(join(root, 'feature.js'), [
        "import { Base } from './base.js';",
        "globalThis.__portosChunkOrder.push('feature');",
        'export class Feature extends Base {}',
        'export { Base };',
      ].join('\n'));
      writeFileSync(join(root, 'run.mjs'), [
        'globalThis.__portosChunkOrder = [];',
        "await import('./dist/entry.js');",
        'const { Base, Feature } = await globalThis.__portosFeaturePromise;',
        "console.log(JSON.stringify({ order: globalThis.__portosChunkOrder, instanceOfBase: new Feature() instanceof Base }));",
      ].join('\n'));

      await build({
        configFile: false,
        root,
        logLevel: 'silent',
        build: {
          outDir: outputDir,
          emptyOutDir: true,
          minify: false,
          modulePreload: false,
          rolldownOptions: {
            input: resolve(root, 'entry.js'),
            output: {
              strictExecutionOrder: true,
              entryFileNames: '[name].js',
              chunkFileNames: '[name].js',
              codeSplitting: {
                groups: [{
                  name: 'shared-base',
                  test: (id) => /[/\\]base\.js$/.test(id),
                  includeDependenciesRecursively: false,
                }],
              },
            },
          },
        },
      });

      expect(readdirSync(outputDir)).toContain('shared-base.js');
      const result = execFileSync(process.execPath, [join(root, 'run.mjs')], { encoding: 'utf-8', timeout: 10_000 });
      expect(JSON.parse(result)).toEqual({ order: ['base', 'feature'], instanceOfBase: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Cold boot is HTTP/1.1 (six connections per origin). Shared helpers must
  // coalesce, and the lazy vendor chunks must stay out of index.html (#17620).
  it('ranks vendor groups above app-initial and has no shared-app merge group', () => {
    const resolved = viteConfig({ command: 'build', mode: 'production' });
    const { minSize, groups } = resolved.build.rolldownOptions.output.codeSplitting;
    expect(minSize).toBe(15_000);
    const initial = groups.find((group) => group.name === 'app-initial');
    expect(initial.tags).toEqual(['$initial']);
    expect(groups.some((group) => group.name === 'app-shared')).toBe(false);
    // Rolldown reads priority as an unsigned 32-bit number: a negative value
    // wraps near 2^32 and outranks every other group (#20751).
    for (const group of groups) {
      expect(group.priority, group.name).toBeGreaterThanOrEqual(0);
      if (!group.name.startsWith('vendor-')) continue;
      expect(group.priority, group.name).toBeGreaterThan(initial.priority);
      expect(group.minSize).toBe(0);
    }
    expect(groups.map((group) => group.name)).toEqual(CHUNK_GROUPS.map((group) => group.name));
  });

  it('keeps the cold-boot preload set small and free of lazy vendors', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'portos-chunk-boot-'));
    const warnings = [];
    const logger = createLogger('warn', { allowClearScreen: false });
    const record = (msg) => {
      warnings.push(String(msg));
    };
    logger.warn = record;
    logger.warnOnce = record;
    try {
      await build({
        configFile: resolve(CLIENT_DIR, 'vite.config.js'),
        root: CLIENT_DIR,
        logLevel: 'warn',
        customLogger: logger,
        build: { outDir, emptyOutDir: true },
      });
      const html = readFileSync(join(outDir, 'index.html'), 'utf8');
      const preloads = [...html.matchAll(/<link\b[^>]*>/g)]
        .map((match) => match[0])
        .filter((tag) => /\brel="modulepreload"/.test(tag))
        .map((tag) => tag.match(/\bhref="([^"]+)"/)[1]);
      expect(preloads.length).toBeLessThanOrEqual(12);
      const lazyVendor = /\/vendor-(?:three|term)-/;
      for (const href of preloads) {
        expect(href, href).not.toMatch(lazyVendor);
        const file = join(outDir, href.replace(/^\//, ''));
        const bytes = statSync(file).size;
        const name = href.split('/').pop();
        // Rolldown's runtime, Vite's preload helper, and the shell wrapper that
        // calls `app-initial` are bundler plumbing, not shared app utilities.
        if (bytes < 2048) expect(name, name).toMatch(/^(?:rolldown-runtime|preload-helper|client)-/);
      }
      const jsFiles = readdirSync(join(outDir, 'assets')).filter((name) => name.endsWith('.js'));
      // A group that captures nothing, or loses every module to another group,
      // emits no chunk. Groups may suffix their name with `~…`.
      const emptyGroups = CHUNK_GROUPS.map((group) => group.name)
        .filter((name) => !jsFiles.some((file) => file.startsWith(`${name}-`) || file.startsWith(`${name}~`)));
      expect(emptyGroups).toEqual([]);
      assertRouteClosures(outDir, preloads);
      const routeBudget = evaluateRouteClosureBudgets(measureRouteClosures(outDir));
      expect(routeBudget.violations, routeBudget.summary).toEqual([]);
      expect(REPRESENTATIVE_ROUTE_BUDGETS).toHaveLength(12);
      // Cold-boot JS and CSS stay free of lazy classifier metadata, modal chrome,
      // notification panel markup, and voice transceiver styles (#21759).
      const initialJsFile = jsFiles.find((file) => file.startsWith('app-initial-'));
      expect(initialJsFile).toBeDefined();
      const initialJs = readFileSync(join(outDir, 'assets', initialJsFile), 'utf8');
      expect(initialJs).not.toContain('OpenJEV');
      expect(initialJs).not.toContain('closeOnBackdrop');
      expect(initialJs).not.toContain('New notifications');
      const cssHref = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/g)]
        .map((match) => match[0].match(/\bhref="([^"]+)"/)?.[1])
        .find(Boolean);
      expect(cssHref).toBeDefined();
      const initialCss = readFileSync(join(outDir, cssHref.replace(/^\//, '')), 'utf8');
      expect(initialCss).not.toContain('.satphone-chassis');
      expect(initialCss).not.toContain('.satphone-key');
      expect(warnings, warnings.join('\n')).toEqual([]);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('parses every icon export and alias in components/icons/index.js', async () => {
    const [iconsMod, source] = await Promise.all([
      import('../components/icons/index.js'),
      Promise.resolve(readFileSync(resolve(CLIENT_DIR, 'src/components/icons/index.js'), 'utf8')),
    ]);
    const parsed = parseIconBarrel(source);
    expect([...parsed.keys()].sort()).toEqual(Object.keys(iconsMod).sort());
    expect(parsed.get('TriangleAlert')).toBe(parsed.get('AlertTriangle'));
    expect(parsed.get('Infinity')).toBe('InfinityIcon');
    expect(parsed.get('Map')).toBe('MapIcon');
  });

  it('keeps package names from bleeding across the separator', () => {
    // A declared name must match a whole path segment: `react` must not swallow
    // `react-redux`. The trailing separator is what enforces that.
    const { test } = groupNamed('vendor-react');
    expect(test.test('/app/node_modules/react/index.js')).toBe(true);
    expect(test.test('/app/node_modules/react-redux/index.js')).toBe(false);
  });
});
