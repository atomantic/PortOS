/** Hash memo inputs and enumerate repository trees and named files with per-analysis caches. */

import { createHash } from 'node:crypto';
import { DIRECTORY_INPUT_LIMIT, IGNORED_INPUT_PREFIXES, RECORD_DIGEST_LENGTH, SKIP_TREE_DIRS } from './constants.js';

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export const outsideRepository = (rel) => rel.startsWith('../') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel);
export const ignoredInput = (rel) => IGNORED_INPUT_PREFIXES.some((prefix) => rel === prefix.slice(0, -1) || rel.startsWith(prefix));
export const localState = (target) => target === 'data' || target.startsWith('data/');
export const underGit = (rel) => rel === '.git' || rel.startsWith('.git/');

export function fileHash(a, rel) {
  if (a.hashes.has(rel)) return a.hashes.get(rel);
  const bytes = a.fs.read(rel);
  const digest = bytes === null ? null : sha256(bytes);
  a.hashes.set(rel, digest);
  return digest;
}

/** The truncated content digest a v2 memo record stores per loaded module; null for a missing file. */
export const moduleDigest = (a, rel) => fileHash(a, rel)?.slice(0, RECORD_DIGEST_LENGTH) ?? null;

// ---------------------------------------------------------------------------
// Trees: directory inputs, from a walk or the repository listing.
// ---------------------------------------------------------------------------

/**
 * Sorted files under `dirRel`, or null when the collected set exceeds the
 * limit. `nameRe` keeps only direct children whose basename matches; other
 * names are not counted, so a directory past the limit can still contribute
 * a small explicit set (the Python requirement pins under `scripts/`).
 */
export function tree(a, dirRel, nameRe = null) {
  const cacheKey = nameRe ? `${dirRel}\0${nameRe.source}\0${nameRe.flags}` : dirRel;
  if (a.trees.has(cacheKey)) return a.trees.get(cacheKey);
  const files = [];
  const walk = (dir) => {
    for (const name of a.fs.list(dir).sort()) {
      if (SKIP_TREE_DIRS.has(name) || (dir === '' && name === 'data')) continue;
      const rel = dir === '' ? name : `${dir}/${name}`;
      const kind = a.fs.kind(rel);
      if (kind === 'dir') {
        if (!nameRe) walk(rel);
      } else if (kind === 'file' && (!nameRe || nameRe.test(name))) files.push(rel);
      if (files.length > DIRECTORY_INPUT_LIMIT) throw new RangeError('tree too large');
    }
  };
  let result = files;
  try { walk(dirRel); } catch (error) { if (!(error instanceof RangeError)) throw error; result = null; }
  a.trees.set(cacheKey, result);
  return result;
}

/**
 * The files of a directory past the limit, from the repository listing
 * instead of a walk. Null (the caller fails closed) when there is no
 * listing; for a directory the listing has no file in (an ignored tree:
 * installs, build output, machine-local state); and for one holding an
 * entry the listing does not enumerate (a submodule or nested repository
 * is a single entry whatever it contains).
 *
 * The listing includes untracked files a commit would pick up, so a new
 * source file moves the key before it is ever staged. A listed path that
 * is gone from the working tree is left out, which changes the set.
 * Git-ignored files are outside the key here, as `.env` files and installs
 * are outside every key.
 */
export function listedTree(a, dirRel) {
  if (!a.listFiles) return null;
  if (a.listedTrees.has(dirRel)) return a.listedTrees.get(dirRel);
  if (a.listing === undefined) {
    const all = a.listFiles();
    a.listing = Array.isArray(all) ? [...new Set(all.map((rel) => rel.replace(/\/+$/, '')))].sort() : null;
  }
  let files = null;
  if (a.listing !== null) {
    const prefix = `${dirRel}/`;
    files = [];
    for (const rel of a.listing) {
      if (!rel.startsWith(prefix)) continue;
      const kind = a.fs.kind(rel);
      if (kind === 'dir') { files = null; break; }
      if (kind === 'file') files.push(rel);
    }
    if (files !== null && files.length === 0) files = null;
  }
  a.listedTrees.set(dirRel, files);
  return files;
}

/**
 * The files a data tree starts from: a walk under the limit, the listing
 * past it. Never the repository root, which stays "the tree" and belongs
 * to the always-run scanners.
 */
export const dataTreeFiles = (a, dirRel) => (dirRel === '' ? null : tree(a, dirRel) ?? listedTree(a, dirRel));

/** Every file named `name` anywhere in the repository (one cached walk, same skips as `tree`). */
export function filesNamed(a, name) {
  if (!a.byName) {
    const byName = new Map();
    const walk = (dir) => {
      for (const entry of a.fs.list(dir)) {
        if (SKIP_TREE_DIRS.has(entry) || (dir === '' && entry === 'data')) continue;
        const rel = dir === '' ? entry : `${dir}/${entry}`;
        const kind = a.fs.kind(rel);
        if (kind === 'dir') walk(rel);
        else if (kind === 'file') byName.set(entry, [...(byName.get(entry) ?? []), rel]);
      }
    };
    a.byName = byName;
    walk('');
  }
  return (a.byName.get(name) ?? []).sort();
}
