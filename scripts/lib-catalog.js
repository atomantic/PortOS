#!/usr/bin/env node

/**
 * Print the shared-module catalog, derived on demand from module headers.
 *
 * Every module directly inside a catalog directory (discovered from disk) opens with
 * a comment whose first paragraph is a one-sentence summary. Longer rationale
 * follows in the same comment, next to the code it describes. The structural guard
 * `server/test/guards/modules/moduleSummaries.test.js` fails on a missing
 * summary (also in `server/services/musicVideo/**` and the Writers Room
 * `film*.js` services). A listing prints at most `SUMMARY_MAX` characters of a
 * summary, while search reads the whole header. This
 * script prints `path — summary — exported names` for every module whose path,
 * exports or header matches all of the given terms (case-insensitive).
 *
 * Search ranks shared modules and then server services. It skips fixtures,
 * vendored code, toolkit internals and feature-specific component folders;
 * `--dir client/src/components/cos` (any component folder, `client/src/pages`,
 * `server/routes` or `server/sockets`) searches one of those trees on request.
 * Without `--dir`, a separate `feature files (by name):` group names the files in
 * those trees whose names hold the words (`lib/featureFiles.js`); a phrase with such
 * files prints only the first few shared matches above them.
 *
 * Filler words are ignored, a few everyday words also match their synonyms, a
 * word of three letters or fewer matches only as a whole word, and when fewer
 * than `FEW_MATCHES` modules match every word, a labelled group of partial
 * matches follows.
 *
 *   node scripts/lib-catalog.js [term ...] [--dir <search dir>] [--all]
 *   node scripts/lib-catalog.js --routes [term ...]
 *   node scripts/lib-catalog.js --nav [term ...]
 *   node scripts/lib-catalog.js --sockets [term ...]
 *   node scripts/lib-catalog.js --scripts [term ...]
 *   node scripts/lib-catalog.js --area <id|file|nav path|nav label>
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, posix, resolve } from 'node:path';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { findFeatureFiles, singular, words } from './lib/featureFiles.js';
import { staticImportSpecifiersFromSource } from '../server/lib/staticImportGraph.js';
import { CATALOG_ROOTS, COMPONENT_CATALOG_DIRS, OPT_IN_SEARCH_ROOTS, SCRIPT_CATALOG_DIRS, SERVICE_SUMMARY_DIRS, SERVICE_SUMMARY_EXCLUDED_DIRS, SERVICE_SUMMARY_FILE_GUARDS, exportedNames, isCatalogModuleFile, isCatalogScriptFile, leadingCommentLines, moduleSummary, scriptHeaderLines, scriptSummary, displaySummary } from './lib/moduleCatalog.js';

export { exportedNames, leadingCommentLines, moduleSummary, SUMMARY_MAX } from './lib/moduleCatalog.js';

const ROOT = resolve(import.meta.dirname, '..');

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

// An optional `Map` shared between calls in one process (the test suite); the command line passes none.
const remember = (cache, key, build) => {
  if (!cache) return build();
  if (!cache.has(key)) cache.set(key, build());
  return cache.get(key);
};

/** Search directories covered by the shared-module summary guards. */
export const discoverSearchDirs = (root = ROOT) => CATALOG_ROOTS.flatMap((base) => COMPONENT_CATALOG_DIRS.includes(base)
  ? (existsSync(join(root, base)) ? [base] : [])
  : walkDirs(base, root));

const defaultSearchDirs = (root = ROOT) => [...discoverSearchDirs(root), ...walkDirs('server/services', root)];

/** Directories only a `--dir` search reaches: feature trees and their subfolders. */
const optInSearchDirs = (root = ROOT) => OPT_IN_SEARCH_ROOTS.flatMap((base) => walkDirs(base, root));

