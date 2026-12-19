/**
 * Plans, applies and verifies a module move: `git mv`, every specifier that names the module, repo-path strings in rule tables and docs, quoted
 * workspace-relative path strings in CI lists and configs, and a resolution check.
 *
 * `planModuleMoves` is read-only and returns the full result (new file contents, edit counts, leftovers) so `--dry-run` and a real run print the same summary;
 * `applyModuleMoves` performs it. Dirty-tree and destination refusals live in the plan.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { readWorktreeGit } from '../../lib/gitWorktree.js';
import { trackedFiles, workingTreeFiles } from '../../lib/trackedFiles.js';
import {
  companionMoves, HISTORICAL_RE, leftoverLines, MAX_TEXT_BYTES, outgrownGlobs, pathTextEdits, TEXT_FILE_RE, workspaceRelativeMoves, workspaceStringEdits,
} from './moduleMovePaths.js';
import {
  applyEdits, collectSpecifierSites, emitRawSpecifier, isRelativeSpecifier, JS_SOURCE_RE, rawTargetOf, reemitSpecifier, resolveSpecifier,
} from './moduleMoveSpecifiers.js';

const LOCATION_RELATIVE_RE = /\b__dirname\b|\b__filename\b|\bimport\.meta\.(?:dirname|filename)\b|\bfileURLToPath\(\s*import\.meta\.url/;
const posixPath = (path) => path.replaceAll('\\', '/');

/** Refuse a malformed request before anything is read or moved. */
function validateRequest(requested, trackedSet, root) {
  const moves = new Map();
  for (const [rawFrom, rawTo] of requested) {
    const from = posix.normalize(posixPath(rawFrom));
    const toPath = posixPath(rawTo);
    const to = posix.normalize(toPath.endsWith('/') ? posix.join(toPath, posix.basename(from)) : toPath);
    for (const path of [from, to]) {
      if (path.startsWith('../') || path.startsWith('/') || path === '..') throw new Error(`${path} is outside the repository`);
    }
    if (!trackedSet.has(from)) throw new Error(`${from} is not a tracked file`);
    if (!JS_SOURCE_RE.test(from) || !JS_SOURCE_RE.test(to)) throw new Error(`${from} -> ${to}: both ends must be .js, .jsx, .mjs or .cjs modules`);
    if (from === to) throw new Error(`${from} is already at its destination`);
    moves.set(from, to);
  }
  for (const [from, to] of moves) {
    if (trackedSet.has(to) || lstatSync(join(root, to), { throwIfNoEntry: false })) throw new Error(`destination ${to} already exists (moving ${from})`);
  }
  return moves;
}

/** Requested module moves plus their colocated companions, as one `Map(oldPath -> newPath)`. */
function expandMoves(requested, tracked, root) {
  const trackedSet = new Set(tracked);
  const main = validateRequest(requested, trackedSet, root);
  const all = new Map(main);
  for (const [from, to] of main) {
    for (const [companion, destination] of companionMoves(from, to, tracked)) {
      if (all.has(companion) && all.get(companion) !== destination) throw new Error(`${companion} is claimed by two moves`);
      if (trackedSet.has(destination) || existsSync(join(root, destination))) throw new Error(`destination ${destination} already exists (companion of ${from})`);
      all.set(companion, destination);
    }
  }
  const destinations = new Set(all.values());
  if (destinations.size !== all.size) throw new Error('two moves share a destination');
  return { all, main };
}

/** A regular file's text, or null for a symlink, a missing path or a file too large to scan. */
const readText = (root, path) => {
  const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
  return stat?.isFile() && stat.size <= MAX_TEXT_BYTES ? readFileSync(join(root, path), 'utf8') : null;
};

/** The basenames whose mention can make a file an importer of a moved module. */
function prefilterNeedles(moves) {
  const needles = new Set();
  for (const path of moves.keys()) {
    const stem = posix.basename(path).replace(/\.[^.]+$/, '');
    needles.add(stem === 'index' ? posix.basename(posix.dirname(path)) : stem);
  }
  return [...needles];
}

