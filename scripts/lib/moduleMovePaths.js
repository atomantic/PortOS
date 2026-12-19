/**
 * Path-level helpers for the module-move tool: a module's colocated companions, repo-path strings in docs and rule tables, and the leftovers a human must judge.
 *
 * Everything here works on repo-relative POSIX paths and plain text; the specifier-aware rewrites live in `moduleMoveSpecifiers.js`.
 */

import { posix } from 'node:path';
import { JS_SOURCE_RE } from './moduleMoveSpecifiers.js';

/** Text files whose repo-path strings the tool rewrites or reports. */
export const TEXT_FILE_RE = /\.(?:md|mdc|[cm]?jsx?|jsonc?|ya?ml|txt|sh|ps1|toml|grit|html)$/i;
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
/** Records of what was true at the time: their paths are listed for review, never rewritten. */
export const HISTORICAL_RE = /^(?:\.changelog|docs\/decisions|scripts\/migrations)\/|^docs\/internal\/AUDIT_LEDGER\.md$|(?:^|\/)package-lock\.json$/;

const TEST_SIBLING_RE = /(?:^|\.)(?:test|spec)\.[cm]?jsx?$/;
const FIXTURE_DIRS = ['__snapshots__', '__fixtures__', 'fixtures'];
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stemOf = (name) => name.slice(0, name.length - posix.extname(name).length);
const dirPrefix = (dir) => (dir === '.' ? '' : `${dir}/`);

/**
 * Tracked files that travel with the module `from`: sibling tests and specs (`stem.test.js`, `stem.scene.test.js`), sibling snapshots and fixtures
 * (`stem.snap`, `stem.fixture.json`), and entries of an adjacent `__snapshots__`, `__fixtures__` or `fixtures` directory named for the stem.
 * Returns `Map(oldPath -> newPath)`; a renamed module renames its companions' stem too.
 */
export function companionMoves(from, to, tracked) {
  const fromDir = posix.dirname(from);
  const toDir = posix.dirname(to);
  const oldStem = stemOf(posix.basename(from));
  const newStem = stemOf(posix.basename(to));
  const renameStem = (name) => (name.startsWith(oldStem) ? `${newStem}${name.slice(oldStem.length)}` : name);
  const moves = new Map();
  for (const path of tracked) {
    if (path === from || !path.startsWith(dirPrefix(fromDir))) continue;
    const rest = path.slice(dirPrefix(fromDir).length).split('/');
    const sibling = rest.length === 1 && rest[0].startsWith(`${oldStem}.`)
      && (TEST_SIBLING_RE.test(rest[0].slice(oldStem.length + 1)) || /\.snap$|\.fixtures?\./.test(rest[0]));
    const adjacent = rest.length >= 2 && FIXTURE_DIRS.includes(rest[0])
      && (rest[1] === oldStem || rest[1].startsWith(`${oldStem}.`));
    if (!sibling && !adjacent) continue;
    const renamed = adjacent ? [rest[0], renameStem(rest[1]), ...rest.slice(2)] : [renameStem(rest[0])];
    moves.set(path, posix.join(toDir, ...renamed));
  }
  return moves;
}

/** Lookup for an old repo path in prose, code and rule tables: whole-token matches, not part of a longer path or a relative link. */
const rewritePattern = (paths) => new RegExp(`(?<![\\w./@~-])(?:${[...paths].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![\\w-])`, 'g');
/** The same lookup without the relative-link guard, to report every spelling that survives. */
const leftoverPattern = (paths) => new RegExp(`(?<![\\w-])(?:${[...paths].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![\\w/*-]|\\.\\w)`, 'g');
const MARKDOWN_LINK_RE = /(?<![\w./-])(?:\.\.?\/)+[^\s)\]'"`<>#?]+/g;

/**
 * Edits that replace each old repo path in `source` with its new path, plus, in Markdown, relative links that resolve to a moved file
 * (re-pointed from the document's own location). `moves` maps old to new paths; `fileRel` is where the text lives now.
 */