/** Module filenames directly inside `dir` (repo-relative), without loading their source. */
export function catalogModuleNames(dir, root = ROOT) {
  return readdirSync(join(root, dir), { withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && isCatalogModuleFile(entry.name))
    .map((entry) => entry.name);
}

/** One entry per module directly inside `dir` (repo-relative). */
export function catalogDir(dir, root = ROOT, cache) {
  return remember(cache, `dir:${join(root, dir)}`, () => catalogModuleNames(dir, root)
    .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
    .map((name) => {
      const source = readFileSync(join(root, dir, name), 'utf8');
      return {
        path: `${dir}/${name}`,
        summary: moduleSummary(source),
        exports: exportedNames(source),
        header: (leadingCommentLines(source) ?? []).join(' '),
      };
    }));
}

const missingSummaries = (entries) => entries
  .filter(({ summary }) => !summary)
  .map(({ path }) => `${path}: missing header — open the file with a one-sentence summary comment`);

/** Modules in `dir` with no summary. */
export const summaryProblems = (dir, root = ROOT) => missingSummaries(catalogDir(dir, root));

/** Summary problems in the guarded service areas (`SERVICE_SUMMARY_DIRS` trees and `SERVICE_SUMMARY_FILE_GUARDS` files). */
export function serviceSummaryProblems(root = ROOT) {
  const trees = SERVICE_SUMMARY_DIRS.flatMap((base) => walkDirs(base, root))
    .filter((dir) => !SERVICE_SUMMARY_EXCLUDED_DIRS.some((skip) => dir === skip || dir.startsWith(`${skip}/`)))
    .flatMap((dir) => summaryProblems(dir, root));
  const files = SERVICE_SUMMARY_FILE_GUARDS.flatMap(({ dir, prefix }) => existsSync(join(root, dir))
    ? summaryProblems(dir, root).filter((line) => line.startsWith(`${dir}/${prefix}`))
    : []);
  return [...trees, ...files];
}

// Words that say nothing about which helper is wanted.
const FILLER_WORDS = new Set(['a', 'an', 'and', 'for', 'from', 'in', 'of', 'on', 'the', 'to', 'with']);

// Ordinary words and the names the helpers actually use. Each alternative is matched as one string.
const SYNONYM_GROUPS = [
  // `kebab` is already a helper's own word, so it does not widen to `slugify` helpers.
  { triggers: ['slugify', 'slug'], alternatives: ['slugify', 'slug', 'kebabcase', 'kebab'] },
  { triggers: ['relative time', 'time ago'], alternatives: ['timeago'] },
  { triggers: ['timeout', 'deadline'], alternatives: ['timeout', 'deadline'] },
  { triggers: ['retry', 'backoff'], alternatives: ['retry', 'backoff'] },
];

// A synonym that names an export exactly is the canonical helper (`kebabCase` for "slugify"), just below a typed
// exact export. Any weaker synonym hit counts for a tenth, so it never buries a hit on the typed word.
const synonymScore = (score) => (score === 100 ? 90 : score / 10);

const FEW_MATCHES = 5;
const PARTIAL_LIMIT = 10;
const FEATURE_LIMIT = 8;
const SHARED_LIMIT_WITH_FEATURES = 5;
// `bin` is inside "combine" and `bar` inside "barrel": a word this short must be a whole word.
const SHORT_WORD_LENGTH = 3;

/** Query units: each has the typed words plus any synonym spellings that also satisfy it. */
function queryUnits(terms) {
  const typed = terms.flatMap((term) => term.toLowerCase().split(/\s+/)).filter(Boolean);
  const meaningful = typed.filter((word) => !FILLER_WORDS.has(word));
  const needles = meaningful.length ? meaningful : typed;
  const units = [];
  for (let i = 0; i < needles.length; i++) {
    const pair = `${needles[i]} ${needles[i + 1]}`;
    const phrase = SYNONYM_GROUPS.find(({ triggers }) => triggers.includes(pair));
    const group = phrase ?? SYNONYM_GROUPS.find(({ triggers }) => triggers.includes(needles[i]));
    const own = phrase ? pair.split(' ') : [needles[i]];
    units.push([own, ...(group?.alternatives ?? []).filter((word) => word !== needles[i]).map((word) => [word])]);
    if (phrase) i++;
  }
  return { typed, needles, units };
}

// Tokenized once per parsed entry, so a cached catalog is not split again on each search.
const entryTokens = new WeakMap();

function tokensOf(entry) {
  if (!entryTokens.has(entry)) {
    const exportWords = entry.exports.map(words);
    entryTokens.set(entry, {
      haystack: `${entry.path} ${entry.exports.join(' ')} ${entry.header}`.toLowerCase(),
      fileWords: words(basename(entry.path, extname(entry.path))),
      exportWords,
      exportTokens: new Set(exportWords.flat()),
      summaryTokens: new Set(words(entry.summary)),
      headerTokens: new Set(words(entry.header)),
    });
  }
  return entryTokens.get(entry);
}

// Split on first use: only short query words need it.
function hasWholeWord(entry, word) {
  const tokens = tokensOf(entry);
  tokens.all ??= new Set(words(`${entry.path} ${entry.exports.join(' ')} ${entry.header}`).map(singular));
  return tokens.all.has(singular(word));
}

function rankEntry(entry, { needles, units }, exactQuery) {
  const service = Number(entry.path.startsWith('server/services/'));
  if (!units.length) return { entry, matched: 0, score: 0, exactFile: 0, summaryMatches: 0, service };
  const { haystack, fileWords, exportWords, exportTokens, summaryTokens, headerTokens } = tokensOf(entry);
  const wordScore = (word) => {
    if (entry.exports.some((name) => name.toLowerCase() === word)) return 100;
    if (fileWords.includes(word)) return 80;
    if (exportTokens.has(word)) return 50;
    if (summaryTokens.has(word)) return 30;
    if (headerTokens.has(word)) return 10;
    const found = word.length > SHORT_WORD_LENGTH ? haystack.includes(word) : hasWholeWord(entry, word);
    return found ? 1 : 0;
  };
  // The first option of a unit is what was typed; the rest are its synonyms.
  const scores = units.map((options) => Math.max(...options.map((option, index) => {
    const each = option.map(wordScore);
    if (each.includes(0)) return 0;
    const score = each.reduce((sum, value) => sum + value, 0) / each.length;
    return index ? synonymScore(score) : score;
  })));
  const matched = scores.filter(Boolean).length;
  if (!matched) return null;

  // Treat both `formatBytes` and `format bytes` as exact export searches.
  const exactExport = exportWords.some((tokens) => tokens.join(' ') === exactQuery)
    || entry.exports.some((name) => name.toLowerCase() === exactQuery);
  return {
    entry,
    matched,
    // One above the best possible word-by-word total, so the exact name always leads.
    score: exactExport ? 100 * units.length + 1 : scores.reduce((sum, score) => sum + score, 0),
    exactFile: Number(fileWords.join(' ') === exactQuery),
    summaryMatches: needles.filter((needle) => summaryTokens.has(needle)).length,
    service,
  };
}

const byRank = (a, b) => a.service - b.service || b.score - a.score || b.exactFile - a.exactFile
  || b.summaryMatches - a.summaryMatches;

/** Every ranked entry that matches at least one query unit, and the unit count a full match needs. */
function rankEntries(entries, terms) {
  const query = queryUnits(terms);
  // Filler stays here: helper names such as `repoForModel` contain it.
  const exactQuery = query.typed.join(' ');
  return {
    wanted: query.units.length,
    ranked: entries.map((entry) => rankEntry(entry, query, exactQuery)).filter(Boolean),
  };
}

function componentImporterCounts(entries, root, cache) {
  const counts = new Map(entries.map(({ path }) => [path, 0]));
  if (!counts.size) return counts;
  const componentNames = entries.map(({ path }) => basename(path, extname(path)));
  const files = remember(cache, `client:${root}`, () => walkDirs('client/src', root)
    .flatMap((dir) => readdirSync(join(root, dir), { withFileTypes: true })
      .filter((file) => file.isFile() && /\.[jt]sx?$/.test(file.name))
      .map((file) => ({ dir, source: readFileSync(join(root, dir, file.name), 'utf8') }))));

  for (const file of files) {
    if (componentNames.length < 10 && !componentNames.some((name) => file.source.includes(name))) continue;
    const imports = new Set();
    file.specifiers ??= staticImportSpecifiersFromSource(file.source);
    for (const specifier of file.specifiers) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      const target = posix.join(file.dir, specifier);
      const path = [target, `${target}.js`, `${target}.jsx`].find((candidate) => counts.has(candidate));
      if (path) imports.add(path);
    }
    for (const path of imports) counts.set(path, counts.get(path) + 1);
  }
  return counts;
}

