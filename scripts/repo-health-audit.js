/** Reports repository health signals from local source, documentation and build output. */

import { readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { availableParallelism } from 'node:os';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { parseArgs } from 'node:util';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { BOUNDED_DYNAMIC_IMPORTS, createModuleGraph, MODULE_SOURCE_RE, moduleSpecifiers, resolveModuleCandidates } from './lib/moduleGraph.js';
import { auditBundle } from './lib/repoHealthBundle.js';

const WORKSPACES = ['server', 'client', 'scripts', 'autofixer', 'browser'];
export const HYGIENE_WORKSPACES = Object.freeze([...WORKSPACES, 'lib']);
const SPRAWL_ROOTS = ['server/lib', 'server/services', 'server/routes', 'client/src/lib',
  'client/src/hooks', 'client/src/pages', 'client/src/services'];
const COMPONENTS = 'client/src/components';
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage']);
const TEST_PATH = /(?:^|\/)(?:__tests__|__mocks__|test|tests|fixtures)(?:\/|$)|\.(?:test|spec)\.[^.]+$/;
const LIMIT = 10;
const TEST_SUPPORT_PATH = /(?:^|\/)(?:__fixtures__|fixtures)\/|\.test\.fixture\.|\.testFixtures\.|\.memory-check\.|__\w+Fixture\.|\w+Fixtures\.js$|_\w+Mocks\.js$|\w+TestUtil\.js$/;
const MODULE_TEST_PATH = /(?:^|\/)(?:__tests__|__mocks__|test|tests)(?:\/|$)|\.(?:test|spec)\.[^.]+$/;
const isTestSource = (path) => TEST_PATH.test(path) || TEST_SUPPORT_PATH.test(path);

// Files consumed by an export, HTML entry, shell wrapper or explicit build input.
const DECLARED_LOADS = [
  ['server/services/fableLoom/static-player/', {
    'contract-example.js': 'server/services/fableLoom/staticPlayerFiles.js:4',
    'player.js': 'server/services/fableLoom/staticPlayerFiles.js:7',
    'runtime.js': 'server/services/fableLoom/staticPlayerFiles.js:8',
  }],
  ['server/services/musicVideo/documentTemplates/', {
    'cel/main.js': 'server/services/musicVideo/documentTemplates/cel/index.html:15',
    'layered/engine.js': 'server/services/musicVideo/documentTemplates/layered/index.html:30',
    'lyricOverlay/engine.js': 'server/services/musicVideo/documentTemplates/lyricOverlay/index.html:18',
    'spatial/engine.js': 'server/services/musicVideo/documentTemplates/spatial/index.html:11',
    'shared/toonWorld.js': 'server/services/musicVideo/composition/compositionDocument.js:148',
  }],
  ['', {
    'server/lib/agentGuard/validatePm2.js': 'server/lib/agentGuard/bin/pm2:15',
    'server/lib/agentPermissionHook/claude/permissionRequest.mjs': 'server/lib/agentPermissionHook/claude/hooks/hooks.json:7',
    'client/src/components/catalog/GreyboxCapture.jsx': 'server/services/greyboxCapturePage.js:25',
  }],
];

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
  for (const workspace of HYGIENE_WORKSPACES) visit(workspace);
  return { sources: sources.sort(), flat };
}

function ranked(rows, field) {
  return rows.sort((a, b) => b[field] - a[field] || a.path.localeCompare(b.path));
}

