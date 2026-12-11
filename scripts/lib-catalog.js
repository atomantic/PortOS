#!/usr/bin/env node

/**
 * Print the shared-module catalog, derived on demand from module headers.
 *
 * Every module directly inside a catalog directory (`CATALOG_DIRS`) opens with
 * a comment whose first paragraph is a one-sentence summary of at most
 * `SUMMARY_MAX` characters. Longer rationale follows in the same comment, next
 * to the code it describes. Each catalog directory has a test that fails on a
 * missing or over-length summary, and this
 * script prints `path — summary — exported names` for every module whose path,
 * exports or header matches all of the given terms (case-insensitive).
 *
 * Search walks the shared-module roots, skipping fixtures, vendored code and
 * toolkit internals. `--services` adds `server/services/**` on demand.
 *
 *   node scripts/lib-catalog.js [term ...] [--dir <search dir>] [--services]
 *   node scripts/lib-catalog.js --routes [term ...]
 *   node scripts/lib-catalog.js --nav [term ...]
 *   node scripts/lib-catalog.js --area <id|file>
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { CATALOG_ROOTS, exportedNames, isCatalogModuleFile, leadingCommentLines, moduleSummary, SUMMARY_MAX } from './lib/moduleCatalog.js';

export { CATALOG_DIRS, exportedNames, leadingCommentLines, moduleSummary, SUMMARY_MAX } from './lib/moduleCatalog.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

// Test data and vendored code are not reusable helpers.
const EXCLUDED_DIR_NAMES = new Set(['fixtures', '__fixtures__', 'node_modules']);
const EXCLUDED_DIR_PATHS = new Set(['lib/slashdo', 'server/lib/aiToolkit/internal']);

/** `base` and every non-excluded subdirectory below it (repo-relative, sorted); [] when `base` is absent. */
function walkDirs(base, root) {
  if (!existsSync(join(root, base))) return [];
  const subdirs = readdirSync(join(root, base), { withFileTypes: true })
    .filter((e) => e.isDirectory() && !EXCLUDED_DIR_NAMES.has(e.name) && !EXCLUDED_DIR_PATHS.has(`${base}/${e.name}`))
    .map((e) => e.name)
    .sort();
  return [base, ...subdirs.flatMap((name) => walkDirs(`${base}/${name}`, root))];
}

/** Every directory `searchCatalog` covers by default, a superset of `CATALOG_DIRS`. */
export const discoverSearchDirs = (root = ROOT) => CATALOG_ROOTS.flatMap((base) => walkDirs(base, root));

/** `server/services` and its subdirectories, searched only on request. */
export const discoverServicesDirs = (root = ROOT) => walkDirs('server/services', root);