/**
 * Modules matching every query word, best first. `includePartial` appends entries flagged `partial`
 * (most words matched first) when fewer than `FEW_MATCHES` match them all.
 */
export function searchCatalog(terms, { root = ROOT, dirs = defaultSearchDirs(root), includePartial = false, cache } = {}) {
  const { ranked, wanted } = rankEntries(dirs.flatMap((dir) => catalogDir(dir, root, cache)), terms);
  const full = ranked.filter(({ matched }) => matched === wanted);
  const partial = includePartial && full.length < FEW_MATCHES ? ranked.filter(({ matched }) => matched < wanted) : [];
  const components = [...full, ...partial].map(({ entry }) => entry)
    .filter(({ path }) => COMPONENT_CATALOG_DIRS.includes(posix.dirname(path)));
  const counts = componentImporterCounts(components, root, cache);
  const byImporters = (a, b) => (counts.get(b.entry.path) ?? 0) - (counts.get(a.entry.path) ?? 0);
  const withCount = ({ entry }) => (counts.has(entry.path) ? { ...entry, importers: counts.get(entry.path) } : entry);

  return [
    ...full.sort((a, b) => byRank(a, b) || byImporters(a, b)).map(withCount),
    ...partial.sort((a, b) => b.matched - a.matched || byRank(a, b) || byImporters(a, b))
      .map((ranking) => ({ ...withCount(ranking), partial: true })),
  ];
}