function oversized(rows) {
  return Object.fromEntries(WORKSPACES.map((workspace) => {
    const group = rows.filter(({ path }) => path.startsWith(`${workspace}/`));
    const summarize = (files) => ({ count: files.length, largest: ranked(files, 'lines').slice(0, LIMIT) });
    return [workspace, { source: summarize(group.filter(({ path }) => !isTestSource(path))),
      tests: summarize(group.filter(({ path }) => isTestSource(path))) }];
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

// Maps each source path and basename to the sources it names, for literal references.
function indexReferenceTargets(sources) {
  const referencedPaths = new Map();
  for (const target of sources) {
    for (const key of new Set([target, posix.basename(target)])) {
      if (!referencedPaths.has(key)) referencedPaths.set(key, []);
      referencedPaths.get(key).push(target);
    }
  }
  return referencedPaths;
}

// Marks sources named by a string or template literal in a non-test source, so
// loaders that spell a path outside an import still count as references.
function addLiteralReferences(source, path, referencedPaths, production) {
  const references = new Set();
  const dir = posix.dirname(path);
  const addReference = (reference) => {
    references.add(reference);
    if (!reference.includes('/')) {
      references.add(posix.basename(reference));
    } else if (reference.startsWith('./') || reference.startsWith('../')) {
      const resolved = posix.join(dir, reference);
      if (resolved !== '..' && !resolved.startsWith('../')) references.add(resolved);
    }
  };
  for (const [, doubleQuoted, singleQuoted] of source.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)) {
    addReference(doubleQuoted ?? singleQuoted);
  }
  for (const [, text] of source.matchAll(/`([^`]+)`/g)) {
    for (const [rawReference] of text.matchAll(/[\w./-]+\.(?:[cm]?js|jsx|tsx?)[,;)]?/g)) {
      addReference(rawReference.replace(/[,;)]$/, ''));
    }
  }
  for (const reference of references) {
    for (const target of referencedPaths.get(reference) ?? []) if (target !== path) production.add(target);
  }
}

function scanSources({ root, sources, paths, countLines, findImports }) {
  const production = new Set();
  const tests = new Set();
  const unreadable = [];
  const longFiles = [];
  const known = new Set(sources);
  const referencedPaths = findImports ? indexReferenceTargets(sources) : null;
  for (const path of paths) {
    try {
      const source = readFileSync(resolve(root, path), 'utf8');
      const isModule = MODULE_SOURCE_RE.test(path);
      if (countLines && isModule && !path.startsWith('lib/') && source) {
        const lines = source.split('\n').length - Number(source.endsWith('\n'));
        if (lines > 800) longFiles.push({ path, lines });
      }
      if (findImports && !MODULE_TEST_PATH.test(path)) addLiteralReferences(source, path, referencedPaths, production);
      if (findImports && isModule) {
        const isTest = isTestSource(path);
        const targets = isTest ? tests : production;
        const { statics, deferred, mocked, computed, assetUrls, requires } = moduleSpecifiers(source, path,
          { includeAssetUrls: true, includeRequires: true });
        const specifiers = [...statics, ...deferred, ...assetUrls, ...requires];
        if (isTest) specifiers.push(...mocked);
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
  // Hygiene also scans JSON sources for literal references, so they are read here too.
  const paths = sources.filter((path) => MODULE_SOURCE_RE.test(path) || (findImports && path.endsWith('.json')));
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

function declaredReferences(root, sources, production, declarations) {
  const known = new Set(sources);
  const staleDeclarations = [];
  for (const [directory, entries] of declarations) {
    for (const [relativePath, reason] of Object.entries(entries)) {
      const path = `${directory}${relativePath}`;
      if (!known.has(path)) continue;
      const loader = reason.split(':')[0];
      const filename = posix.basename(path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const mention = new RegExp(`(?:^|[^\\w.-])${filename}(?![\\w.-])`);
      if (mention.test(readOptional(root, loader) ?? '')) production.add(path);
      else staleDeclarations.push(`${path} (${reason})`);
    }
  }
  return staleDeclarations;
}

function hygiene(root, sources, scans, declarations) {
  const production = new Set(scans.flatMap((scan) => [...scan.production]));
  const staleDeclarations = declaredReferences(root, sources, production, declarations);
  const tests = new Set(scans.flatMap((scan) => [...scan.tests]));
  const unreadable = new Set(scans.flatMap((scan) => scan.unreadable));
  const roots = [...SPRAWL_ROOTS, COMPONENTS];
  const testOnly = [];
  const testSupport = [];
  const unreferenced = [];
  for (const path of sources) {
    if (!MODULE_SOURCE_RE.test(path) || (MODULE_TEST_PATH.test(path) && !TEST_SUPPORT_PATH.test(path)) || production.has(path) || unreadable.has(path)) continue;
    if (roots.some((dir) => path.startsWith(`${dir}/`))) {
      (TEST_SUPPORT_PATH.test(path) ? testSupport : tests.has(path) ? testOnly : unreferenced).push(path);
    }
  }
  return { status: unreadable.size || staleDeclarations.length ? 'partial' : 'complete', testSupport, testOnly, unreferenced,
    unreadable: [...unreadable].sort(), staleDeclarations };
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
      && !['__snapshots__', '__fixtures__', 'fixtures'].includes(posix.basename(path))
      && !readme.includes(`\`${posix.basename(path)}/\``)
      && !readme.includes(`](${posix.basename(path)}/`)).sort();
  }
  return { unindexedFeatureCount: unindexedFeatures.length, unindexedFeatures, undocumented, missingReadmes };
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
        for (const [workspace, groups] of Object.entries(value)) {
          lines.push(`- **${workspace}**`);
          for (const [kind, { count, largest }] of Object.entries(groups)) {
            lines.push(`  - ${kind}: ${count} over 800 LOC`,
              ...largest.map(({ path, lines }) => `    - \`${path}\` (${lines})`));
          }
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
        for (const label of ['testSupport', 'testOnly', 'unreferenced', 'unreadable', 'staleDeclarations']) lines.push(...pathSummary(label, value[label]));
        break;
      case 'bundle':
        lines.push(`- Build assets: ${value.status}`, `- Initial/preload JS and CSS: ${value.initialBytes ?? 'unavailable'} bytes`,
          ...(value.jsChunkCount === undefined ? [] : [`- Active JS chunks: ${value.jsChunkCount}`]),
          ...(value.retained ? [`- Retained older assets: ${value.retained.count} files, ${value.retained.bytes} bytes`] : []),
          ...(value.routeClosures?.length ? [
            '- Representative route JS closures:',
            ...value.routeClosures.map(({ name, path, files, budget }) =>
              `  - ${name} (\`${path}\`): ${files}/${budget} JS files${files > budget ? ' (OVER BUDGET)' : ''}`),
          ] : []),
          ...(value.largest ?? []).map(({ path, bytes }) => `- \`${path}\`: ${bytes} bytes`),
          ...(value.missingInitialAssets?.length ? pathSummary('Missing initial assets', value.missingInitialAssets) : []),
          ...(value.missingBuildAssets?.length ? pathSummary('Missing build assets', value.missingBuildAssets) : []));
        break;
      case 'docs':
        lines.push(...pathSummary('Unindexed feature docs', value.unindexedFeatures),
          ...Object.entries(value.undocumented).flatMap(([path, dirs]) => pathSummary(`Undocumented directories in \`${path}\``, dirs)),
          ...(value.missingReadmes.length ? pathSummary('Missing READMEs', value.missingReadmes) : []));
        break;
    }
  }
  return lines.join('\n');
}

