/** Preserve local object identities referenced by a broken worktree's Git
 * administration data. A HEAD ref alone cannot retain staged-only content or
 * detached reflog history through garbage collection.
 */
import { lstat, open, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { repoObservationEnv } from './repoBranchSnapshot.js';

const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const ZERO = /^0+$/;
const MAX_ROOTS = 1024;
const MAX_INDEX_OUTPUT = 32 * 1024 * 1024;
const MAX_ADMIN_TEXT = 16 * 1024 * 1024;
const readOptions = () => ({ ignoreExitCode: true, env: { ...repoObservationEnv(), GIT_NO_REPLACE_OBJECTS: '1' } });

async function readBuffer(path, { optional = false } = {}) {
  const info = await lstat(path).catch(error => error.code === 'ENOENT' && optional ? false : null);
  if (info === false) return Buffer.alloc(0);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > MAX_ADMIN_TEXT) return null;
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0)).catch(() => null);
  if (!file) return null;
  try {
    const before = await file.stat();
    if (!before.isFile() || before.dev !== info.dev || before.ino !== info.ino || before.size !== info.size) return null;
    const data = Buffer.alloc(before.size);
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    const after = await file.stat();
    return after.mtimeMs === before.mtimeMs && after.size === before.size ? data : null;
  } catch { return null; } finally { await file.close(); }
}

const readText = async (path, options) => (await readBuffer(path, options))?.toString('utf8') ?? null;

/** Index cache-tree IDs may name an uncommitted tree produced by write-tree.
 * Parse the bounded, checksum-verified index envelope; Git itself parses the
 * entries and resolve-undo records below. Unknown extensions stay held. */
export function indexCacheTrees(data, shaLength) {
  if (!Buffer.isBuffer(data) || ![40, 64].includes(shaLength) || data.length < 12 + shaLength / 2
    || data.subarray(0, 4).toString('ascii') !== 'DIRC') return null;
  const hashBytes = shaLength / 2;
  const end = data.length - hashBytes;
  const version = data.readUInt32BE(4);
  if (![2, 3, 4].includes(version) || !createHash(shaLength === 40 ? 'sha1' : 'sha256')
    .update(data.subarray(0, end)).digest().equals(data.subarray(end))) return null;
  const count = data.readUInt32BE(8);
  let offset = 12;
  let previousLength = 0;
  for (let entry = 0; entry < count; entry++) {
    const start = offset;
    offset += 40 + hashBytes;
    if (offset + 2 > end) return null;
    const flags = data.readUInt16BE(offset);
    offset += 2;
    if (flags & 0x4000) {
      if (version < 3) return null;
      offset += 2;
    }
    if (offset >= end) return null;
    let prefixLength = 0;
    if (version === 4) {
      let byte = data[offset++];
      let strip = byte & 0x7f;
      while (byte & 0x80) {
        if (offset >= end || strip > previousLength) return null;
        byte = data[offset++];
        strip = (strip + 1) * 128 + (byte & 0x7f);
      }
      if (strip > previousLength) return null;
      prefixLength = previousLength - strip;
    }
    const nul = data.indexOf(0, offset);
    if (nul < offset || nul >= end) return null;
    previousLength = prefixLength + nul - offset;
    offset = nul + 1;
    if (version < 4) offset = start + Math.ceil((offset - start) / 8) * 8;
    if (offset > end) return null;
  }
  const trees = [];
  // Standard Git optional extensions without extra stored object roots.
  // REUC object roots are read via ls-files --resolve-undo; UNTR contains
  // file-content cache hashes, not references requiring object retention.
  const supported = new Set(['TREE', 'REUC', 'UNTR', 'FSMN', 'EOIE', 'IEOT', 'sdir']);
  while (offset < end) {
    if (offset + 8 > end) return null;
    const signature = data.subarray(offset, offset + 4).toString('ascii');
    const size = data.readUInt32BE(offset + 4);
    offset += 8;
    if (!supported.has(signature) || offset + size > end) return null;
    const limit = offset + size;
    if (signature === 'TREE') {
      let pending = 1;
      while (offset < limit) {
        if (pending <= 0) return null;
        pending--;
        const nul = data.indexOf(0, offset);
        if (nul < offset || nul >= limit) return null;
        const newline = data.indexOf(10, nul + 1);
        if (newline < 0 || newline >= limit) return null;
        const match = /^(-1|[0-9]+) ([0-9]+)$/.exec(data.subarray(nul + 1, newline).toString('ascii'));
        if (!match || !Number.isSafeInteger(Number(match[2]))) return null;
        pending += Number(match[2]);
        if (!Number.isSafeInteger(pending)) return null;
        offset = newline + 1;
        if (match[1] !== '-1') {
          if (offset + hashBytes > limit) return null;
          const oid = data.subarray(offset, offset + hashBytes).toString('hex');
          if (ZERO.test(oid)) return null;
          trees.push(oid);
          offset += hashBytes;
        }
      }
      if (pending !== 0) return null;
    }
    offset = limit;
  }
  return trees;
}