/** Files of the `--dir`-only trees that the screen part named by `terms` lives in, best first. */
function searchFeatureFiles(terms, searched, root = ROOT) {
  const paths = optInSearchDirs(root).filter((dir) => !searched.includes(dir))
    .flatMap((dir) => catalogModuleNames(dir, root).map((name) => `${dir}/${name}`));
  return findFeatureFiles(paths, queryUnits(terms).units, (path) => readFileSync(join(root, path), 'utf8'));
}

// The folder holding most of the files that did not fit.
function busiestFolder(paths) {
  const counts = new Map();
  for (const path of paths) counts.set(posix.dirname(path), (counts.get(posix.dirname(path)) ?? 0) + 1);
  return [...counts].sort(([, a], [, b]) => b - a)[0][0];
}

const DEFAULT_OTHER_EXPORTS = 8;
const TARGET_LINE_LENGTH = 230;
const MAX_LINE_LENGTH = 400;

export function formatEntry(
  { path, summary, exports, importers },
  { terms = [], allExports = false, maxLineLength = MAX_LINE_LENGTH } = {},
) {
  const prefix = `${path} — ${displaySummary(summary) || '(no summary)'} — `;
  const suffix = importers === undefined ? '' : ` — ${importers} importers`;
  let exportsText = '(no exports)';
  if (exports.length) {
    if (allExports) {
      exportsText = exports.join(', ');
    } else {
      const needles = queryUnits(terms).units.flat(2);
      const matching = needles.length
        ? exports.filter((name) => needles.some((needle) => name.toLowerCase().includes(needle)))
        : [];
      const matchedSet = new Set(matching);
      const others = exports.filter((name) => !matchedSet.has(name)).slice(0, DEFAULT_OTHER_EXPORTS);
      const candidates = [...matching, ...others];
      const shown = [];
      for (const name of candidates) {
        const next = shown.length ? `${shown.join(', ')}, ${name}` : name;
        const remaining = exports.length - (shown.length + 1);
        const tail = remaining > 0 ? ` (+${remaining} more, --exports for all)` : '';
        if (shown.length > 0 && prefix.length + next.length + tail.length + suffix.length > TARGET_LINE_LENGTH) break;
        shown.push(name);
      }
      const omitted = exports.length - shown.length;
      exportsText = omitted > 0
        ? `${shown.join(', ')} (+${omitted} more, --exports for all)`
        : shown.join(', ');
    }
  }
  const line = `${prefix}${exportsText}${suffix}`;
  if (!allExports && maxLineLength && line.length > maxLineLength) {
    return `${line.slice(0, maxLineLength - 1)}…`;
  }
  return line;
}

