/** Collect transitive inputs for bundled directories and browser-served files. */

import { posix } from 'node:path';
import { BROWSER_SERVED_SHARED_INPUTS } from '../browserServedFiles.js';
import { JS_EXT, UNRECORDED_SERVER_CALL } from './constants.js';
import { normalizeRel } from './pathValues.js';
import { outsideRepository, ignoredInput, localState, underGit, tree, listedTree, dataTreeFiles } from './treeHash.js';
import { cssReferences } from './cssReferences.js';
import { CLIENT_LOCKFILE, factsFor } from './resolveFacts.js';

/**
 * What a directory contributes when it is served or bundled rather than
 * executed by the test process (a suite that hands `client/` to Vite as its
 * root): every file by its bytes, plus what those files import from outside
 * the tree, transitively, since whatever serves or bundles the tree follows
 * the same specifiers (`client/src/App.jsx` imports
 * `server/lib/navManifest.js`). Only literal import edges are followed, the
 * trust the recorded key gives a side module. A served file's own
 * filesystem reads, git use and `test-memo: never` marker are not facts
 * about the test process and are left out, which is why a reader that could
 * load the tree natively is refused (`nativeUnresolved`). Null when the
 * tree cannot be enumerated (`dataTreeFiles`). Cached per directory: every
 * client-root suite shares one walk.
 */
export function dataTree(a, dirRel) {
  if (a.dataTrees.has(dirRel)) return a.dataTrees.get(dirRel);
  const start = dataTreeFiles(a, dirRel);
  if (start === null) { a.dataTrees.set(dirRel, null); return null; }
  const files = new Set();
  const absent = new Set();
  const packageVersions = new Map();
  const pending = [...start];
  while (pending.length) {
    const rel = pending.pop();
    if (files.has(rel)) continue;
    files.add(rel);
    if (!JS_EXT.test(rel)) continue;
    const f = factsFor(a, rel);
    if (f.inputs.has(CLIENT_LOCKFILE)) files.add(CLIENT_LOCKFILE);
    for (const target of f.edgeTargets) if (!files.has(target)) pending.push(target);
    for (const missing of f.absent) absent.add(missing);
    for (const [name, version] of f.packages) packageVersions.set(name, version);
  }
  const result = { files, absent, packages: packageVersions };
  a.dataTrees.set(dirRel, result);
  return result;
}

/** Fold a keyed data tree (`dataTree`) into `into`; the members' own resolution wins where both name a package. */
export function foldDataTree(into, dir, data) {
  into.trees?.add(dir);
  for (const file of data.files) into.inputs.add(file);
  for (const missing of data.absent) into.absent.add(missing);
  for (const [name, version] of data.packages) if (!into.dataPackages.has(name)) into.dataPackages.set(name, version);
}

const SERVED_ROOT_MANIFESTS = ['package.json', 'package-lock.json', 'postcss.config.js', 'postcss.config.cjs', 'postcss.config.mjs'];

/**
 * What a handed directory contributes when the green run recorded what the
 * browser fixture's Vite server actually served from it (#17616), in place
 * of `dataTree`'s whole tree: every served file (also outside the root: a
 * client module's `server/lib` import is served through `/@fs/`), what the
 * served CSS references, the shared inputs no request names
 * (`BROWSER_SERVED_SHARED_INPUTS`), the root's own direct non-dot files
 * (configuration a dev server reads from its root), and the manifests and
 * PostCSS configs of the root and every directory above it (installed
 * packages are served from outside the repository, so the lockfile stands
 * for them). Served modules are not walked: as with the recorded key, a
 * module the run never served cannot change what Chrome rendered, and the
 * importer that gains an edge to it is itself served, so its bytes move the
 * key. Their unresolved names and installed versions are kept. The other
 * inputs (a PostCSS config, theme modules) were never served, so nothing
 * vouches for what they import: their relative imports are followed whole.
 */
function ancestorManifests(a, dir) {
  const found = [];
  for (let at = dir; ; at = posix.dirname(at)) {
    const base = at === '.' ? '' : at;
    for (const name of SERVED_ROOT_MANIFESTS) {
      const rel = base === '' ? name : `${base}/${name}`;
      if (a.fs.kind(rel) === 'file') found.push(rel);
    }
    if (base === '') break;
  }
  return found;
}

