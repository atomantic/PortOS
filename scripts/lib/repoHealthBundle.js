// The publisher keeps old hashed chunks for tabs still using an older index.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { moduleImports } from './sourceTokens.js';

const DIST = 'client/dist';
const CHUNK = /\.(?:js|css)$/i;
const HASHED_CHUNK = /-[\w-]{8}(?=\.(?:js|css)$)/i;
const STATIC_JS_IMPORT_RE = /(?:\bfrom\s*|\bimport\s*)["'`]\.\/([^"'`]+\.js)["'`]/g;
const DYNAMIC_JS_IMPORT_RE = /import\(\s*["'`]\.\/([^"'`]+\.js)["'`]\s*\)/g;

export const TOTAL_JS_CHUNK_BUDGET = 700;

export const REPRESENTATIVE_ROUTE_BUDGETS = [
  { name: 'Dashboard', path: '/', entries: ['Dashboard-'], budget: 60 },
  { name: 'Wiki', path: '/wiki', entries: ['Wiki-'], budget: 45 },
  { name: 'Apps', path: '/apps', entries: ['AppsRoutes-', 'Apps-'], budget: 45 },
  { name: 'Goals', path: '/goals', entries: ['Goals-'], budget: 45 },
  { name: 'Brain', path: '/brain', entries: ['Brain-', 'InboxTab-'], budget: 45 },
  { name: 'Chief of Staff', path: '/cos', entries: ['ChiefOfStaff-'], budget: 45 },
  { name: 'Media Gallery', path: '/media/gallery', entries: ['MediaRoutes-', 'MediaGen-', 'MediaHistory-'], budget: 45 },
  { name: 'Mood Boards', path: '/mood-boards', entries: ['MoodBoards-'], budget: 45 },
  { name: 'Pipeline', path: '/pipeline', entries: ['PipelineRoutes-', 'Pipeline-'], budget: 45 },
  { name: 'Settings', path: '/settings', entries: ['Settings-'], budget: 45 },
  { name: 'Music Video board', path: '/music-video/:projectId/board', entries: ['MusicVideoRoutes-', 'MusicVideo-', 'ProjectWorkspace-', 'PlanStage-'], budget: 45 },
  { name: 'Messages', path: '/messages', entries: ['Messages-'], budget: 45 },
];

function readOptional(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function assetFiles(root, directory = 'assets') {
  let entries;
  try {
    entries = readdirSync(join(root, directory), { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
  return entries.flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return assetFiles(root, path);
    return entry.isFile() ? [{ path, bytes: statSync(join(root, path)).size }] : [];
  });
}

function assetPath(reference, importer) {
  if (!reference || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(reference)) return null;
  const name = reference.split(/[?#]/)[0];
  const path = name.startsWith('/') ? posix.normalize(name).slice(1)
    : posix.normalize(posix.join(posix.dirname(importer), name));
  return path.startsWith('assets/') ? path : null;
}

function htmlAssets(html) {
  const assets = new Set();
  for (const [, tag, attrs] of html?.matchAll(/<(script|link|img|source)\b([^>]+)>/gi) ?? []) {
    const attributes = new Map([...attrs.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
      .map(([, key, double, single, bare]) => [key.toLowerCase(), double ?? single ?? bare]));
    const link = tag.toLowerCase() === 'link';
    if (link && !/^(?:modulepreload|preload|stylesheet|icon|apple-touch-icon|manifest)$/i.test(attributes.get('rel') ?? '')) continue;
    const path = assetPath(attributes.get(link ? 'href' : 'src'), 'index.html');
    if (path) assets.add(path);
  }
  return assets;
}

function chunkReferences(text, path, known) {
  if (path.endsWith('.css')) {
    const references = text.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^\s)]+))\s*\)|@import\s+(?:"([^"]+)"|'([^']+)')/g);
    return [...references].map(([, double, single, bare, importDouble, importSingle]) =>
      assetPath(double ?? single ?? bare ?? importDouble ?? importSingle, path));
  }
  const { statics, deferred, assetUrls } = moduleImports(text, { jsx: false, includeAssetUrls: true });
  const imports = [...statics, ...deferred, ...assetUrls]
    .filter((reference) => reference.startsWith('.') || reference.startsWith('/'))
    .map((reference) => assetPath(reference, path));
  // Vite's preload table and emitted URL constants are rooted at index.html.
  // Match existing files so application strings with the same prefix stay out of the graph.
  const preload = [...text.matchAll(/(["'`])(\/?assets\/[^"'`\s]+)\1/g)]
    .map(([, , reference]) => assetPath(reference, 'index.html'))
    .filter((reference) => known.has(reference));
  return [...imports, ...preload];
}

function walkBuild(root, initial, known) {
  const active = new Set(initial);
  const missing = [];
  for (const path of active) {
    if (!known.has(path)) missing.push(path);
    else if (CHUNK.test(path)) {
      const text = readFileSync(join(root, path), 'utf8');
      for (const dependency of chunkReferences(text, path, known)) if (dependency) active.add(dependency);
    }
  }
  return { active, missing };
}

function publishedBuild(manifest, known) {
  const builds = JSON.parse(manifest);
  const assets = builds?.[0]?.assets;
  if (!Array.isArray(builds) || !Array.isArray(assets) || assets.some((path) => typeof path !== 'string')) {
    throw new TypeError('Invalid published build manifest');
  }
  const active = new Set(assets);
  return { active, missing: [...active].filter((path) => !known.has(path)) };
}

function activeJsFilenames(distDir, activeFiles) {
  const assetsDir = join(distDir, 'assets');
  if (activeFiles) {
    return [...activeFiles]
      .filter((path) => path.startsWith('assets/') && !path.slice('assets/'.length).includes('/') && path.endsWith('.js'))
      .map((path) => path.slice('assets/'.length))
      .sort();
  }
  const manifest = readOptional(join(distDir, '.published-builds.json'));
  if (manifest !== undefined) {
    const builds = JSON.parse(manifest);
    const assets = builds?.[0]?.assets;
    if (Array.isArray(assets)) {
      return assets
        .filter((path) => typeof path === 'string' && path.startsWith('assets/') && !path.slice('assets/'.length).includes('/') && path.endsWith('.js'))
        .map((path) => path.slice('assets/'.length))
        .sort();
    }
  }
  try {
    return readdirSync(assetsDir).filter((name) => name.endsWith('.js')).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function measureRouteClosures(distDir, { activeFiles, routes = REPRESENTATIVE_ROUTE_BUDGETS } = {}) {
  const assetsDir = join(distDir, 'assets');
  const html = readOptional(join(distDir, 'index.html'));
  const jsFiles = activeJsFilenames(distDir, activeFiles);
  const known = new Set(jsFiles);
  const edges = new Map();
  const lazy = new Set();

  for (const file of jsFiles) {
    const code = readOptional(join(assetsDir, file));
    if (code === undefined) continue;
    const statics = new Set();
    for (const match of code.matchAll(STATIC_JS_IMPORT_RE)) {
      if (known.has(match[1])) statics.add(match[1]);
    }
    edges.set(file, statics);
    for (const match of code.matchAll(DYNAMIC_JS_IMPORT_RE)) {
      if (known.has(match[1])) lazy.add(match[1]);
    }
  }

  const closure = (entry) => {
    const seen = new Set();
    const stack = [entry];
    while (stack.length) {
      const file = stack.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      for (const next of edges.get(file) ?? []) stack.push(next);
    }
    return seen;
  };

  const initialJs = new Set();
  for (const path of htmlAssets(html)) {
    if (!path.startsWith('assets/') || !path.endsWith('.js')) continue;
    const file = path.slice('assets/'.length);
    if (!known.has(file)) continue;
    for (const dep of closure(file)) initialJs.add(dep);
  }

  const measuredRoutes = routes.map(({ name, path, entries, budget }) => {
    const filesInRoute = new Set(initialJs);
    const missingEntries = [];
    for (const prefix of entries) {
      const matched = jsFiles.find((file) => file.startsWith(prefix) && lazy.has(file));
      if (!matched) {
        missingEntries.push(prefix);
        continue;
      }
      for (const dep of closure(matched)) filesInRoute.add(dep);
    }
    return {
      name,
      path,
      budget,
      files: filesInRoute.size,
      missingEntries,
      overBudget: filesInRoute.size > budget,
    };
  });

  return {
    totalJsChunks: jsFiles.length,
    initialJsChunks: initialJs.size,
    routes: measuredRoutes,
  };
}

export function evaluateRouteClosureBudgets(measurement, { totalJsBudget = TOTAL_JS_CHUNK_BUDGET } = {}) {
  const violations = [];
  if (measurement.totalJsChunks >= totalJsBudget) {
    violations.push(`Total JS chunks ${measurement.totalJsChunks} reached budget ${totalJsBudget}`);
  }
  for (const route of measurement.routes) {
    if (route.missingEntries.length) {
      violations.push(`${route.name} (${route.path}) missing entry chunks: ${route.missingEntries.join(', ')}`);
    } else if (route.overBudget) {
      violations.push(`${route.name} (${route.path}) loads ${route.files} JS files (budget ${route.budget})`);
    }
  }
  const summary = [
    `Total JS chunks: ${measurement.totalJsChunks} (budget < ${totalJsBudget}, initial: ${measurement.initialJsChunks})`,
    ...measurement.routes.map((route) =>
      `  ${route.name} (${route.path}): ${route.files}/${route.budget} JS files`
      + (route.missingEntries.length ? ` [MISSING: ${route.missingEntries.join(', ')}]` : route.overBudget ? ' [OVER BUDGET]' : '')),
  ].join('\n');
  return { ok: violations.length === 0, violations, summary };
}

export function auditBundle(repo, limit) {
  const root = join(repo, DIST);
  const files = assetFiles(root);
  if (!files.length) return { status: 'missing' };
  const known = new Set(files.map(({ path }) => path));
  const html = readOptional(join(root, 'index.html'));
  const initial = htmlAssets(html);
  const manifest = readOptional(join(root, '.published-builds.json'));
  const { active, missing } = manifest === undefined
    ? walkBuild(root, initial, known) : publishedBuild(manifest, known);
  const missingInitialAssets = [...initial].filter((path) => !known.has(path) || !active.has(path)).sort();
  const missingBuildAssets = missing.filter((path) => !initial.has(path)).sort();
  const complete = html !== undefined && !missingInitialAssets.length && !missingBuildAssets.length;
  const ranked = files.filter(({ path }) => active.has(path) && CHUNK.test(path))
    .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  const names = new Set();
  const largest = ranked.filter(({ path }) => {
    const name = path.replace(HASHED_CHUNK, '');
    if (names.has(name)) return false;
    names.add(name);
    return true;
  }).slice(0, limit);
  const retained = files.filter(({ path }) => !active.has(path));
  const measured = html === undefined ? null : measureRouteClosures(root, { activeFiles: active });
  const routeClosures = measured
    ? measured.routes
      .filter((route) => route.missingEntries.length === 0)
      .map(({ name, path, files: count, budget }) => ({ name, path, files: count, budget }))
    : [];
  return {
    status: complete ? 'available' : 'partial',
    initialBytes: html === undefined || missingInitialAssets.length ? null
      : ranked.reduce((sum, { path, bytes }) => sum + (initial.has(path) ? bytes : 0), 0),
    jsChunkCount: [...active].filter((path) => known.has(path) && path.endsWith('.js')).length,
    routeClosures,
    missingInitialAssets: missingInitialAssets.map((path) => `${DIST}/${path}`),
    missingBuildAssets: missingBuildAssets.map((path) => `${DIST}/${path}`),
    largest: largest.map(({ path, bytes }) => ({ path: `${DIST}/${path}`, bytes })),
    retained: complete || manifest !== undefined
      ? { count: retained.length, bytes: retained.reduce((sum, { bytes }) => sum + bytes, 0) } : null,
  };
}