const matchesArea = ({ id, label, codeGlobs }, query) => `${id} ${label} ${codeGlobs.join(' ')}`.toLowerCase().includes(query.toLowerCase());

// Areas a title names exactly, spaces or hyphens alike. A nav label alone may be only one area's sub-page, so
// areas with a page of that name, or the whole word in their id or label, are candidates too. A code glob alone
// does not dispute a single page: a word in a file name says nothing about the page.
async function areasForLabel(label) {
  const [{ FEATURE_AREAS, areaForNavPath }, { NAV_COMMANDS_WITH_SEARCH }] = await Promise.all([
    import('../server/lib/featureAreas.js'),
    import('../server/lib/navSearchMetadata.js'),
  ]);
  const slug = (text) => text.toLowerCase().replaceAll(' ', '-');
  const wanted = slug(label);
  const own = FEATURE_AREAS.filter((area) => slug(area.label) === wanted);
  const found = new Set(own);
  for (const command of NAV_COMMANDS_WITH_SEARCH) {
    const names = [command.label, command.tabLabel ?? '', ...(command.aliases ?? [])];
    const area = names.map(slug).includes(wanted) && areaForNavPath(command.path);
    if (area) found.add(area);
  }
  if (found.size > 1) {
    // Already a list, so offer everything that mentions the word.
    for (const area of FEATURE_AREAS) if (matchesArea(area, label)) found.add(area);
  } else if (found.size && !own.length) {
    const phrase = ` ${words(wanted).join(' ')} `;
    const has = (text) => ` ${words(text).join(' ')} `.includes(phrase);
    for (const command of NAV_COMMANDS_WITH_SEARCH) {
      const area = command.path.split('/').pop() === wanted && areaForNavPath(command.path);
      if (area) found.add(area);
    }
    for (const area of FEATURE_AREAS) if (has(area.id) || has(area.label)) found.add(area);
  }
  return [...found];
}