/** Git emits mode, object and stage in an ASCII header, then a NUL-delimited
 * path. Names are never used as commands or read as filesystem paths. Gitlinks
 * are foreign repository object IDs (preserved by the index itself), not
 * objects in this superproject. Sparse directory mode names a local tree. */
function indexObjects(stdout, shaLength) {
  if (stdout === '') return [];
  if (!stdout.endsWith('\0')) return null;
  const objects = [];
  for (const line of stdout.slice(0, -1).split('\0')) {
    const match = /^(100644|100755|120000|160000|040000) ([a-f0-9]+) [0-3]\t/.exec(line);
    if (!match || match[2].length !== shaLength || ZERO.test(match[2])) return null;
    const [, mode, oid] = match;
    if (mode !== '160000') objects.push([oid, mode === '040000' ? 'tree' : 'blob']);
  }
  return objects;
}

function headTreeObjects(stdout, shaLength) {
  if (stdout === '') return new Map();
  if (!stdout.endsWith('\0')) return null;
  const objects = new Map();
  for (const line of stdout.slice(0, -1).split('\0')) {
    const match = /^\d+ (blob|tree|commit) ([a-f0-9]+)\t/.exec(line);
    if (!match || match[2].length !== shaLength) return null;
    objects.set(match[2], match[1]);
  }
  return objects;
}

/** Read every per-worktree reflog and direct per-worktree ref. Symbolic or
 * malformed refs are deliberately unsupported, and never silently omitted. */
async function readAdminRefs(dir, parse, add, depth = 0) {
  if (depth > 16) return false;
  const info = await lstat(dir).catch(error => error.code === 'ENOENT' && depth === 0 ? false : null);
  if (info === false) return true;
  if (!info?.isDirectory() || info.isSymbolicLink()) return false;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries || entries.length > 8192) return false;
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      if (!await readAdminRefs(path, parse, add, depth + 1)) return false;
    } else {
      if (!entry.isFile() || entry.isSymbolicLink()) return false;
      const data = await readText(path);
      const roots = data === null ? null : parse(data);
      if (!roots || !roots.every(root => add(root))) return false;
    }
  }
  return true;
}

const reflogRoots = (text, length) => {
  if (!text) return [];
  if (!text.endsWith('\n')) return null;
  const roots = [];
  for (const line of text.slice(0, -1).split('\n')) {
    const match = /^([a-f0-9]+) ([a-f0-9]+) /.exec(line);
    if (!match || match[1].length !== length || match[2].length !== length) return null;
    for (const oid of [match[1], match[2]]) if (!ZERO.test(oid)) roots.push(oid);
  }
  return roots;
};
const directRoots = (text, length) => {
  if (!text) return [];
  const rows = text.trim().split(/\r?\n/);
  return rows.every(oid => SHA.test(oid) && oid.length === length && !ZERO.test(oid)) ? rows : null;
};
const fetchRoots = (text, length) => !text ? [] : directRoots(text.trim().split(/\r?\n/).map(line => line.split('\t')[0]).join('\n'), length);

/** Install a local Git ref only when its existing value is absent or identical.
 * Blob/tree refs are valid in this non-head namespace and keep those objects
 * reachable through Git GC. A commit ref also keeps all its ancestors/trees. */
async function retainObject(repoPath, oid, expectedType, ref, baseHead = null) {
  const type = await execGit(['cat-file', '-t', oid], repoPath, readOptions()).catch(() => null);
  const actual = type?.stdout?.trim();
  if (type?.exitCode !== 0 || !['commit', 'tree', 'blob', 'tag'].includes(actual) || (expectedType && actual !== expectedType)) return false;
  if (baseHead && actual !== 'blob') {
    // Validate the part of this commit/tree graph not already protected by
    // the archived HEAD ref. Never fetch a promised/missing object.
    const graph = await execGit(['rev-list', '--objects', '--missing=error', '--no-object-names', oid, `^${baseHead}`],
      repoPath, { ...readOptions(), maxBuffer: MAX_INDEX_OUTPUT }).catch(() => null);
    if (graph?.exitCode !== 0 || graph.stderr) return false;
  }
  const existing = await execGit(['rev-parse', '--verify', ref], repoPath, readOptions()).catch(() => null);
  if (existing?.exitCode === 0) return existing.stdout.trim() === oid;
  const write = await execGit(['update-ref', ref, oid, '0'.repeat(oid.length)], repoPath, readOptions()).catch(() => null);
  return write?.exitCode === 0;
}

