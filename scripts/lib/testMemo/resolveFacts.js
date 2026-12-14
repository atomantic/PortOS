/** Resolve extracted module facts, packages and file reads against the analyzed workspace. */

import { posix } from 'node:path';
import { GIT_PACKAGE, JS_EXT, WORKSPACE_SETUP_ENTRIES } from './constants.js';
import { collectBindings, evaluate, literalExports } from './evaluator.js';
import { extractFileFacts } from './fileFacts.js';
import { normalizeRel, openReadReason } from './pathValues.js';
import { isBuiltin, packageNameOf, resolveRelativeSpecifier } from './specifiers.js';
import { expressionEnd, isPunct, isWord, matchBrackets, tokenizeModule } from './tokens.js';
import { sha256, ignoredInput, localState, underGit, tree, listedTree, dataTreeFiles, filesNamed } from './treeHash.js';
import { addPythonImports } from './pythonImports.js';

export const CLIENT_LOCKFILE = 'client/package-lock.json';

/** Installed version of the package `spec` reaches from `fromRel`, or null. */
function packageVersion(a, fromRel, spec) {
  const name = packageNameOf(spec);
  const cacheKey = `${posix.dirname(fromRel)}\0${name}`;
  if (a.packages.has(cacheKey)) return a.packages.get(cacheKey);
  const roots = [];
  for (let dir = posix.dirname(fromRel); ; dir = posix.dirname(dir)) {
    roots.push(dir === '.' ? '' : dir);
    if (dir === '.' || dir === '') break;
  }
  roots.push(a.workspaceRel);
  let found = null;
  const packagePath = `node_modules/${name}`;
  for (const root of roots) {
    const bytes = a.fs.read(`${root === '' ? '' : `${root}/`}${packagePath}/package.json`);
    if (bytes === null) {
      const locked = root === 'client' ? a.clientPackages?.[packagePath]
        : root === 'server' ? a.serverPackages?.[packagePath] : null;
      // An npm ci from this lock can be predicted only for unconditional,
      // integrity-pinned packages. Execution always reads installed manifests.
      if (typeof locked?.version !== 'string' || !locked.version || typeof locked.integrity !== 'string'
        || !locked.integrity || locked.link || locked.optional || locked.devOptional || locked.os || locked.cpu || locked.libc) continue;
      found = { name, version: locked.version, client: root === 'client' };
      break;
    }
    try { found = { name, version: String(JSON.parse(bytes.toString('utf8')).version ?? ''), client: root === 'client' }; } catch { found = null; }
    break;
  }
  a.packages.set(cacheKey, found);
  return found;
}

/** The sources the workspace's setup files mock for every test (`replacedSources`); asked once. */
export function replacedBySetup(a) {
  if (a.setupReplaced !== null) return a.setupReplaced;
  // Set before the walk: the setup files' own facts ask for it, and what they trust does not matter.
  const replaced = { fs: false, crypto: false, guard: false, modules: new Set() };
  a.setupReplaced = replaced;
  for (const entry of WORKSPACE_SETUP_ENTRIES[a.workspaceRel] ?? []) {
    if (a.fs.kind(entry) !== 'file') continue;
    // The entry and everything it imports: `import './testMocks.js'` registers its mocks all the same.
    for (const rel of a.setupMembers(entry)) {
      const f = factsFor(a, rel);
      for (const source of ['fs', 'crypto', 'guard']) replaced[source] ||= f.replaces?.[source] === true;
      for (const target of f.mocked) replaced.modules.add(target);
    }
  }
  return replaced;
}

// ---------------------------------------------------------------------------
// Resolved facts of one file.
// ---------------------------------------------------------------------------