async function runAreaDiscovery(query, { log = console.log, error = console.error } = {}) {
  const { FEATURE_AREAS, getFeatureArea, areasForFile, areaForNavPath } = await import('../server/lib/featureAreas.js');
  const listCandidates = async (candidates) => {
    for (const { id, label } of candidates) log(`${id} — ${label}`);
    // No area carries the label, but a page may hold its words.
    if (!candidates.length && words(query).length) {
      for (const row of filterRows(await discoveryRows('--nav'), words(query))) log(row);
    }
    log('Run --area alone to list all feature areas.');
    return 1;
  };
  if (!query) {
    for (const { id, label } of [...FEATURE_AREAS].sort((a, b) => a.id.localeCompare(b.id))) log(`${id} — ${label}`);
    return 0;
  }
  let area = getFeatureArea(query.toLowerCase()) ?? (query.startsWith('/') ? areaForNavPath(query) : null);
  const file = query.replaceAll('\\', '/').replace(/^\.\//, '');
  const { trackedFiles } = await import('./lib/trackedFiles.js');
  const relativeFile = !isAbsolute(file) && !file.startsWith('../') && posix.normalize(file) === file;
  const isDirectory = !area && lstatSync(join(ROOT, file), { throwIfNoEntry: false })?.isDirectory();
  const tracked = relativeFile && isDirectory ? trackedFiles(ROOT, [`:(top,glob)${file}/**`]) : [];
  // A tracked directory outranks a page of the same name (`autofixer`).
  if (!area && !tracked.length && !query.startsWith('/')) {
    const named = await areasForLabel(query);
    if (named.length > 1) return listCandidates(named);
    area = named[0] ?? null;
  }
  let areas = area ? [area] : areasForFile(file);
  let isFile = false;
  if (!area) {
    if (relativeFile && isDirectory) {
      if (!tracked.length) {
        error(`Not a tracked file: ${JSON.stringify(query)}`);
        return 1;
      }
      const counts = new Map(FEATURE_AREAS.map(({ id }) => [id, 0]));
      let shared = 0;
      for (const path of tracked) {
        const owners = areasForFile(path);
        if (!owners.length) shared++;
        for (const owner of owners) counts.set(owner.id, counts.get(owner.id) + 1);
      }
      for (const { id, label } of [...FEATURE_AREAS].sort((a, b) => a.id.localeCompare(b.id))) {
        if (counts.get(id)) log(`${id} — ${label}: ${counts.get(id)} files`);
      }
      log(`shared code: ${shared} files`);
      return 0;
    }
    isFile = relativeFile && isDirectory === false && trackedFiles(ROOT, [`:(top,literal)${file}`]).includes(file);
    if (!isFile) {
      if (query.includes('/') || query.includes('\\')) {
        error(`Not a tracked file: ${JSON.stringify(query)}`);
        return 1;
      }
      const matches = FEATURE_AREAS.filter((entry) => matchesArea(entry, query));
      if (matches.length !== 1) return listCandidates(matches);
      areas = matches;
    }
  }
  if (!areas.length) log('shared code: no feature area (server/lib/featureAreas.js)');
  const [{ NAV_COMMANDS_WITH_SEARCH }, { getApiRouteCatalog }] = await Promise.all([
    import('../server/lib/navSearchMetadata.js'),
    import('../server/lib/apiRouteGraph.js'),
  ]);
  const routes = getApiRouteCatalog().routes;
  const { areaUses, areaDocs, fileTests } = await import('./lib/areaUses.js');
  const allFiles = areas.length || isFile ? trackedFiles(ROOT) : [];
  const readText = (path) => readFileSync(join(ROOT, path), 'utf8');
  const modules = allFiles.filter((path) => /^(?:client\/src|server|scripts|lib)\//.test(path)
    && !path.startsWith('client/src/test/') && isCatalogModuleFile(basename(path)));
  const section = (title, lines) => [title, ...(lines.length ? lines.map((line) => `  ${line}`) : ['  (none)'])];
  for (const { id, label, codeGlobs } of areas) {
    const areaFiles = modules.filter((path) => areasForFile(path).some((owner) => owner.id === id));
    const uses = areaUses({ areaFiles, trackedFiles: allFiles, readText })
      .map(({ folder, modules: count, importers }) => `${folder} — ${count} modules, ${importers} importers`);
    const nav = NAV_COMMANDS_WITH_SEARCH.filter(({ path }) => areaForNavPath(path)?.id === id).map(({ path, label: navLabel }) => `  ${path} — ${navLabel}`);
    const mounts = new Map();
    for (const { mountPath, sources } of routes) {
      for (const source of sources) {
        if (!areasForFile(source).some((owner) => owner.id === id)) continue;
        mounts.set(mountPath, new Set([...(mounts.get(mountPath) ?? []), source]));
      }
    }
    const mountLines = [...mounts].sort(([a], [b]) => a.localeCompare(b)).map(([mount, sources]) => `  ${mount} — ${[...sources].join(', ')}`);
    log([
      `${id} — ${label}`,
      'Nav:', ...(nav.length ? nav : ['  (none)']),
      'Routes:', ...(mountLines.length ? mountLines : ['  (none)']),
      'Code globs:', ...codeGlobs.map((glob) => `  ${glob}`),
      ...section('Also uses:', uses),
      ...section('Docs:', areaDocs({ areaFiles, trackedFiles: allFiles, readText })),
    ].join('\n'));
  }
  if (isFile) {
    const { worktreeStatus } = await import('./lib/pregateGitState.js');
    const { tests, commands } = await fileTests({
      file, trackedFiles: allFiles, options: { workingTreeFiles: worktreeStatus(ROOT).files, cwd: ROOT },
    });
    log([...section('Tests:', tests), ...commands].join('\n'));
  }
  return 0;
}

const filterRows = (rows, terms) => {
  const needles = terms.map((term) => term.toLowerCase());
  return rows.filter((entry) => {
    const haystack = (typeof entry === 'string' ? entry : `${entry.row} ${entry.search}`).toLowerCase();
    return needles.every((needle) => haystack.includes(needle));
  }).map((entry) => (typeof entry === 'string' ? entry : entry.row));
};

async function discoveryRows(mode) {
  if (mode === '--routes') {
    const { getApiRouteCatalog } = await import('../server/lib/apiRouteGraph.js');
    return getApiRouteCatalog().routes.map(({ method, path, sources }) => `${method} ${path} — ${sources.join(', ')}`);
  }

  if (mode === '--sockets') {
    const { getSocketEventInventory } = await import('../server/lib/socketEventInventory.js');
    return (await getSocketEventInventory()).events.map(({ event, directions }) => `${event} — ${directions.join(', ')}`);
  }

  const [{ NAV_COMMANDS_WITH_SEARCH }, { areaForNavPath }] = await Promise.all([
    import('../server/lib/navSearchMetadata.js'),
    import('../server/lib/featureAreas.js'),
  ]);
  return NAV_COMMANDS_WITH_SEARCH.map(({ id, path, section, label, aliases = [], keywords = [] }) => ({
    row: `${id} — ${path} — ${section} — ${label} — area: ${areaForNavPath(path)?.id ?? 'none'}`,
    search: `${id} ${path} ${section} ${label} ${aliases.join(' ')} ${keywords.join(' ')}`,
  }));
}

/** Operator scripts directly inside `SCRIPT_CATALOG_DIRS`, with the `npm run` names that invoke each. */
function catalogScripts(root = ROOT, cache) {
  return remember(cache, `scripts:${root}`, () => {
    const manifest = join(root, 'package.json');
    const commands = Object.entries(existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).scripts ?? {} : {});
    return SCRIPT_CATALOG_DIRS.filter((dir) => existsSync(join(root, dir))).flatMap((dir) => readdirSync(join(root, dir), { withFileTypes: true })
      .filter((entry) => entry.isFile() && isCatalogScriptFile(entry.name))
      .map((entry) => entry.name)
      .sort()
      .map((name) => {
        const path = `${dir}/${name}`;
        const source = readFileSync(join(root, path), 'utf8');
        return {
          path,
          summary: scriptSummary(name, source),
          header: scriptHeaderLines(name, source).join(' '),
          exports: commands.filter(([, command]) => command.split(/\s+/).includes(path)).map(([script]) => `npm run ${script}`),
        };
      }));
  });
}