export async function audit(root, section, { declarations = DECLARED_LOADS } = {}) {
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
    hygiene: async () => hygiene(root, sources, await scans, declarations),
    bundle: () => auditBundle(root, LIMIT),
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
    if (process.argv.slice(2).some((arg) => arg === '--help' || arg === '-h')) {
      console.log('Usage: repo-health-audit.js [--json] [--section <oversized|sprawl|boot|hygiene|bundle|docs>] [--fail-on unreferenced]\nSections: oversized (large files), sprawl (directory clusters), boot (startup imports), hygiene (unused modules), bundle (build assets), docs (documentation index).');
      process.exit(0);
    }
    const { values } = parseArgs({ options: {
      json: { type: 'boolean' }, section: { type: 'string' }, 'fail-on': { type: 'string' },
    } });
    if (values['fail-on'] !== undefined && values['fail-on'] !== 'unreferenced') {
      throw new Error('Choose --fail-on unreferenced.');
    }
    if (values['fail-on'] && values.section && values.section !== 'hygiene') {
      throw new Error('--fail-on unreferenced requires the hygiene section.');
    }
    const report = await audit(resolve(import.meta.dirname, '..'), values.section);
    console.log(values.json ? JSON.stringify(report, null, 2) : markdown(report));
    if (Object.values(report).some((section) => section.status === 'error')
      || report.hygiene?.staleDeclarations?.length
      || (values['fail-on'] && (report.hygiene.status !== 'complete' || report.hygiene.unreferenced.length))) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
