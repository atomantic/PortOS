/**
 * What `lib-catalog --area` derives beyond ownership: the folders an area imports, the docs that describe it and a file's nearest tests.
 *
 * Nothing here is maintained by hand. "Also uses" is a second list, never shared ownership, so audits that
 * subtract an area's globs stay exact.
 */

import { posix } from 'node:path';
import { runnerForTest } from './ciPlanRules.js';
import { moduleSpecifiers, resolveModuleCandidates } from './moduleGraph.js';
import { nearestTests } from './nearestTests.js';

export const AREA_USES_LIMIT = 12;
export const AREA_DOCS_LIMIT = 4;
export const AREA_DOCS_MIN_MENTIONS = 5;
export const NEAREST_TESTS_LIMIT = 10;

// Folders every area imports say nothing about one area: these trees, and the loose files of these flat folders.
const COMMON_TREES = ['client/src/components/ui', 'client/src/components/icons', 'client/src/lib/router', 'server/lib/http', 'server/lib/schema'];
const COMMON_FOLDERS = new Set(['server/lib', 'server/services', 'client/src/lib', 'client/src/hooks', 'client/src/services', 'client/src/components']);

const isCommonFolder = (folder) => COMMON_FOLDERS.has(folder)
  || COMMON_TREES.some((tree) => folder === tree || folder.startsWith(`${tree}/`));

/**
 * Folders outside `areaFiles` that those modules import, lazy `import()` included, most importers first.
 *
 * @returns {{folder: string, modules: number, importers: number}[]}
 */
export function areaUses({ areaFiles, trackedFiles, readText }) {
  const owned = new Set(areaFiles);
  const known = new Set(trackedFiles);
  const folders = new Map();
  for (const file of areaFiles) {
    const { statics, deferred } = moduleSpecifiers(readText(file), file);
    for (const specifier of [...statics, ...deferred]) {
      for (const target of resolveModuleCandidates(file, specifier, known)) {
        const folder = posix.dirname(target);
        if (owned.has(target) || isCommonFolder(folder)) continue;
        if (!folders.has(folder)) folders.set(folder, { modules: new Set(), importers: new Set() });
        folders.get(folder).modules.add(target);
        folders.get(folder).importers.add(file);
      }
    }
  }
  return [...folders]
    .map(([folder, { modules, importers }]) => ({ folder, modules: modules.size, importers: importers.size }))
    .sort((a, b) => b.importers - a.importers || b.modules - a.modules || a.folder.localeCompare(b.folder))
    .slice(0, AREA_USES_LIMIT);
}

// The ledger, the docs indexes and the schema table list file names without explaining any feature.
const NOT_AREA_DOCS = new Set(['docs/internal/AUDIT_LEDGER.md', 'docs/internal/README.md', 'server/lib/db/schema/README.md']);
const AREA_DOC_RE = /^(?:docs\/(?:features|internal)\/.+\.md|\.agents\/skills\/[^/]+\/SKILL\.md|(?:client\/src|server|scripts|lib)\/(?:.+\/)?README\.md)$/;

export const isAreaDoc = (path) => AREA_DOC_RE.test(path) && !NOT_AREA_DOCS.has(path) && !/(?:^|\/)fixtures\/|^lib\/slashdo\//.test(path);

const FILE_NAME_RE = /[\w-]+(?:\.[\w-]+)*\.(?:[cm]?js|jsx)\b/g;

/** The docs that mention the most of `areaFiles` by file name, at least `AREA_DOCS_MIN_MENTIONS`. */
export function areaDocs({ areaFiles, trackedFiles, readText }) {
  const names = new Set(areaFiles.map((file) => posix.basename(file)));
  if (names.size < AREA_DOCS_MIN_MENTIONS) return [];
  return trackedFiles.filter(isAreaDoc)
    .map((path) => ({ path, mentions: new Set(readText(path).match(FILE_NAME_RE)?.filter((name) => names.has(name))).size }))
    .filter(({ mentions }) => mentions >= AREA_DOCS_MIN_MENTIONS)
    .sort((a, b) => b.mentions - a.mentions || a.path.localeCompare(b.path))
    .slice(0, AREA_DOCS_LIMIT)
    .map(({ path }) => path);
}

/**
 * The first `NEAREST_TESTS_LIMIT` unit tests nearest to `file`, and one `npm test` command per workspace that runs them.
 * `options` go to `nearestTests` (`workingTreeFiles` lets it search with Git before it reads).
 */
export async function fileTests({ file, trackedFiles, readText, options }) {
  const { tests } = await nearestTests(trackedFiles, [file], readText, options);
  const listed = tests.filter((test) => ['client', 'server'].includes(runnerForTest(test))).slice(0, NEAREST_TESTS_LIMIT);
  const commands = Object.entries(Object.groupBy(listed, runnerForTest))
    .map(([workspace, paths]) => `npm test --prefix ${workspace} -- ${paths.map((path) => posix.relative(workspace, path)).join(' ')}`);
  return { tests: listed, commands };
}