/** Scripts with no header summary. */
export const scriptSummaryProblems = (root = ROOT) => missingSummaries(catalogScripts(root));

function runScriptDiscovery(terms, { log = console.log, cache } = {}) {
  const { ranked, wanted } = rankEntries(catalogScripts(ROOT, cache), terms);
  const matches = ranked.filter(({ matched }) => matched === wanted).sort(byRank);
  for (const { entry: { path, summary, exports } } of matches) {
    log([path, displaySummary(summary) || '(no summary)', ...(exports.length ? [exports.join(', ')] : [])].join(' — '));
  }
  return matches.length ? 0 : 1;
}

const DISCOVERY_MODES = new Set(['--routes', '--nav', '--sockets', '--scripts', '--area']);

async function runDiscovery([mode, ...terms], io = {}) {
  const { log = console.log, error = console.error } = io;
  if (!DISCOVERY_MODES.has(mode) || terms.some((term) => term.startsWith('--'))
    || (mode === '--area' && terms.length > 1)) {
    error('Usage: lib-catalog.js --routes [term ...] | --nav [term ...] | --sockets [term ...] | --scripts [term ...] | --area <id|file|nav path|nav label>');
    return 2;
  }

  if (mode === '--area') return runAreaDiscovery(terms[0] ?? '', io);
  if (mode === '--scripts') return runScriptDiscovery(terms, io);
  const matches = filterRows(await discoveryRows(mode), terms);
  for (const row of matches) log(row);
  return matches.length ? 0 : 1;
}