/** `collectSpecifierSites` that names the file a parse failure belongs to. */
function sitesOf(path, source) {
  try {
    return collectSpecifierSites(source);
  } catch (error) {
    throw new Error(`cannot parse ${path}: ${error.message}`);
  }
}

/** Specifier edits for one JS file, plus the per-site expectations the verification checks. */
function specifierEdits({ path, newPath, source, moves, trackedSet }) {
  const sites = sitesOf(path, source);
  const edits = [];
  const expected = [];
  for (const site of sites) {
    if (!isRelativeSpecifier(site.spec)) {
      expected.push(undefined);
      continue;
    }
    const target = resolveSpecifier(path, site.spec, trackedSet);
    if (target === null) {
      expected.push(null);
      if (newPath !== path) edits.push({ start: site.start, end: site.end, text: emitRawSpecifier(site.spec, rawTargetOf(path, site.spec), newPath), kind: site.kind });
      continue;
    }
    const newTarget = moves.get(target) ?? target;
    expected.push(newTarget);
    if (newTarget === target && newPath === path) continue;
    const text = reemitSpecifier({ spec: site.spec, oldFromRel: path, oldTarget: target, newFromRel: newPath, newTarget });
    if (text !== site.spec) edits.push({ start: site.start, end: site.end, text, kind: site.kind });
  }
  return { edits, expected };
}

/**
 * Resolve every relative specifier of each `{ path, source, expected }` file against `known`. A site is dangling when it names no file in `known` or,
 * with an expectation, a different file than expected (`null` marks a specifier that was already dangling before the move). Returns the dangling sites.
 */
export function verifySpecifiers(files, known) {
  const dangling = [];
  let checked = 0;
  for (const { path, source, expected } of files) {
    sitesOf(path, source).forEach((site, index) => {
      if (!isRelativeSpecifier(site.spec) || expected?.[index] === null) return;
      checked += 1;
      const target = resolveSpecifier(path, site.spec, known);
      const want = expected?.[index];
      if (target === null || (want !== undefined && target !== want)) dangling.push({ file: path, specifier: site.spec, kind: site.kind, resolved: target, expected: want ?? null });
    });
  }
  return { checked, dangling };
}

const countBy = (items, key) => items.reduce((counts, item) => counts.set(item[key], (counts.get(item[key]) ?? 0) + 1), new Map());
const changedLines = (source, edits) => new Set(edits.map((edit) => source.slice(0, edit.start).split('\n').length)).size;