/** Module filenames directly inside `dir` (repo-relative), without loading their source. */
export function catalogModuleNames(dir, root = ROOT) {
  return readdirSync(join(root, dir), { withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && isCatalogModuleFile(entry.name))
    .map((entry) => entry.name);
}

/** One entry per module directly inside `dir` (repo-relative). */
export function catalogDir(dir, root = ROOT) {
  return catalogModuleNames(dir, root)
    .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
    .map((name) => {
      const source = readFileSync(join(root, dir, name), 'utf8');
      return {
        path: `${dir}/${name}`,
        summary: moduleSummary(source),
        exports: exportedNames(source),
        header: (leadingCommentLines(source) ?? []).join(' '),
      };
    });
}

/** Modules in `dir` whose summary is missing or longer than `SUMMARY_MAX`. */
export function summaryProblems(dir, root = ROOT) {
  return catalogDir(dir, root)
    .filter(({ summary }) => !summary || summary.length > SUMMARY_MAX)
    .map(({ path, summary }) => (summary
      ? `${path}: summary is ${summary.length} chars (max ${SUMMARY_MAX}); split the first header paragraph`
      : `${path}: missing header — open the file with a one-sentence summary comment`));
}

export function searchCatalog(terms, { root = ROOT, dirs = discoverSearchDirs(root) } = {}) {
  const needles = terms.map((term) => term.toLowerCase());
  return dirs.flatMap((dir) => catalogDir(dir, root)).filter((entry) => {
    const haystack = `${entry.path} ${entry.exports.join(' ')} ${entry.header}`.toLowerCase();
    return needles.every((needle) => haystack.includes(needle));
  });
}

export const formatEntry = ({ path, summary, exports }) => `${path} — ${summary || '(no summary)'} — ${exports.join(', ') || '(no exports)'}`;

async function runAreaDiscovery(query) {
  const { getFeatureArea, areasForFile } = await import('../server/lib/featureAreas.js');
  const area = getFeatureArea(query.toLowerCase());
  const file = query.replaceAll('\\', '/').replace(/^\.\//, '');
  const areas = area ? [area] : areasForFile(file);
  if (!area) {
    const { trackedFiles } = await import('./lib/trackedFiles.js');
    const relativeFile = !isAbsolute(file) && !file.startsWith('../') && posix.normalize(file) === file;
    if (!relativeFile || !trackedFiles(ROOT, [`:(top,literal)${file}`]).includes(file)
      || lstatSync(join(ROOT, file), { throwIfNoEntry: false })?.isDirectory() !== false) {
      console.error(`Not a tracked file: ${JSON.stringify(query)}`);
      return 1;
    }
  }
  if (!areas.length) console.log('shared code: no feature area (server/lib/featureAreas.js)');
  for (const { id, label, codeGlobs } of areas) {
    console.log([`${id} — ${label}`, ...codeGlobs.map((glob) => `  ${glob}`)].join('\n'));
  }
  return 0;
}

async function discoveryRows(mode) {
  if (mode === '--routes') {
    const { getApiRouteCatalog } = await import('../server/lib/apiRouteGraph.js');
    return getApiRouteCatalog().routes.map(({ method, path, sources }) => `${method} ${path} — ${sources.join(', ')}`);
  }

  const { NAV_COMMANDS_WITH_SEARCH } = await import('../server/lib/navSearchMetadata.js');
  return NAV_COMMANDS_WITH_SEARCH.map(({ id, path, section, label, aliases = [], keywords = [] }) => ({
    row: `${id} — ${path} — ${section} — ${label}`,
    search: `${id} ${path} ${section} ${label} ${aliases.join(' ')} ${keywords.join(' ')}`,
  }));
}

const DISCOVERY_MODES = new Set(['--routes', '--nav', '--area']);

async function runDiscovery([mode, ...terms]) {
  if (!DISCOVERY_MODES.has(mode) || terms.some((term) => term.startsWith('--'))
    || (mode === '--area' && (terms.length !== 1 || !terms[0]))) {
    console.error('Usage: lib-catalog.js --routes [term ...] | --nav [term ...] | --area <id|file>');
    return 2;
  }

  if (mode === '--area') return runAreaDiscovery(terms[0]);
  const rows = await discoveryRows(mode);
  const needles = terms.map((term) => term.toLowerCase());
  const matches = rows.filter((entry) => {
    const haystack = (typeof entry === 'string' ? entry : `${entry.row} ${entry.search}`).toLowerCase();
    return needles.every((needle) => haystack.includes(needle));
  });
  for (const entry of matches) console.log(typeof entry === 'string' ? entry : entry.row);
  return matches.length ? 0 : 1;
}

function runModuleSearch(args) {
  const dirs = [];
  const terms = [];
  let services = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dir') dirs.push(args[++i]?.replace(/\/+$/, ''));
    else if (args[i] === '--services') services = true;
    else terms.push(args[i]);
  }
  const known = [...discoverSearchDirs(), ...(services ? discoverServicesDirs() : [])];
  const unknown = dirs.filter((dir) => !known.includes(dir));
  if (unknown.length) {
    console.error(`❌ Not a search directory: ${unknown.join(', ')} (one of ${known.join(', ')}${services ? '' : '; add --services for server/services'})`);
    return 2;
  }
  const searched = dirs.length ? dirs : known;
  const matches = searchCatalog(terms, { dirs: searched });
  for (const entry of matches) console.log(formatEntry(entry));
  return matches.length ? 0 : 1;
}

if (isDirectlyInvoked(import.meta.url)) {
  const args = process.argv.slice(2);
  process.exitCode = args.some((arg) => DISCOVERY_MODES.has(arg))
    ? await runDiscovery(args)
    : runModuleSearch(args);
}
