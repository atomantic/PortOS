/**
 * How many server tests reach a module through imports: `node scripts/lib/importReach.js <source> [...]` (#12285).
 *
 * The static reach counts the suites whose worker instantiates the module; `importGrowth.js` guards its growth. The
 * dynamic-aware reach also follows literal `import('…')` calls, as Vitest's own related walk does: a lazy import keeps
 * a subtree out of every static closure and still links the two modules. A computed import is no edge (Vite cannot
 * follow it either), and comments or quoted fixtures never add one (`moduleGraph.js`).
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { MODULE_SOURCE_RE, createModuleGraph, resolveModuleCandidates } from './moduleGraph.js';
import { isDirectlyInvoked } from './directInvocation.js';
import { globToRegExp, toWorkspacePath, workspaceTestGlobs } from './workspaceTests.js';

/** `source` and every module with a path of `importers` edges to it. */
function reachedBy(importers, source) {
  const seen = new Set([source]);
  for (const file of seen) importers.get(file)?.forEach((importer) => seen.add(importer));
  return [...seen];
}

/**
 * The tests of `graph` (`createModuleGraph`) that reach each source, and all sources together (`selected`).
 * `uninspected` names the modules that could not be read or tokenized: their imports are unknown.
 */
export function importReach(graph, sources, isTest) {
  const statics = new Map();
  const all = new Map();
  const uninspected = [];
  const link = (importers, target, file) => importers.set(target, (importers.get(target) ?? new Set()).add(file));
  for (const file of graph.files.filter((path) => MODULE_SOURCE_RE.test(path))) {
    try {
      const deferred = graph.specifiersOf(file).deferred.flatMap((spec) => resolveModuleCandidates(file, spec, graph.known));
      const { dependencies } = graph.staticDependencies(file);
      dependencies.forEach((target) => link(statics, target, file));
      [...dependencies, ...deferred].forEach((target) => link(all, target, file));
    } catch {
      uninspected.push(file);
    }
  }
  const selected = new Set();
  const rows = sources.filter((source) => graph.known.has(source) && MODULE_SOURCE_RE.test(source)).map((source) => {
    const tests = reachedBy(all, source).filter(isTest);
    tests.forEach((test) => selected.add(test));
    return { source, staticReach: reachedBy(statics, source).filter(isTest).length, dynamicReach: tests.length };
  });
  return { rows, selected: selected.size, uninspected };
}

function main() {
  const sources = process.argv.slice(2);
  if (sources.length === 0) {
    console.error('Usage: node scripts/lib/importReach.js <repo-relative source> [...]');
    process.exit(2);
  }
  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const [include, exclude] = ['include', 'exclude'].map((key) => workspaceTestGlobs('server', { env: {} })[key].map(globToRegExp));
  const isServerTest = (path) => {
    const rel = toWorkspacePath('server', path);
    return !path.startsWith('client/') && include.some((re) => re.test(rel)) && !exclude.some((re) => re.test(rel));
  };
  const { rows, selected, uninspected } = importReach(createModuleGraph(tracked, (path) => readFileSync(path, 'utf8')), sources, isServerTest);
  for (const source of sources) {
    const row = rows.find((candidate) => candidate.source === source);
    console.log(row
      ? `${source}  static reach ${row.staticReach}, dynamic-aware reach ${row.dynamicReach}`
      : `${source}  not a tracked module`);
  }
  console.log(`Selected together: ${selected} suite(s)`);
  if (uninspected.length > 0) console.log(`Imports unknown: ${uninspected.join(', ')}`);
}

if (isDirectlyInvoked(import.meta.url)) main();