/** Files git reports with unstaged working-tree changes. */
const unstagedPaths = (root) => new Set(readWorktreeGit(root, ['diff', '--name-only', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean));

/**
 * Plan moving `requested` (`[[from, to], ...]`, repo-relative) in the repository at `root`. Throws on a refusal: an unknown source, an existing
 * destination, or unstaged changes in a file the move would rewrite. Reads only; nothing is moved or written.
 */
export function planModuleMoves({ root, requested }) {
  const tracked = trackedFiles(root).map(posixPath);
  const trackedSet = new Set(tracked);
  const { all: moves, main } = expandMoves(requested, tracked, root);
  const needles = prefilterNeedles(moves);
  const parseEverything = [...moves.keys()].some((path) => /(?:^|\/)index\.[^/]+$/.test(path));
  const oldPaths = [...moves.keys()];
  const basenames = oldPaths.map((path) => posix.basename(path));
  const workspacePaths = workspaceRelativeMoves(moves, tracked);
  const changes = [];
  const review = { leftovers: [], outgrownGlobs: [], locationRelative: [] };

  for (const path of tracked) {
    const newPath = moves.get(path) ?? path;
    if (!TEXT_FILE_RE.test(path)) {
      if (moves.has(path)) changes.push({ path, newPath, source: '', edits: [], updated: '' });
      continue;
    }
    const source = readText(root, path);
    if (source === null) continue;
    let edits = [];
    let expected;
    if (JS_SOURCE_RE.test(path) && (moves.has(path) || parseEverything || needles.some((needle) => source.includes(needle)))) {
      ({ edits, expected } = specifierEdits({ path, newPath, source, moves, trackedSet }));
    }
    const mentionsMoved = basenames.some((name) => source.includes(name));
    if (mentionsMoved && !HISTORICAL_RE.test(path)) {
      const covered = (edit) => edits.some((other) => edit.start < other.end && other.start < edit.end);
      for (const edit of [...pathTextEdits(source, newPath, moves), ...workspaceStringEdits(source, newPath, workspacePaths.rewrite)]) {
        if (!covered(edit)) edits.push(edit);
      }
    }
    const updated = applyEdits(source, edits);
    if (edits.length > 0 || moves.has(path)) changes.push({ path, newPath, source, edits, expected, updated });
    collectReview({ review, path, newPath, source, updated, moves, oldPaths, workspaceMentions: workspacePaths.mentions, mentionsMoved });
  }

  const dirty = unstagedPaths(root);
  const blocked = changes.filter((change) => change.edits.length > 0 && dirty.has(change.path)).map((change) => change.path);
  if (blocked.length > 0) throw new Error(`unstaged changes in files the move would rewrite (stage or stash them first): ${blocked.join(', ')}`);

  const known = new Set([...tracked.filter((path) => !moves.has(path)), ...moves.values()]);
  const verification = verifySpecifiers(
    changes.filter((change) => change.expected !== undefined).map((change) => ({ path: change.newPath, source: change.updated, expected: change.expected })),
    known,
  );
  return { root, requested: main, moves, changes, verification, review };
}

/** What a human must judge after the rewrite: surviving spellings of an old path, outgrown globs and location-relative runtime paths. */
function collectReview({ review, path, newPath, source, updated, moves, oldPaths, workspaceMentions, mentionsMoved }) {
  if (mentionsMoved) {
    const lines = leftoverLines(updated, oldPaths, workspaceMentions);
    if (lines.length > 0) review.leftovers.push({ file: newPath, lines });
  }
  for (const { glob, path: matched } of outgrownGlobs(updated, moves)) {
    if (!review.outgrownGlobs.some((seen) => seen.file === path && seen.glob === glob)) review.outgrownGlobs.push({ file: path, glob, path: matched });
  }
  if (moves.has(path) && JS_SOURCE_RE.test(path) && LOCATION_RELATIVE_RE.test(source)) review.locationRelative.push(newPath);
}

/** Counts for the summary: specifier rewrites by kind and path-string rewrites by file family. */
export function summarizePlan(plan) {
  const edits = plan.changes.flatMap((change) => change.edits.map((edit) => ({ ...edit, file: change.path })));
  const specifierEdits = edits.filter((edit) => edit.kind !== 'path' && edit.kind !== 'link');
  const pathEdits = edits.filter((edit) => edit.kind === 'path' || edit.kind === 'link');
  return {
    moved: [...plan.moves],
    specifiersByKind: [...countBy(specifierEdits, 'kind')].sort(([a], [b]) => a.localeCompare(b)),
    specifierCount: specifierEdits.length,
    pathCount: pathEdits.length,
    pathFiles: new Set(pathEdits.map((edit) => edit.file)).size,
    diffStat: plan.changes.map((change) => ({
      file: change.newPath === change.path ? change.path : `${change.path} -> ${change.newPath}`,
      lines: changedLines(change.source, change.edits),
    })),
  };
}

/** Perform a plan: `git mv` every module and companion, then write the rewritten contents. */
export function applyModuleMoves(plan) {
  const { root, moves } = plan;
  for (const [from, to] of moves) {
    mkdirSync(join(root, posix.dirname(to)), { recursive: true });
    readWorktreeGit(root, ['mv', '--', from, to], { encoding: 'utf8', stdio: 'pipe' });
  }
  for (const change of plan.changes) {
    if (change.updated !== change.source) writeFileSync(join(root, change.newPath), change.updated);
  }
  const known = new Set(workingTreeFiles(root).map(posixPath));
  const files = plan.changes.filter((change) => change.expected !== undefined)
    .map((change) => ({ path: change.newPath, source: readFileSync(join(root, change.newPath), 'utf8'), expected: change.expected }));
  return verifySpecifiers(files, known);
}