/** Extracted and resolved facts for one file (cached). */
export function factsFor(a, rel) {
  if (a.facts.has(rel)) return a.facts.get(rel);
  const resolved = {
    modules: new Set(), // import edges: narrowed to what a green run loaded by the recorded key
    sideModules: new Set(), // JS read as text, spawned, loaded natively or as a worker: in every key with its closure
    mockOnly: new Set(), // modules only named by a vi.mock-style registration, which loads nothing by itself
    lazyModules: new Set(), // modules only reached through a literal import(): followed for selection only where no current record vouches (`recordedReach`)
    dataModules: new Set(), // side modules only read as data (as text, or listed by a directory read); never spawned, required or run as a worker
    edgeTargets: new Set(), // every file a literal relative import, require or mock-import names, JS or not
    directoryInputs: new Set(),
    dataTrees: [], // directories past the limit that are keyed from the repository listing (`dataTree`)
    handedProblems: new Set(),
    handedDirs: [], // existing directories this file gives to a tool; inputs of a real-browser test (`gather`)
    nativeUnresolved: false,
    inputs: new Set(), absent: new Set(), packages: new Map(), tools: new Set(),
    unresolvedEdges: [], unresolvedInputs: [], oversized: [], localReads: [], never: false, git: false,
    gitFixture: false, gitFixtureProblem: null, // the file's `test-memo: git-fixture` declaration, and why it was refused (`gitFixture.js`)
    openReads: new Set(), // reads whose variable segment is not proven to stay under the prefix that was keyed
    replaces: null, trusted: null, // sources this file mocks, and sources its contained paths rely on (`replacedSources`)
    trusts: new Set(), // modules whose constants named a read: void when a member mocks one (`gather`)
    mocked: new Set(), // modules this file replaces with vi.mock / vi.doMock
  };
  a.facts.set(rel, resolved);
  const bytes = a.fs.read(rel);
  if (bytes === null) { resolved.unresolvedEdges.push('missing file'); resolved.unresolvedInputs.push('missing file'); return resolved; }
  if (!JS_EXT.test(rel)) { resolved.inputs.add(rel); return resolved; }
  const replaced = replacedBySetup(a);
  const extract = (lookup) => extractFileFacts(bytes.toString('utf8'), { fileRel: rel, cwdRel: a.workspaceRel, replaced, exportedConstant: lookup });
  const lookup = (spec, name) => exportedConstant(a, rel, spec, name);
  // Everything extraction reads besides the lookups, which the cache asks again (`factsCache.js`).
  const raw = a.factsCache
    ? a.factsCache.facts([rel, a.workspaceRel, replaced.fs, replaced.crypto, replaced.guard, sha256(bytes)], lookup, extract)
    : extract(lookup);
  copyRawFacts(a, rel, raw, resolved);
  resolveFileFacts({ a, rel, resolved, executedSide: new Set(), oversizedData: [] }, raw);
  return resolved;
}

/** The facts that need no lookup beyond resolving a trusted module's specifier and a handed directory's kind. */
function copyRawFacts(a, rel, raw, resolved) {
  for (const spec of raw.trusts) {
    const target = resolveRelativeSpecifier(rel, spec, a.fs.kind);
    if (target !== null) resolved.trusts.add(target);
  }
  resolved.replaces = raw.replaces ?? null;
  resolved.trusted = raw.trusted ?? null;
  resolved.never = raw.never;
  resolved.git = raw.git;
  resolved.gitFixture = raw.gitFixture === true;
  resolved.gitFixtureProblem = raw.gitFixtureProblem ?? null;
  resolved.nativeUnresolved = raw.nativeUnresolved;
  resolved.handedProblems = raw.handedProblems;
  resolved.handedDirs = [...new Set(raw.handedDirs)].filter((dirRel) => !dirRel.startsWith('..') && a.fs.kind(dirRel) === 'dir');
  resolved.unresolvedEdges.push(...raw.unresolvedEdges);
  resolved.unresolvedInputs.push(...raw.unresolvedInputs);
  resolved.localReads.push(...raw.localReads);
  for (const tool of raw.tools) resolved.tools.add(tool);
}

/** What another module exports as a literal or a complete path, for `extractFileFacts` run on `rel`. */
function exportedConstant(a, rel, spec, name) {
  const target = resolveRelativeSpecifier(rel, spec, a.fs.kind);
  if (target === null || !JS_EXT.test(target)) return null;
  if (!a.exportedLiterals.has(target)) a.exportedLiterals.set(target, literalExports(a.fs.read(target)?.toString('utf8') ?? '', target));
  const lit = a.exportedLiterals.get(target).get(name);
  if (lit !== undefined) return lit;
  if (!a.exportedPaths.has(target)) a.exportedPaths.set(target, pathExports(a.fs.read(target)?.toString('utf8') ?? '', target, a.workspaceRel));
  return a.exportedPaths.get(target).get(name) ?? null;
}

