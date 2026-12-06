/** Reports repository health signals from local source, documentation and build output. */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { availableParallelism } from 'node:os';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { BOUNDED_DYNAMIC_IMPORTS, createModuleGraph, MODULE_SOURCE_RE, moduleSpecifiers, resolveModuleCandidates } from './lib/moduleGraph.js';
import { CATALOG_DIRS, moduleSummaryTestPath } from './lib/moduleCatalog.js';
import { TEST_MEMO_NEVER } from './lib/testMemo/constants.js';

const WORKSPACES = ['server', 'client', 'scripts', 'autofixer', 'browser'];
const SPRAWL_ROOTS = ['server/lib', 'server/services', 'server/routes', 'client/src/lib',
  'client/src/hooks', 'client/src/pages', 'client/src/services'];
const COMPONENTS = 'client/src/components';
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage']);
const TEST_PATH = /(?:^|\/)(?:__tests__|__mocks__|test|tests|fixtures)(?:\/|$)|\.(?:test|spec)\.[^.]+$/;
const LIMIT = 10;

function directory(path) {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function inventory(root) {
  const sources = [];
  const flat = new Map();
  function visit(dir) {
    const files = [];
    flat.set(dir, files);
    for (const entry of directory(resolve(root, dir))) {
      if (entry.name.startsWith('.')) continue;
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) visit(path);
      if (entry.isFile()) {
        files.push(entry.name);
        if (MODULE_SOURCE_RE.test(path) || path.endsWith('.json')) sources.push(path);
      }
    }
  }
  for (const workspace of [...WORKSPACES, 'lib']) visit(workspace);
  return { sources: sources.sort(), flat };
}

function ranked(rows, field) {
  return rows.sort((a, b) => b[field] - a[field] || a.path.localeCompare(b.path));
}

function oversized(rows) {
  return Object.fromEntries(WORKSPACES.map((workspace) => {
    const group = rows.filter(({ path }) => path.startsWith(`${workspace}/`));
    return [workspace, { count: group.length, largest: ranked(group, 'lines').slice(0, LIMIT) }];
  }));
}

function sprawl(flat) {
  const paths = [...SPRAWL_ROOTS, ...[...flat.keys()].filter((path) => posix.dirname(path) === COMPONENTS)].sort();
  return ranked(paths.map((path) => {
    const files = flat.get(path) ?? [];
    const counts = new Map();
    for (const file of files) {
      if (!MODULE_SOURCE_RE.test(file) || TEST_PATH.test(file)) continue;
      const stem = posix.parse(file).name;
      const prefix = /^(?:use[A-Z][a-z\d]*|[a-z\d]+|[A-Z][a-z\d]+|[A-Z]+(?=[A-Z][a-z]|$))/.exec(stem)?.[0];
      if (prefix) counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    }
    const clusters = ranked([...counts].filter(([, count]) => count >= 5)
      .map(([path, count]) => ({ path, count })), 'count').map(({ path: prefix, count }) => ({ prefix, count }));
    return { path, files: files.length, clusters };
  }), 'files');
}

function boot(graph) {
  const entry = 'server/index.js';
  if (!graph.known.has(entry)) return { status: 'missing' };
  const unresolvedFrom = new Set();
  const dependencies = (path) => {
    try {
      const edges = graph.staticDependencies(path);
      if (edges.inconclusive) unresolvedFrom.add(path);
      return { dependencies: edges.dependencies, inconclusive: false };
    } catch {
      unresolvedFrom.add(path);
      return { dependencies: [], inconclusive: false };
    }
  };
  const files = graph.closure([entry], dependencies);
  const drags = dependencies(entry).dependencies.map((path) => ({
    path, files: graph.closure([path], dependencies).length,
  }));
  return { status: unresolvedFrom.size ? 'partial' : 'complete', files: files.length,
    unresolvedFrom: [...unresolvedFrom].sort(), largest: ranked(drags, 'files').slice(0, LIMIT) };
}

function scanSources({ root, sources, paths, countLines, findImports }) {
  const production = new Set();
  const tests = new Set();
  const unreadable = [];
  const longFiles = [];
  const known = new Set(sources);
  for (const path of paths) {
    try {
      const source = readFileSync(resolve(root, path), 'utf8');
      if (countLines && !path.startsWith('lib/') && source) {
        const lines = source.split('\n').length - Number(source.endsWith('\n'));
        if (lines > 800) longFiles.push({ path, lines });
      }
      if (findImports) {
        const isTest = TEST_PATH.test(path);
        const targets = isTest ? tests : production;
        const { statics, deferred, mocked, computed } = moduleSpecifiers(source, path);
        const specifiers = isTest ? [...statics, ...deferred, ...mocked] : [...statics, ...deferred];
        for (const spec of specifiers) {
          for (const dep of resolveModuleCandidates(path, spec, known)) if (dep !== path) targets.add(dep);
        }
        const bounded = computed && BOUNDED_DYNAMIC_IMPORTS[path];
        if (bounded?.directory) {
          for (const dep of sources) {
            if (dep !== path && dep.startsWith(bounded.directory) && bounded.pattern.test(dep)) targets.add(dep);
          }
        }
      }
    } catch (error) {
      if (!findImports) throw error;
      unreadable.push(path);
    }
  }
  return { production, tests, unreadable, longFiles };
}