export const preservePrunableHead = async (repoPath, head) => {
  const ref = `refs/portos/recovered/${head}`;
  return await retainObject(repoPath, head, 'commit', ref) ? ref : null;
};

/** Pin all index entries (including conflict and resolve-undo stages) not
 * already contained in HEAD's tree, local ref/reflog roots, and supported
 * pseudorefs. Refuse operation state that has other object-bearing formats
 * (split index, rebase/sequencer/bisect). The caller compares the full admin
 * fingerprint again at the mutation boundary, covering later changes. */
export async function preservePrunableAdminObjects(repoPath, admin, head) {
  const length = head.length;
  if (!SHA.test(head)) return null;
  const roots = new Map();
  const add = (oid, type = null) => {
    if (!SHA.test(oid) || oid.length !== length || ZERO.test(oid)) return false;
    if (oid === head) return !type || type === 'commit';
    const earlier = roots.get(oid);
    if (earlier && type && earlier !== type) return false;
    roots.set(oid, earlier || type);
    return roots.size <= MAX_ROOTS;
  };
  // These state formats can contain more object references than the index
  // and standard reflogs. Never guess at them or silently discard their roots.
  for (const unsupported of ['index.lock', 'HEAD.lock', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START', 'shallow', 'packed-refs']) {
    if (!await lstat(join(admin, unsupported)).then(() => false, err => err.code === 'ENOENT')) return null;
  }
  const indexFile = await lstat(join(admin, 'index')).catch(() => null);
  if (!indexFile?.isFile() || indexFile.isSymbolicLink() || process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES) return null;
  const cacheTrees = indexCacheTrees(await readBuffer(join(admin, 'index')), length);
  if (!cacheTrees) return null;
  // Local refs cannot protect objects borrowed from another repository's GC.
  for (const name of ['alternates', 'http-alternates']) {
    if (!await lstat(join(admin, '..', '..', 'objects', 'info', name)).then(() => false, err => err.code === 'ENOENT')) return null;
  }
  const gitAdmin = [`--git-dir=${admin}`, `--work-tree=${repoPath}`];
  const read = (args, adminIndex = false) => { const options = readOptions(); if (adminIndex) options.env.GIT_INDEX_FILE = join(admin, 'index'); return execGit(args, repoPath, { ...options, maxBuffer: MAX_INDEX_OUTPUT }).catch(() => null); };
  const [split, index, undo, tree] = await Promise.all([
    read([...gitAdmin, 'rev-parse', '--shared-index-path'], true),
    read([...gitAdmin, 'ls-files', '--stage', '--sparse', '-z'], true),
    read([...gitAdmin, 'ls-files', '--resolve-undo', '-z'], true),
    read(['ls-tree', '-r', '-t', '--full-tree', '-z', head]),
  ]);
  if ([split, index, undo, tree].some(result => result?.exitCode !== 0 || result.stderr)
    || split.stdout.trim()) return null;
  const committed = headTreeObjects(tree.stdout, length);
  const entries = indexObjects(index.stdout, length);
  const resolveUndo = indexObjects(undo.stdout, length);
  if (!committed || !entries || !resolveUndo) return null;
  for (const [oid, type] of [...entries, ...resolveUndo, ...cacheTrees.map(oid => [oid, 'tree'])]) if (committed.get(oid) !== type && !add(oid, type)) return null;

  if (!await readAdminRefs(join(admin, 'logs'), text => reflogRoots(text, length), add)
    || !await readAdminRefs(join(admin, 'refs'), text => text.trim() ? directRoots(text, length) : null, add)) return null;
  for (const file of ['ORIG_HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'AUTO_MERGE', 'MERGE_AUTOSTASH', 'BISECT_HEAD', 'FETCH_HEAD']) {
    const text = await readText(join(admin, file), { optional: true });
    const objects = text === null ? null : (file === 'FETCH_HEAD' ? fetchRoots(text, length) : directRoots(text, length));
    if (!objects || !objects.every(oid => add(oid))) return null;
  }
  const refs = [];
  for (const [oid, type] of roots) {
    const ref = `refs/portos/recovery-objects/${oid}`;
    if (!await retainObject(repoPath, oid, type, ref, head)) return null;
    refs.push(ref);
  }
  return refs;
}