function servedTree(a, dir, servedFiles) {
  const files = new Set();
  const absent = new Set();
  const packages = new Map();
  const served = new Set(servedFiles);
  const rootFiles = tree(a, dir, /^[^.]/);
  if (rootFiles === null) return null;
  const pending = [...served, ...rootFiles, ...ancestorManifests(a, dir)];
  for (const input of BROWSER_SERVED_SHARED_INPUTS[dir] ?? []) {
    const kind = a.fs.kind(input);
    if (kind === 'file') pending.push(input);
    else if (kind === 'dir') pending.push(...(tree(a, input) ?? listedTree(a, input) ?? []));
  }
  while (pending.length) {
    const rel = pending.pop();
    if (files.has(rel)) continue;
    files.add(rel);
    if (rel.endsWith('.css')) { pending.push(...cssReferences(a, rel)); continue; }
    if (!JS_EXT.test(rel)) continue;
    const f = factsFor(a, rel);
    if (f.inputs.has(CLIENT_LOCKFILE)) files.add(CLIENT_LOCKFILE);
    if (!served.has(rel)) pending.push(...f.edgeTargets);
    for (const missing of f.absent) absent.add(missing);
    for (const [name, version] of f.packages) packages.set(name, version);
  }
  return { files, absent, packages };
}

const IMPORT_GLOB = /\bimport\.meta\.glob/;

/**
 * The served files a record vouches for under `dir`, or null when `dir` must
 * be keyed whole: no record names it, the test serves or bundles through a
 * call of its own (`UNRECORDED_SERVER_CALL`) the fixture's recorder never
 * saw, or a served module expands `import.meta.glob`, whose matches a new
 * file joins without changing any served byte.
 */
export function servedFilesFor(a, owners, served, dir) {
  if (!served || !served.roots.includes(dir) || served.files.some(outsideRepository)) return null;
  if (owners.some((rel) => UNRECORDED_SERVER_CALL.test(a.fs.read(rel)?.toString('utf8') ?? ''))) return null;
  const globs = served.files.some((rel) => JS_EXT.test(rel) && IMPORT_GLOB.test(a.fs.read(rel)?.toString('utf8') ?? ''));
  return globs ? null : served.files;
}

/**
 * Fold one directory a real-browser test hands to a tool into `into`
 * (`inputs`, `absent`, `dataPackages`), or return why it cannot be keyed.
 * An install directory stands for its manifest and lockfile. Build output
 * and caches are never inputs, so a suite that serves one fails closed:
 * what it renders was made from sources this key would not see.
 * `servedFiles` (`servedFilesFor`) narrows the tree to what the recorded
 * run served (`servedTree`); without it the whole tree is keyed.
 */
export function addHandedDir(a, dir, own, into, servedFiles = null) {
  if (dir === '') return 'hands the repository root to a tool';
  if (underGit(dir)) return 'reads repository state under .git';
  if (localState(dir)) return `reads machine-local state (${dir})`;
  const installs = /^(.*?)\/?node_modules(?:\/|$)/.exec(dir);
  if (installs) {
    for (const name of ['package.json', 'package-lock.json']) {
      const manifest = normalizeRel(posix.join(installs[1], name));
      if (a.fs.kind(manifest) === 'file') into.inputs.add(manifest);
    }
    return null;
  }
  if (ignoredInput(dir)) return `hands build output or a cache to a tool: ${dir}`;
  if (own.nativeUnresolved) return `hands ${dir} to a tool and has a non-literal require()`;
  const data = servedFiles ? servedTree(a, dir, servedFiles) : dataTree(a, dir);
  if (data === null) return `directory input too large: ${dir}`;
  foldDataTree(into, dir, data);
  if (servedFiles) into.servedRoots?.add(dir);
  else {
    // Tools rooted at `dir` (such as Vite) also walk upward for workspace manifests
    // (`package.json`, `postcss.config.*`), matching what `servedTree` keys.
    for (const manifest of ancestorManifests(a, dir)) into.inputs.add(manifest);
    into.directoryInputs?.add(dir);
  }
  return null;
}