async function scanInParallel(root, sources, countLines, findImports) {
  const paths = sources.filter((path) => MODULE_SOURCE_RE.test(path));
  const workers = Math.min(6, availableParallelism(), Math.ceil(paths.length / 350));
  if (workers < 2) return [scanSources({ root, sources, paths, countLines, findImports })];
  return Promise.all(Array.from({ length: workers }, (_, index) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { root, sources, countLines, findImports, paths: paths.filter((_, i) => i % workers === index) },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`Source audit worker exited with code ${code}`));
    });
  })));
}

function hygiene(sources, scans) {
  const production = new Set(scans.flatMap((scan) => [...scan.production]));
  const tests = new Set(scans.flatMap((scan) => [...scan.tests]));
  const unreadable = new Set(scans.flatMap((scan) => scan.unreadable));
  const roots = [...SPRAWL_ROOTS, COMPONENTS];
  const testOnly = [];
  const unreferenced = [];
  for (const path of sources) {
    if (!MODULE_SOURCE_RE.test(path) || TEST_PATH.test(path) || production.has(path) || unreadable.has(path)) continue;
    if (roots.some((dir) => path.startsWith(`${dir}/`))) {
      (tests.has(path) ? testOnly : unreferenced).push(path);
    }
  }
  return { status: unreadable.size ? 'partial' : 'complete', testOnly, unreferenced, unreadable: [...unreadable].sort() };
}