/** `export const NAME = <complete path>` of a module, evaluated with no imports or scopes trusted. */
function pathExports(src, fileRel, workspaceRel) {
  const exported = new Map();
  let tokens;
  try { tokens = tokenizeModule(src, fileRel); } catch { return exported; }
  const match = matchBrackets(tokens);
  const ctx = {
    fileRel, cwdRel: workspaceRel, tokens, match, bindings: collectBindings(tokens, match),
    bindingValues: new Map(), resolving: new Set(), imports: new Map(), exportedConstant: null,
    replaced: { fs: false, crypto: false, guard: false }, guarded: false, delimiter: false, uuid: false, src,
  };
  ctx.shared = { root: ctx, scopes: undefined, trusted: { fs: false, crypto: false, guard: false }, trustLog: [] };
  for (let i = 0; i + 4 < tokens.length; i += 1) {
    if (!isWord(tokens[i], 'export') || !isWord(tokens[i + 1], 'const') || tokens[i + 2]?.t !== 'id' || !isPunct(tokens[i + 3], '=')) continue;
    const { value, end } = evaluate(tokens, match, i + 4, ctx);
    if (value.k === 'path' && !value.partial && !value.unfollowed && end === expressionEnd(tokens, match, i + 4)) {
      exported.set(tokens[i + 2].v, value);
    }
  }
  return exported;
}

/**
 * Resolve one file's extracted facts against the tree. `r` is the per-file
 * resolution: the analyzer, the file, its `resolved` facts, the side modules
 * an executing reference reaches (`executedSide`) and the data trees past the
 * limit (`oversizedData`), settled once every edge is known.
 */
function resolveFileFacts(r, raw) {
  const { a, resolved } = r;
  for (const name of raw.scopedNames) for (const target of filesNamed(a, name)) addFile(r, target);
  resolveEdges(r, raw.edges);
  for (const { rel: target, walk, read } of raw.paths) addPath(r, target, walk, read);
  for (const { rel: dirRel, walk, guessed, open, via, filter } of raw.dirs) addDir(r, dirRel, walk, guessed === true, open === true, via ?? null, filter ?? null);
  resolveCwdLiterals(r, raw.cwdLiterals);
  // One executing reference outweighs any number of data reads.
  for (const target of r.executedSide) resolved.dataModules.delete(target);
  // A reader with a non-literal require() may load what it read natively, where no
  // recording shows it and the file's own reads count: that stays failed closed.
  // (A non-literal import() is recorded when it runs, and fails the floor key anyway.)
  for (const dirRel of r.oversizedData) {
    if (!resolved.nativeUnresolved && dataTreeFiles(a, dirRel) !== null) resolved.dataTrees.push(dirRel);
    else resolved.oversized.push(dirRel || '<repo root>');
  }
}