function runModuleSearch(args, { log = console.log, error = console.error, cache, root = ROOT } = {}) {
  const dirs = [];
  const terms = [];
  let all = false;
  let allExports = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dir') dirs.push(args[++i]?.replace(/\/+$/, ''));
    else if (args[i] === '--all') all = true;
    else if (args[i] === '--exports') allExports = true;
    else if (args[i] === '--json') json = true;
    else if (args[i] !== '--services') terms.push(args[i]);
  }
  const known = defaultSearchDirs(root);
  const selectable = [...known, ...optInSearchDirs(root)];
  const unknown = dirs.filter((dir) => !selectable.includes(dir));
  if (unknown.length) {
    error(`❌ Not a search directory: ${unknown.join(', ')} (one of ${selectable.join(', ')})`);
    return 2;
  }
  const searched = dirs.length ? dirs : known;
  const matches = searchCatalog(terms, { root, dirs: searched, includePartial: true, cache });
  const full = matches.filter((entry) => !entry.partial);
  const partial = matches.slice(full.length);
  const features = dirs.length ? [] : searchFeatureFiles(terms, searched, root);
  // A phrase that names a screen file: keep the shared list short enough that the file is not lost below it.
  const fullLimit = features.length && queryUnits(terms).units.length > 1 ? SHARED_LIMIT_WITH_FEATURES : 25;
  const shownFull = all ? full : full.slice(0, fullLimit);
  // Partial matches are a hint, so they stay capped under `--all` and out of the "more" count.
  const shownPartial = partial.slice(0, PARTIAL_LIMIT);
  const shown = [...shownFull, ...shownPartial];
  const shownFeatures = features.slice(0, FEATURE_LIMIT);
  const status = matches.length || features.length ? 0 : 1;
  if (json) {
    // `total` is what `--all` can print; `partialTotal` also counts the partial matches past the cap.
    log(JSON.stringify({ total: full.length + shownPartial.length, partialTotal: partial.length, entries: shown.map((entry) => ({ ...entry, summary: displaySummary(entry.summary) })), featureFiles: shownFeatures }, null, 2));
    return status;
  }
  for (const entry of shownFull) log(formatEntry(entry, { terms, allExports }));
  if (shownFull.length < full.length) log(`${full.length - shownFull.length} more: narrow the query or pass --all`);
  if (shownFeatures.length) log('feature files (by name):');
  for (const path of shownFeatures) log(path);
  if (features.length > shownFeatures.length) {
    const rest = features.slice(shownFeatures.length);
    log(`${rest.length} more: --dir ${busiestFolder(rest)}`);
  }
  if (shownPartial.length) log('partial matches (not every word):');
  for (const entry of shownPartial) log(formatEntry(entry, { terms, allExports }));
  return status;
}

const USAGE = `Usage:
  lib-catalog.js [term ...] [--dir <search dir>] [--all] [--exports] [--json]   search shared modules
  lib-catalog.js --routes [term ...]                       list HTTP mounts
  lib-catalog.js --nav [term ...]                          list UI destinations
  lib-catalog.js --sockets [term ...]                      list Socket.IO events and directions
  lib-catalog.js --scripts [term ...]                      list scripts/ and scripts/ops/ with their npm names
  lib-catalog.js --area <id|file|nav path|nav label>       show feature nav, routes, code, imports, docs (a file: tests)
  lib-catalog.js --help | -h                               print this usage`;

/** Run the CLI argument dispatcher in-process, returning the process exit code. `io.cache` is an optional shared `Map`; `io.root` is the tree a module search reads. */
export async function runCli(args, io = {}) {
  const { log = console.log } = io;
  if (args.includes('--help') || args.includes('-h')) {
    log(USAGE);
    return 0;
  }
  return args.some((arg) => DISCOVERY_MODES.has(arg))
    ? runDiscovery(args, io)
    : runModuleSearch(args, io);
}

if (isDirectlyInvoked(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2));
}
