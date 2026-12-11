// The publisher keeps old hashed chunks for tabs still using an older index.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { moduleImports } from './sourceTokens.js';

const DIST = 'client/dist';
const CHUNK = /\.(?:js|css)$/i;
const HASHED_CHUNK = /-[\w-]{8}(?=\.(?:js|css)$)/i;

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
  return {
    status: complete ? 'available' : 'partial',
    initialBytes: html === undefined || missingInitialAssets.length ? null
      : ranked.reduce((sum, { path, bytes }) => sum + (initial.has(path) ? bytes : 0), 0),
    missingInitialAssets: missingInitialAssets.map((path) => `${DIST}/${path}`),
    missingBuildAssets: missingBuildAssets.map((path) => `${DIST}/${path}`),
    largest: largest.map(({ path, bytes }) => ({ path: `${DIST}/${path}`, bytes })),
    retained: complete || manifest !== undefined
      ? { count: retained.length, bytes: retained.reduce((sum, { bytes }) => sum + bytes, 0) } : null,
  };
}