function resolveEdges(r, edges) {
  const { a, rel, resolved } = r;
  const registered = new Set();
  const loaded = new Set();
  const eager = new Set();
  for (const { spec, kind } of edges) {
    if (spec.startsWith('/')) { resolved.unresolvedEdges.push(`absolute specifier ${spec}`); continue; }
    if (spec.startsWith('.')) {
      const target = resolveRelativeSpecifier(rel, spec, a.fs.kind);
      if (target === null) {
        // Node cannot load a module whose import is missing, so a file with one
        // is data (served to a browser, templated, mocked away): the key records
        // the absence and changes the day the file appears.
        resolved.absent.add(normalizeRel(posix.join(posix.dirname(rel), spec.replace(/[?#].*$/, ''))));
        continue;
      }
      (kind === 'mock' ? registered : loaded).add(target);
      (kind === 'dynamic' ? resolved.lazyModules : eager).add(target);
      if (kind !== 'mock') resolved.edgeTargets.add(target);
      // require() is a native load the Vite module runner never records.
      addFile(r, target, { edge: kind !== 'require' });
      continue;
    }
    if (isBuiltin(spec) || spec.startsWith('data:')) continue;
    if (GIT_PACKAGE.test(packageNameOf(spec))) {
      // A git library takes its directory wherever its API says: nothing the declaration's reading covers.
      resolved.git = true;
      if (resolved.gitFixture || resolved.gitFixtureProblem !== null) resolved.gitFixtureProblem = `imports the git library ${packageNameOf(spec)}`;
      resolved.gitFixture = false;
    }
    addPackage(r, spec, { mock: kind === 'mock' || kind === 'mock-import' });
  }
  for (const target of registered) if (!loaded.has(target) && resolved.modules.has(target)) resolved.mockOnly.add(target);
  resolved.mocked = registered;
  for (const target of eager) resolved.lazyModules.delete(target);
}

function resolveCwdLiterals(r, cwdLiterals) {
  const { a, rel } = r;
  for (const { value, walk, dir } of cwdLiterals) {
    const bases = value.startsWith('.') ? [posix.dirname(rel), a.workspaceRel] : [a.workspaceRel, '', posix.dirname(rel)];
    for (const base of bases) {
      const target = normalizeRel(posix.join(base, value));
      if (target.startsWith('..')) continue;
      const kind = a.fs.kind(target);
      if (kind === 'file') { addPath(r, target, walk, !walk); break; }
      if (kind === 'dir' && dir) { addDir(r, target, walk); break; }
    }
  }
}

function addPackage(r, spec, { mock = false } = {}) {
  const pkg = packageVersion(r.a, r.rel, spec);
  if (pkg) {
    r.resolved.packages.set(pkg.name, pkg.version);
    // Preflight and execution bind client package versions to the same lock.
    if (pkg.client && r.a.fs.kind(CLIENT_LOCKFILE) === 'file') r.resolved.inputs.add(CLIENT_LOCKFILE);
    return;
  }
  if (mock) { r.resolved.packages.set(packageNameOf(spec), 'absent'); return; }
  r.resolved.unresolvedEdges.push(`package not installed: ${packageNameOf(spec)}`);
}

function addFile(r, target, { edge = false, data = false } = {}) {
  const { resolved } = r;
  if (JS_EXT.test(target) && !edge) (data ? resolved.dataModules : r.executedSide).add(target);
  if (JS_EXT.test(target)) (edge ? resolved.modules : resolved.sideModules).add(target);
  else if (target.endsWith('.py')) addPythonImports(r, target);
  else resolved.inputs.add(target);
}

function addDir(r, dirRel, walk, guessed = false, open = false, via = null, filter = null) {
  const { a, resolved } = r;
  // An open read may land outside the prefix. `gather` carries that fact into keying and selection.
  if (open) resolved.openReads.add(openReadReason(dirRel, via));
  if (localState(dirRel)) { resolved.localReads.push(dirRel); return; }
  if (ignoredInput(dirRel)) return;
  if (underGit(dirRel)) { resolved.unresolvedInputs.push('reads repository state under .git'); return; }
  const kind = a.fs.kind(dirRel);
  // `join(HERE, 'LICENSE')`: a name with no extension reads as a directory until the tree says otherwise.
  if (kind === 'file' && !guessed) addFile(r, dirRel, { data: !walk });
  if (kind !== 'dir') return;
  const files = tree(a, dirRel) ?? (filter !== null ? listedTree(a, dirRel) : null);
  // Past the limit: a tree only read as data may still be keyed, decided once this file's edges are
  // all known. Not a guessed one: the variable segment may leave the prefix (`join(HERE, p)` called
  // with '../../client/x.js'), and under the limit that guess was only ever an approximation.
  if (files === null) { if (walk || guessed) resolved.oversized.push(dirRel || '<repo root>'); else r.oversizedData.push(dirRel); return; }
  if (filter === null) resolved.directoryInputs.add(dirRel || '.');
  for (const file of files) {
    if (filter !== null && !filter(posix.basename(file))) continue;
    addFile(r, file, { data: !walk });
  }
}

function addPath(r, target, walk, read = false) {
  const { a, resolved } = r;
  if (underGit(target)) { resolved.unresolvedInputs.push('reads repository state under .git'); return; }
  if (localState(target)) { resolved.localReads.push(target); return; }
  if (ignoredInput(target)) return;
  const inModules = target.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/);
  if (inModules) { addPackage(r, inModules[1]); return; }
  const kind = a.fs.kind(target);
  if (kind === 'file') { addFile(r, target, { data: read }); return; }
  if (kind === 'dir') { addDir(r, target, walk); return; }
  const viaExt = resolveRelativeSpecifier('x', `./${target}`, a.fs.kind);
  if (viaExt) addFile(r, viaExt, { data: read });
}