export function pathTextEdits(source, fileRel, moves) {
  const edits = [];
  for (const match of source.matchAll(rewritePattern(moves.keys()))) {
    edits.push({ start: match.index, end: match.index + match[0].length, text: moves.get(match[0]), kind: 'path' });
  }
  if (/\.mdc?$/i.test(fileRel)) {
    for (const match of source.matchAll(MARKDOWN_LINK_RE)) {
      const target = posix.normalize(posix.join(posix.dirname(fileRel), match[0]));
      if (!moves.has(target)) continue;
      const relative = posix.relative(posix.dirname(fileRel), moves.get(target));
      edits.push({ start: match.index, end: match.index + match[0].length, text: /^\.\.?\//.test(relative) ? relative : `./${relative}`, kind: 'link' });
    }
  }
  return edits;
}

/** Directories whose configs and CI lists name files relative to themselves (`'lib/a.test.js'` for `server/lib/a.test.js`). */
const WORKSPACE_DIRS = Object.freeze(['server', 'client', 'browser']);
/** Files whose quoted workspace-relative path strings the tool rewrites; anywhere else they are only reported. */
const WORKSPACE_STRING_FILE_RE = /\.(?:[cm]?jsx?|jsonc?)$/i;

const workspaceSplit = (path) => {
  const [dir, ...rest] = path.split('/');
  return WORKSPACE_DIRS.includes(dir) && rest.length > 0 ? { dir, rel: rest.join('/') } : null;
};

/**
 * Workspace-relative spellings of the moves: `rewrite` maps an old workspace-relative path to its new one when the module stays in its workspace
 * and neither spelling also names a file of another workspace; `mentions` holds every old workspace-relative path, rewritable or not, for the
 * leftover scan. A string that could mean a file in a different workspace, or a module that changes workspace, is left for a human.
 */
export function workspaceRelativeMoves(moves, tracked) {
  const exists = new Set(tracked);
  const owners = new Map();
  for (const from of moves.keys()) {
    const old = workspaceSplit(from);
    if (old) owners.set(old.rel, [...(owners.get(old.rel) ?? []), old.dir]);
  }
  const namesElsewhere = (rel, dir) => WORKSPACE_DIRS.some((other) => other !== dir && exists.has(`${other}/${rel}`));
  const rewrite = new Map();
  for (const [from, to] of moves) {
    const old = workspaceSplit(from);
    const next = workspaceSplit(to);
    if (!old || next?.dir !== old.dir || owners.get(old.rel).length > 1) continue;
    if (namesElsewhere(old.rel, old.dir) || namesElsewhere(next.rel, old.dir)) continue;
    rewrite.set(old.rel, next.rel);
  }
  return { rewrite, mentions: [...owners.keys()] };
}

/** Edits that replace a quoted string literal equal to an old workspace-relative path (see `workspaceRelativeMoves`) in a JS or JSON file. */
export function workspaceStringEdits(source, fileRel, rewrite) {
  if (rewrite.size === 0 || !WORKSPACE_STRING_FILE_RE.test(fileRel)) return [];
  const alternatives = [...rewrite.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
  const edits = [];
  for (const match of source.matchAll(new RegExp(`(['"\`])(${alternatives})\\1`, 'g'))) {
    const start = match.index + 1;
    edits.push({ start, end: start + match[2].length, text: rewrite.get(match[2]), kind: 'path' });
  }
  return edits;
}

/** A workspace-relative path that stands alone: not the tail of a longer path such as `server/lib/a.js` or `./lib/a.js`, but `${dir}/lib/a.js` counts. */
const workspaceLeftoverPattern = (paths) => new RegExp(
  `(?<![\\w.@~-])(?<![\\w.@~-]/)(?:${[...paths].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![\\w/*-]|\\.\\w)`,
  'g',
);

const withoutExtension = (paths) => {
  const spellings = new Set(paths);
  for (const path of paths) if (JS_SOURCE_RE.test(path)) spellings.add(path.replace(JS_SOURCE_RE, ''));
  return spellings;
};

/**
 * 1-based line numbers where an old repo path, or an old workspace-relative path (`workspacePaths`), still appears in `source`, with or without
 * its extension.
 */
export function leftoverLines(source, oldPaths, workspacePaths = []) {
  // An empty alternation would match every line.
  const patterns = [];
  if (oldPaths.length > 0) patterns.push(leftoverPattern(withoutExtension(oldPaths)));
  if (workspacePaths.length > 0) patterns.push(workspaceLeftoverPattern(withoutExtension(workspacePaths)));
  const lines = [];
  source.split('\n').forEach((line, index) => {
    if (patterns.some((pattern) => {
      pattern.lastIndex = 0;
      return pattern.test(line);
    })) lines.push(index + 1);
  });
  return lines;
}

const GLOB_TOKEN_RE = /[\w@.~/-]*[*?{[][\w@.~/*?{}[\]!()|,-]*/g;

/** Glob tokens in `source` that matched an old path but no longer match its new path (a rule table whose pattern the move silently outgrew). */
export function outgrownGlobs(source, moves) {
  const found = [];
  const dirs = [...new Set([...moves.keys()].map((path) => dirPrefix(posix.dirname(path))))];
  if (!dirs.some((dir) => source.includes(dir))) return found;
  for (const [token] of source.matchAll(GLOB_TOKEN_RE)) {
    if (!dirs.some((dir) => token.includes(dir))) continue;
    for (const [from, to] of moves) {
      let before;
      let after;
      try {
        before = posix.matchesGlob(from, token);
        after = posix.matchesGlob(to, token);
      } catch {
        break;
      }
      if (before && !after) found.push({ glob: token, path: from });
    }
  }
  return found;
}