function bundle(root) {
  const assets = 'client/dist/assets';
  const chunks = directory(resolve(root, assets))
    .filter((entry) => entry.isFile() && /\.(?:js|css)$/.test(entry.name))
    .map(({ name }) => ({ path: `${assets}/${name}`, bytes: statSync(resolve(root, assets, name)).size }));
  if (!chunks.length) return { status: 'missing' };
  const html = readOptional(root, 'client/dist/index.html');
  const initial = new Set();
  for (const [, tag, attrs] of html?.matchAll(/<(script|link)\b([^>]+)>/gi) ?? []) {
    const attributes = new Map([...attrs.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
      .map(([, key, double, single, bare]) => [key.toLowerCase(), double ?? single ?? bare]));
    if (tag.toLowerCase() === 'link' && !/^(?:modulepreload|preload|stylesheet)$/i.test(attributes.get('rel') ?? '')) continue;
    const url = attributes.get(tag.toLowerCase() === 'script' ? 'src' : 'href') ?? '';
    if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(url)) continue;
    const asset = /(?:^|\/)assets\/([^/?#]+)(?:[?#]|$)/.exec(url);
    if (asset) initial.add(`${assets}/${asset[1]}`);
  }
  const known = new Set(chunks.map(({ path }) => path));
  const missingInitialAssets = [...initial].filter((path) => /\.(?:js|css)$/.test(path) && !known.has(path)).sort();
  return { status: html === undefined || missingInitialAssets.length ? 'partial' : 'available',
    initialBytes: html === undefined || missingInitialAssets.length ? null
      : chunks.reduce((total, chunk) => total + (initial.has(chunk.path) ? chunk.bytes : 0), 0),
    missingInitialAssets, largest: ranked(chunks, 'bytes').slice(0, LIMIT) };
}

function readOptional(root, path) {
  try {
    return readFileSync(resolve(root, path), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function docs(root, flat) {
  const missingReadmes = [];
  const read = (path) => {
    const text = readOptional(root, path);
    if (text === undefined) missingReadmes.push(path);
    return text ?? '';
  };
  const indexed = new Set([...read('docs/README.md').matchAll(/\]\((?:\.\/)?features\/([^/#\s)]+\.md)(?:[#)])/g)]
    .map(([, name]) => name));
  const unindexedFeatures = directory(resolve(root, 'docs/features'))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && !indexed.has(entry.name))
    .map(({ name }) => `docs/features/${name}`).sort();
  const undocumented = {};
  for (const parent of ['server/lib', 'server/services']) {
    const readme = read(`${parent}/README.md`);
    undocumented[parent] = [...flat.keys()].filter((path) => posix.dirname(path) === parent
      && !readme.includes(`\`${posix.basename(path)}/\``)
      && !readme.includes(`](${posix.basename(path)}/`)).sort();
  }
  const catalogTests = new Set(CATALOG_DIRS.map(moduleSummaryTestPath));
  const memoExemptionWithoutCatalog = Object.keys(TEST_MEMO_NEVER)
    .filter((path) => /(?:\/|\.)moduleSummaries\.test\.js$/.test(path) && !catalogTests.has(path))
    .map((path) => path === moduleSummaryTestPath('lib') ? 'lib' : posix.dirname(path))
    .sort();
  return { unindexedFeatureCount: unindexedFeatures.length, unindexedFeatures, undocumented, missingReadmes,
    catalogWithoutMemoExemption: CATALOG_DIRS.filter((dir) => !Object.hasOwn(TEST_MEMO_NEVER, moduleSummaryTestPath(dir))).sort(),
    memoExemptionWithoutCatalog };
}

function pathSummary(label, paths) {
  const remaining = paths.length - LIMIT;
  return [`- **${label}**: ${paths.length}`, ...paths.slice(0, LIMIT).map((path) => `  - \`${path}\``),
    ...(remaining > 0 ? [`  - ${remaining} more in the JSON report`] : [])];
}

function markdown(report) {
  const lines = ['# Repository health audit'];
  for (const [section, value] of Object.entries(report)) {
    lines.push('', `## ${section}`, '');
    if (value.status === 'error') {
      lines.push(`- Could not read this section (${value.error}).`);
      continue;
    }
    switch (section) {
      case 'oversized':
        for (const [workspace, { count, largest }] of Object.entries(value)) {
          lines.push(`- **${workspace}**: ${count} files over 800 LOC`, ...largest.map(({ path, lines }) => `  - \`${path}\` (${lines})`));
        }
        break;
      case 'sprawl':
        lines.push(...value.filter(({ files }) => files > 0).slice(0, LIMIT).map(({ path, files, clusters }) =>
          `- \`${path}\`: ${files} files${clusters.length ? ` (${clusters.map(({ prefix, count }) => `${prefix}: ${count}`).join(', ')})` : ''}`));
        break;
      case 'boot':
        lines.push(`- Status: ${value.status}${value.files === undefined ? '' : `, ${value.files} known files`}`,
          ...(value.largest ?? []).map(({ path, files }) => `- \`${path}\`: ${files} reachable files`),
          ...(value.unresolvedFrom?.length ? pathSummary('Sources with unresolved imports', value.unresolvedFrom) : []));
        break;
      case 'hygiene':
        lines.push('Targets: server routes, services and lib, plus client pages, services, hooks, lib and components.', '');
        lines.push(`- Import scan: ${value.status}`);
        for (const label of ['testOnly', 'unreferenced', 'unreadable']) lines.push(...pathSummary(label, value[label]));
        break;
      case 'bundle':
        lines.push(`- Build assets: ${value.status}`, `- Initial/preload JS and CSS: ${value.initialBytes ?? 'unavailable'} bytes`,
          ...(value.largest ?? []).map(({ path, bytes }) => `- \`${path}\`: ${bytes} bytes`),
          ...(value.missingInitialAssets?.length ? pathSummary('Missing initial assets', value.missingInitialAssets) : []));
        break;
      case 'docs':
        lines.push(...pathSummary('Unindexed feature docs', value.unindexedFeatures),
          ...Object.entries(value.undocumented).flatMap(([path, dirs]) => pathSummary(`Undocumented directories in \`${path}\``, dirs)),
          ...(value.missingReadmes.length ? pathSummary('Missing READMEs', value.missingReadmes) : []),
          `- Catalog directories without memo exemption: ${value.catalogWithoutMemoExemption.join(', ') || 'none'}`,
          `- Memo exemptions without catalog directory: ${value.memoExemptionWithoutCatalog.join(', ') || 'none'}`);
        break;
    }
  }
  return lines.join('\n');
}

export async function audit(root, section) {
  const names = ['oversized', 'sprawl', 'boot', 'hygiene', 'bundle', 'docs'];
  if (section !== undefined && !names.includes(section)) {
    throw new Error(`Unknown section "${section}". Choose ${names.join(', ')}.`);
  }
  const include = (name) => section === undefined || section === name;
  const { sources, flat } = section === 'bundle' ? {} : inventory(root);
  const scans = include('oversized') || include('hygiene')
    ? scanInParallel(root, sources, include('oversized'), include('hygiene')) : null;
  const sections = {
    oversized: async () => oversized((await scans).flatMap((scan) => scan.longFiles)),
    sprawl: () => sprawl(flat),
    boot: () => boot(createModuleGraph(sources, (path) => readFileSync(resolve(root, path), 'utf8'))),
    hygiene: async () => hygiene(sources, await scans),
    bundle: () => bundle(root),
    docs: () => docs(root, flat),
  };
  const entries = await Promise.all(names.filter(include).map(async (name) => {
    try {
      return [name, await sections[name]()];
    } catch (error) {
      return [name, { status: 'error', error: error.code ?? error.name }];
    }
  }));
  return Object.fromEntries(entries);
}

if (!isMainThread && parentPort && workerData?.paths) {
  parentPort.postMessage(scanSources(workerData));
} else if (isDirectlyInvoked(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { json: { type: 'boolean' }, section: { type: 'string' } } });
    const report = await audit(fileURLToPath(new URL('..', import.meta.url)), values.section);
    console.log(values.json ? JSON.stringify(report, null, 2) : markdown(report));
    if (Object.values(report).some((section) => section.status === 'error')) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
