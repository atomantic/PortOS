/**
 * Obsidian Notes Service
 *
 * Reads/writes Obsidian vaults from configured directories (typically iCloud).
 * Parses markdown, extracts wikilinks, tags, and frontmatter.
 * Notes stay in their original vault directories — PortOS indexes but doesn't copy.
 */

import { homedir } from 'os';
import { readdir, stat, realpath } from 'fs/promises';
import { join, relative, resolve, basename, dirname, extname, isAbsolute, posix, sep } from 'path';
import { v4 as uuidv4 } from '../lib/uuid.js';
import { atomicWrite, ensureDir, readJSONFile, pathExists, PATHS, writeFileGuarded, unlinkGuarded } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { ICLOUD_NOT_MATERIALIZED, isSuspectedDataless, materializeAndWait, readIfMaterialized } from '../lib/icloudFile.js';
import { escapeRegExp } from '../lib/textUtils.js';
import { notePathSchema } from '../lib/notesValidation.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { macosAccessDenied } from '../lib/fullDiskAccess.js';
import { createWikilinkResolver, noteLinkNames } from '../lib/notes/wikilinkResolver.js';

const VAULTS_FILE = join(PATHS.brain, 'obsidian-vaults.json');
const queueVaultWrite = createFileWriteQueue();
const vaultSearchIndex = new Map();
const VAULT_SEARCH_TTL_MS = 30_000;

export const DEFAULT_ICLOUD_OBSIDIAN = join(
  homedir(),
  'Library/Mobile Documents/iCloud~md~obsidian/Documents'
);

// The Notes API accepts slash-separated vault paths on every platform.
const relativeNotePath = (root, path) => relative(root, path).split(sep).join('/');
const noteFolderOf = path => {
  const folder = posix.dirname(path);
  return folder === '.' ? '' : folder;
};

const SKIP_DIRS = new Set(['.obsidian', '.trash', 'node_modules', '.git']);

// =============================================================================
// VAULT CONFIGURATION
// =============================================================================

export async function getVaults() {
  await ensureDir(PATHS.brain);
  const data = await readJSONFile(VAULTS_FILE, { vaults: [] }, { strict: true });
  return data.vaults || [];
}

async function saveVaults(vaults) {
  await ensureDir(PATHS.brain);
  await atomicWrite(VAULTS_FILE, { vaults });
}

export async function addVault({ name, path }) {
  return queueVaultWrite(async () => {
    const vaults = await getVaults();

    if (!await pathExists(path)) {
      return { error: 'PATH_NOT_FOUND', message: `Directory not found: ${path}` };
    }

    if (vaults.some(v => v.path === path)) {
      return { error: 'DUPLICATE_PATH', message: 'A vault with this path already exists' };
    }

    const vault = {
      id: uuidv4(),
      name: name || basename(path),
      path,
      addedAt: new Date().toISOString()
    };

    vaults.push(vault);
    await saveVaults(vaults);
    console.log(`📓 Added Obsidian vault: ${vault.id}`);
    return vault;
  });
}

// Resolve `notePath` against `vault.path` and confirm the result is still
// contained within the vault after symlinks are followed. Returns the
// containable full path or null if the path escapes (including via symlinks,
// prefix-match tricks like `/vault-evil`, or absolute/UNC inputs). When the
// target doesn't exist yet (createNote), realpath the parent directory so a
// new file path can still be validated.
async function resolveVaultPath(vault, notePath) {
  const rootResolved = resolve(vault.path);
  const rootReal = await realpath(rootResolved).catch(() => rootResolved);
  const fullPath = resolve(join(vault.path, notePath));
  const real = await realpath(fullPath).catch(async () => {
    // Non-existent target: realpath the parent (which MUST already exist
    // for the path to be meaningful) and re-append the basename.
    const parentReal = await realpath(dirname(fullPath)).catch(() => null);
    return parentReal === null ? fullPath : join(parentReal, basename(fullPath));
  });
  const rel = relative(rootReal, real);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return real;
  return null;
}

// A lexical-only containment check (`resolve`/`relative`, no `realpathSync`),
// so a plainly out-of-vault path can be rejected BEFORE any directory is
// created for it. `resolveVaultPath` above still runs afterward for the
// symlink-aware check once the parent is known to exist.
function isWithinVaultLexically(vault, notePath) {
  const rootResolved = resolve(vault.path);
  const fullPath = resolve(join(vault.path, notePath));
  const rel = relative(rootResolved, fullPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

// Create `dirPath` (a directory under the vault) one path segment at a time,
// refusing to create anything through an EXISTING symlink that resolves
// outside the vault. A single recursive `ensureDir(dirPath)` call would hand
// the whole string to one mkdir syscall, which the OS resolves following any
// mid-path symlink — so a vault containing a legitimate symlinked folder that
// happens to point outside the vault could otherwise have host directories
// planted through it before `resolveVaultPath`'s realpath check ever runs.
// Returns false (creating nothing further) the moment a segment escapes.
async function ensureVaultDir(vault, dirPath) {
  const rootResolved = resolve(vault.path);
  const rootReal = await realpath(rootResolved).catch(() => rootResolved);
  const relDir = relative(rootResolved, resolve(dirPath));
  if (relDir === '') return true; // the vault root itself always exists
  if (relDir.startsWith('..') || isAbsolute(relDir)) return false;

  let current = rootResolved;
  for (const segment of relDir.split(/[\\/]+/).filter(Boolean)) {
    current = join(current, segment);
    if (await pathExists(current)) {
      const real = await realpath(current).catch(() => current);
      const rel = relative(rootReal, real);
      if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) return false;
    } else {
      await ensureDir(current);
    }
  }
  return true;
}

export async function getVaultById(id) {
  const vaults = await getVaults();
  return vaults.find(v => v.id === id) || null;
}

export async function detectVaults(baseDir = DEFAULT_ICLOUD_OBSIDIAN) {
  const entries = await readdir(baseDir, { withFileTypes: true }).catch(async cause => {
    if (cause?.code === 'ENOENT') return [];
    throw (await macosAccessDenied(cause)) ?? cause;
  });
  const detected = [];
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      const vaultPath = join(baseDir, entry.name);
      if (await pathExists(join(vaultPath, '.obsidian'))) {
        detected.push({ name: entry.name, path: vaultPath });
      }
    }
  }
  return detected;
}

// =============================================================================
// NOTE SCANNING & READING
// =============================================================================

// The default Obsidian vault location is an iCloud ubiquity container
// (DEFAULT_ICLOUD_OBSIDIAN above), so every note read here can hit a file macOS
// has evicted to the cloud. A plain `readFile` on an evicted file BLOCKS
// forever in the kernel and strands a libuv threadpool thread — and a vault
// walk fires one read per note, so a single evicted vault can exhaust the whole
// pool and take the server's filesystem access (including the UI bundle) down
// with it. See server/lib/icloudFile.js.
//
// Returns `null` for an evicted note so each caller can skip it and degrade to
// partial results, rather than failing the whole scan/search. Every other error
// still propagates unchanged.
async function readNoteContent(fullPath, skipped, readOptions = {}) {
  return readIfMaterialized(fullPath, { label: 'Obsidian note', ...readOptions }).catch((err) => {
    if (err.code === ICLOUD_NOT_MATERIALIZED) {
      console.log('☁️ Obsidian note evicted from local storage; skipping');
      if (skipped) skipped.count += 1;
      return null;
    }
    throw err;
  });
}

// A vault-wide reader that silently drops evicted notes would report "no results"
// for a query whose answer is sitting in an un-downloaded note — the exact
// absent-vs-unavailable collapse the project forbids. Each public reader below
// therefore carries its own tally and reports `skippedUnavailable` alongside its
// results, so the UI can say "N notes not downloaded yet" instead of "none".
const newSkipTally = () => ({ count: 0 });

/**
 * Scan a vault for markdown files. Reads only frontmatter (not full content)
 * for performance. Full content is loaded on individual note reads.
 */
export async function scanVault(vaultId, { folder } = {}) {
  const vault = await getVaultById(vaultId);
  if (!vault) return { error: 'VAULT_NOT_FOUND' };
  if (!await pathExists(vault.path)) return { error: 'PATH_NOT_FOUND' };

  const notes = [];
  const skipped = newSkipTally();
  await walkDir(vault.path, vault.path, notes, folder, skipped);

  notes.sort((a, b) => new Date(b.modifiedAt) - new Date(a.modifiedAt));
  return { vault, notes, total: notes.length, skippedUnavailable: skipped.count };
}

/**
 * Light scan: reads only file stats and first ~1KB for frontmatter/tags.
 * Skips full content parsing for performance on large vaults.
 */
const METADATA_WINDOW = 2048;

// Files and directories can disappear or become unreadable during a vault walk.
function skipUnreadableSearchPath(reason, skipped, fallback) {
  skipped.failedRead ??= { reason };
  return fallback;
}

async function walkDir(rootPath, currentPath, results, folderFilter, skipped, searchMetadata = false) {
  const entries = await readdir(currentPath, { withFileTypes: true }).catch((error) => {
    if (searchMetadata && currentPath !== rootPath) return skipUnreadableSearchPath(error, skipped, []);
    throw error;
  });

  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(currentPath, entry.name);

    if (entry.isDirectory()) {
      await walkDir(rootPath, fullPath, results, folderFilter, skipped, searchMetadata);
    } else if (entry.isFile() && extname(entry.name) === '.md') {
      const relativePath = relativeNotePath(rootPath, fullPath);
      const noteFolder = noteFolderOf(relativePath);

      if (searchMetadata) {
        const path = relativePath;
        if (!notePathSchema.safeParse({ path }).success) continue;
        const content = await readIfMaterialized(fullPath, { label: 'Obsidian note' })
          .catch((error) => skipUnreadableSearchPath(error, skipped, null));
        if (content === null) continue;
        const { frontmatter, body } = splitNoteFrontmatter(content);
        const name = basename(entry.name, '.md');
        results.push({
          path,
          title: typeof frontmatter?.title === 'string' && frontmatter.title.trim() ? frontmatter.title : name,
          folder: noteFolder,
          headings: getNoteHeadings(body)
        });
        continue;
      }

      // Apply folder filter early to skip unnecessary reads
      if (folderFilter && noteFolder !== folderFilter && !noteFolder.startsWith(folderFilter + '/')) {
        continue;
      }

      const stats = await stat(fullPath);

      // Read only first 2KB for frontmatter + inline tags (skip full content)
      // 4 bytes/code unit upper bound, so the decoded slice matches a full read.
      const fd = await readNoteContent(fullPath, skipped, { prefixBytes: METADATA_WINDOW * 4 });
      if (fd === null) continue;
      const header = fd.length > METADATA_WINDOW ? fd.slice(0, METADATA_WINDOW) : fd;
      const { frontmatter, tags } = parseNoteMetadata(header);

      results.push({
        path: relativePath,
        name: basename(entry.name, '.md'),
        folder: noteFolder,
        size: stats.size,
        createdAt: stats.birthtime.toISOString(),
        modifiedAt: stats.mtime.toISOString(),
        tags,
        ...noteLinkNames(frontmatter),
        hasFrontmatter: !!frontmatter
      });
    }
  }
}

export async function getNote(vaultId, notePath, { includeBacklinks = true } = {}) {
  const vault = await getVaultById(vaultId);
  if (!vault) return { error: 'VAULT_NOT_FOUND' };

  const fullPath = await resolveVaultPath(vault, notePath);
  if (!fullPath) {
    return { error: 'INVALID_PATH', message: 'Path traversal not allowed' };
  }
  if (extname(fullPath) !== '.md') {
    return { error: 'INVALID_PATH', message: 'Only .md notes can be read' };
  }
  if (!await pathExists(fullPath)) return { error: 'NOTE_NOT_FOUND' };

  const content = await readNoteContent(fullPath);
  // Evicted, not missing — a distinct code so the UI can say "iCloud hasn't
  // downloaded this note yet" instead of claiming it doesn't exist. The read was
  // never issued, and a background `brctl download` is already in flight.
  if (content === null) {
    return { error: 'NOTE_EVICTED', message: 'This note is stored in iCloud and has not been downloaded to this Mac yet. A download was requested — try again shortly.' };
  }
  const stats = await stat(fullPath);
  const { frontmatter, tags, wikilinks } = parseNoteMetadata(content);

  const noteName = basename(notePath, '.md');
  const backlinks = includeBacklinks ? await findBacklinks(vault.path, notePath) : [];

  return {
    path: notePath,
    name: noteName,
    content,
    frontmatter,
    tags,
    wikilinks,
    backlinks,
    size: stats.size,
    createdAt: stats.birthtime.toISOString(),
    modifiedAt: stats.mtime.toISOString()
  };
}

/**
 * Overwrite an existing note.
 *
 * @param {string} vaultId
 * @param {string} notePath - vault-relative path.
 * @param {string} content
 * @param {object} [options]
 * @param {boolean} [options.force=false] - Bypass the iCloud dataless screen and
 *   issue the write regardless. **Only ever set from a deliberate user action**
 *   (see the escape-hatch note below); background mirrors must leave it off.
 */
export async function updateNote(vaultId, notePath, content, { force = false } = {}) {
  const vault = await getVaultById(vaultId);
  if (!vault) return { error: 'VAULT_NOT_FOUND' };

  const fullPath = await resolveVaultPath(vault, notePath);
  if (!fullPath) return { error: 'INVALID_PATH' };
  if (extname(fullPath) !== '.md') return { error: 'INVALID_PATH' };
  if (!await pathExists(fullPath)) return { error: 'NOTE_NOT_FOUND' };

  // Overwriting an EVICTED note would block exactly like reading one — measured,
  // not assumed: `writeFile`'s O_TRUNC does NOT skip materialization (822ms
  // dataless vs 1ms materialized for the same call; see the syscall table in
  // server/lib/icloudFile.js). Discarding every byte first is intuitively enough
  // to make the download pointless, and the kernel disagrees.
  //
  // This matters beyond "a user clicked save": updateNote is reached from
  // BACKGROUND mirrors via upsertNote — YouTube ingest — so a wedged iCloud
  // could strand libuv threadpool slots with no user in the loop, which is the
  // whole-UI outage #3704 fixed on the read side.
  //
  // A write must not silently skip, so unlike the read paths this materializes
  // and WAITS (bounded, in a child process — cancellable, which the kernel write
  // is not) rather than fire-and-forget. brctl exit 0 only means the download was
  // accepted, so re-screen before trusting it and refuse if it's still dataless.
  //
  // ## The escape hatch (#3717)
  //
  // The screen infers "dataless" from `size > 0 && blocks === 0`, which also
  // matches a genuinely-local sparse or `decmpfs`-compressed file. On a read that
  // false positive self-limits; on this write path it was PERMANENT — `brctl`
  // exits 0 with nothing to fetch, the re-screen still says dataless, and the
  // note could never be saved again from the UI. `force` restores the user's
  // agency. It re-admits exactly one blocking write, which is what this guard
  // exists to prevent — so it must only ever arrive from an explicit click, never
  // as a retry default, and never from `upsertNote`'s background mirrors.
  if (force) {
    console.warn(`⚠️ force-save bypassing the iCloud dataless screen for vault ${vaultId}`);
  } else if (await isSuspectedDataless(fullPath)) {
    // Snapshot before/after so the refusal can say something TRUE about retrying.
    // This does NOT gate the server's own write decision — that stays the
    // re-screen below — but it IS the client's sole arming signal for the
    // force-save override (see `throwOnError` in server/routes/notes.js), so
    // loosening how `stalled` is computed widens the bypass. The re-screen is
    // already the strictest form of "did it actually materialize" —
    // `blocks` moving off zero IS the completion signal, so gating the write on
    // `mtime` too would only let a still-dataless file through when a metadata
    // sync touched it (#3717 option 1, taken for the message and rejected for the
    // guard).
    const before = await stat(fullPath).catch(() => null);
    const materialized = await materializeAndWait(fullPath, { label: 'Obsidian note' });
    if (await isSuspectedDataless(fullPath)) {
      const after = await stat(fullPath).catch(() => null);
      // Unknown (a stat failed) counts as "moved": never claim a download is
      // hopeless on evidence we don't have.
      const moved = !before || !after
        || before.blocks !== after.blocks
        || before.mtimeMs !== after.mtimeMs;
      // "brctl succeeded AND nothing changed" is the signature of a download with
      // nothing to fetch. A `false` here means the heal did NOT succeed (timed out
      // against a wedged iCloud, exited non-zero, `brctl` missing, or a non-iCloud
      // File Provider path brctl can't speak to), and every one of those also
      // leaves blocks/mtime untouched. Reporting those as stalled would arm the
      // force-save override on a genuinely evicted note and hand the user the
      // uninterruptible write this guard exists to prevent — so they stay retryable.
      //
      // This narrows the false-positive window; it does not close it. `brctl` can
      // exit 0 while a real download is still in flight (see the return contract
      // on `materializeAndWait`), so a note whose bytes land after this check
      // still reports stalled once. That is why `stalled` only ever *offers* the
      // override — after a second round, behind a click that names the risk — and
      // never bypasses anything on its own.
      const stalled = materialized && !moved;
      return {
        error: 'NOTE_EVICTED',
        stalled,
        message: stalled
          ? 'This note looks offloaded to iCloud, but asking iCloud to download it changed nothing, so waiting will not help. If the note really is on this Mac, save it again and choose "Save anyway".'
          : 'This note is stored in iCloud and has not been downloaded to this Mac yet. A download was requested — try again shortly.'
      };
    }
  }

  await writeFileGuarded(fullPath, content, 'utf-8');
  vaultSearchIndex.delete(vault.id);
  console.log(`📓 Updated note in vault ${vault.id}`);
  return await getNote(vaultId, notePath, { includeBacklinks: false });
}

export async function createNote(vaultId, notePath, content = '') {
  const vault = await getVaultById(vaultId);
  if (!vault) return { error: 'VAULT_NOT_FOUND' };

  if (!notePath.endsWith('.md')) notePath += '.md';

  // Reject an out-of-vault path lexically BEFORE creating any directories —
  // a rejected path must never leave directories behind on disk (#9007).
  if (!isWithinVaultLexically(vault, notePath)) return { error: 'INVALID_PATH' };

  // For a new file the target doesn't exist yet — resolveVaultPath realpaths
  // the parent directory (which must exist) to still catch symlink escapes.
  // ensureVaultDir creates it segment-by-segment so an existing symlink
  // escape is refused before anything is created through it (#9007).
  const dirOk = await ensureVaultDir(vault, dirname(join(vault.path, notePath)));
  if (!dirOk) return { error: 'INVALID_PATH' };
  const fullPath = await resolveVaultPath(vault, notePath);
  if (!fullPath) return { error: 'INVALID_PATH' };
  // Exclusive creation preserves the first file if another request or vault
  // client creates the same path between validation and this write. An iCloud
  // placeholder already occupies its path, so this needs no dataless screen.
  try {
    await writeFileGuarded(fullPath, content, { encoding: 'utf-8', flag: 'wx', flush: true });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { error: 'NOTE_EXISTS', message: 'A note with this name already exists' };
  }
  vaultSearchIndex.delete(vault.id);
  console.log(`📓 Created note in vault ${vault.id}`);
  return await getNote(vaultId, notePath, { includeBacklinks: false });
}

/**
 * Write a note whether or not it already exists.
 *
 * `createNote` refuses an existing file and `updateNote` refuses a missing one,
 * so every mirror-a-record-into-the-vault caller has to try one and fall back to
 * the other. That ordering rule is a property of THIS adapter, not of any
 * caller, so it lives here — the YouTube-ingest transcript mirror goes through
 * this. It replaces the whole file; use `editNote` for a note the user also
 * writes in.
 *
 * CREATE first, then update on `NOTE_EXISTS` — not the other way round. Only
 * `createNote` ensures the note's parent folder, and `resolveVaultPath` cannot
 * containment-check a path whose parent does not exist yet: it falls back to the
 * un-realpath'd path, which fails the check against the realpath'd vault root
 * whenever the vault is reached through a symlink (`/var` → `/private/var` on
 * macOS, and any vault the user reaches via a symlinked home or mount). Trying
 * `updateNote` first therefore reports `INVALID_PATH` — not `NOTE_NOT_FOUND` —
 * for the very first note written into a new subfolder, and a caller keyed on
 * `NOTE_NOT_FOUND` silently mirrors nothing. Creating first sidesteps it: the
 * folder is ensured before the path is resolved, and by the time `updateNote`
 * runs the parent provably exists.
 *
 * Also swallows the "vault configured but its folder is gone" case (an unplugged
 * external drive, an iCloud container not yet materialized) as a no-op rather
 * than an error: a mirror is best-effort by nature, and the record it mirrors is
 * already stored in PortOS.
 *
 * @returns {Promise<string|null>} the note path on success, null when the write
 *   was skipped or the adapter reported an error.
 */
export async function upsertNote(vaultId, notePath, content) {
  const vault = await getVaultById(vaultId);
  if (!vault || !await pathExists(vault.path)) return null;

  const created = await createNote(vaultId, notePath, content);
  if (!created?.error) return notePath;
  if (created.error !== 'NOTE_EXISTS') return null;

  const updated = await updateNote(vaultId, notePath, content);
  return updated?.error ? null : notePath;
}

/**
 * Change a note that also holds text PortOS did not write.
 *
 * `edit` gets the current text, or null when there is no note. It returns the new
 * text, or null to delete the note; returning the current text leaves the file
 * alone. A note that exists but cannot be read (evicted by iCloud or any other
 * error) is never written or deleted. Callers serialize edits of one path.
 *
 * @returns {Promise<boolean>} false when the edit was skipped.
 */
export async function editNote(vaultId, notePath, edit) {
  const vault = await getVaultById(vaultId);
  if (!vault || !await pathExists(vault.path) || !isWithinVaultLexically(vault, notePath)) return false;

  // Only ENOENT means "no note": any other stat failure is a note we cannot see.
  const missing = await stat(join(vault.path, notePath)).then(() => false, (err) => {
    if (err.code === 'ENOENT') return true;
    throw err;
  });
  if (missing) {
    const content = edit(null);
    // createNote is exclusive, so a note that appears meanwhile is not replaced.
    return content === null || !(await createNote(vaultId, notePath, content)).error;
  }

  const fullPath = await resolveVaultPath(vault, notePath);
  if (!fullPath || extname(fullPath) !== '.md') return false;
  const current = await readIfMaterialized(fullPath, { label: 'Obsidian note' }).catch((err) => {
    console.log(`📓 Obsidian note left as is, not readable (${err.code})`);
    return null;
  });
  if (current === null) return false;

  const next = edit(current);
  if (next === current) return true;
  if (next === null) return (await deleteNote(vaultId, notePath)) === true;
  // The note can hold the user's only copy of their text: never truncate it in place.
  await atomicWrite(fullPath, next);
  vaultSearchIndex.delete(vault.id);
  console.log(`📓 Updated note in vault ${vault.id}`);
  return true;
}

export async function deleteNote(vaultId, notePath) {
  const vault = await getVaultById(vaultId);
  if (!vault) return { error: 'VAULT_NOT_FOUND' };

  const fullPath = await resolveVaultPath(vault, notePath);
  if (!fullPath) return { error: 'INVALID_PATH' };
  if (extname(fullPath) !== '.md') return { error: 'INVALID_PATH' };
  if (!await pathExists(fullPath)) return { error: 'NOTE_NOT_FOUND' };

  // No dataless screen here, deliberately (#3713): `unlink` does NOT materialize
  // an evicted vnode. That is measured, not inferred from POSIX — `link` is pure
  // metadata too and it *does* materialize, so the analogy with `rename` was not
  // safe to lean on. On a freshly-evicted iCloud file `unlinkSync` returned in
  // 0.1 ms across three runs (two at 512 KB, one at 5 MB), versus 884 ms to
  // `read` a separate, equally-sized 5 MB dataless fixture — a fresh subject per
  // case, since the first materializing call heals the file. Deleting an
  // offloaded note therefore cannot wedge the libuv
  // threadpool the way `updateNote`'s overwrite could, and guarding it would be
  // strictly worse than useless: the guard's own remedy is `materializeAndWait`,
  // i.e. downloading every byte of a file purely to throw it away.
  await unlinkGuarded(fullPath);
  vaultSearchIndex.delete(vault.id);
  console.log(`📓 Deleted note from vault ${vault.id}`);
  return true;
}

// =============================================================================
// SEARCH
// =============================================================================

function getNoteHeadings(body) {
  const headings = [];
  let openFence = null;
  let previous = '';
  for (const line of body.split(/\r?\n/)) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const [, marker, rest] = fence;
      if (!openFence) openFence = marker;
      else if (marker.startsWith(openFence) && !rest.trim()) openFence = null;
      previous = '';
      continue;
    }
    if (openFence) continue;
    const heading = /^ {0,3}#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      headings.push(heading[1].replace(/\s+#+\s*$/, '').trim());
    } else if (previous && /^ {0,3}(?:=+|-+)\s*$/.test(line)) {
      headings.push(previous);
      previous = '';
      continue;
    }
    previous = heading || /^ {4}|^\t/.test(line) ? '' : line.trim();
  }
  return headings;
}

async function getVaultSearchMetadata(vault) {
  const cached = vaultSearchIndex.get(vault.id);
  if (cached?.path === vault.path && cached.expires > Date.now()) return cached.metadata;
  const entry = { path: vault.path, expires: Infinity, metadata: null };
  // Share an in-flight scan across palette keystrokes. An explicit write evicts
  // the entry, and the TTL picks up edits made outside PortOS.
  entry.metadata = (async () => {
    const notes = [];
    const skipped = newSkipTally();
    await walkDir(vault.path, vault.path, notes, undefined, skipped, true);
    notes.sort((a, b) => a.path.localeCompare(b.path));
    return { notes, failedRead: skipped.failedRead };
  })();
  vaultSearchIndex.set(vault.id, entry);
  try {
    const metadata = await entry.metadata;
    entry.expires = Date.now() + VAULT_SEARCH_TTL_MS;
    return metadata;
  } catch (error) {
    if (vaultSearchIndex.get(vault.id) === entry) vaultSearchIndex.delete(vault.id);
    throw error;
  }
}

export async function searchVaultMetadata(query, limit) {
  const vaults = await getVaults();
  const configured = new Set(vaults.map((vault) => vault.id));
  for (const id of vaultSearchIndex.keys()) {
    if (!configured.has(id)) vaultSearchIndex.delete(id);
  }
  const outcomes = await mapWithConcurrency(vaults, 4, (vault) =>
    getVaultSearchMetadata(vault).then(
      (metadata) => ({ ...metadata, vaultId: vault.id }),
      (reason) => ({ failedRead: { reason } })
    )
  );
  const failedRead = outcomes.find((outcome) => outcome.failedRead)?.failedRead;
  if (failedRead && outcomes.every((outcome) => outcome.notes === undefined)) throw failedRead.reason;

  const records = outcomes.flatMap(({ notes, vaultId }) => (notes ?? [])
    .filter(({ title, path, headings }) => [title, path, ...headings].some((value) => value.toLowerCase().includes(query)))
    .slice(0, limit)
    .map((note) => ({ ...note, id: JSON.stringify([vaultId, note.path]), vaultId }))
  ).slice(0, limit);
  return { records, failedRead };
}

export async function searchNotes(vaultId, query) {
  const vault = await getVaultById(vaultId);
  if (!vault) return { error: 'VAULT_NOT_FOUND' };
  if (!await pathExists(vault.path)) return { error: 'PATH_NOT_FOUND' };

  const results = [];
  const queryLower = query.toLowerCase();
  // Compile regex once for count matching
  const countRe = new RegExp(escapeRegExp(queryLower), 'g');
  const skipped = newSkipTally();
  await searchDir(vault.path, vault.path, queryLower, countRe, results, skipped);

  results.sort((a, b) => {
    if (a.titleMatch && !b.titleMatch) return -1;
    if (!a.titleMatch && b.titleMatch) return 1;
    return b.matchCount - a.matchCount;
  });

  return { results, total: results.length, query, skippedUnavailable: skipped.count };
}

async function searchDir(rootPath, currentPath, query, countRe, results, skipped) {
  const entries = await readdir(currentPath, { withFileTypes: true });

  // Kick off this directory's markdown reads concurrently (the disk-latency
  // win), but keep the ORIGINAL depth-first walk order when pushing results:
  // iterate entries in readdir order and recurse into a subdir at the exact
  // point the sequential version would have, so result ordering is unchanged.
  const contentReads = new Map();
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    if (entry.isFile() && extname(entry.name) === '.md') {
      contentReads.set(entry.name, readNoteContent(join(currentPath, entry.name), skipped));
    }
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(currentPath, entry.name);

    if (entry.isDirectory()) {
      await searchDir(rootPath, fullPath, query, countRe, results, skipped);
    } else if (entry.isFile() && extname(entry.name) === '.md') {
      const content = await contentReads.get(entry.name);
      if (content === null) continue;   // evicted from iCloud — skip, don't block
      const contentLower = content.toLowerCase();
      const nameLower = basename(entry.name, '.md').toLowerCase();
      const titleMatch = nameLower.includes(query);
      const contentMatch = contentLower.includes(query);
      if (!titleMatch && !contentMatch) continue;

      const relativePath = relativeNotePath(rootPath, fullPath);
      const { tags } = parseNoteMetadata(content);

      const snippets = [];
      if (contentMatch) {
        const lines = content.split('\n');
        for (let i = 0; i < lines.length && snippets.length < 3; i++) {
          if (lines[i].toLowerCase().includes(query)) {
            snippets.push({ line: i + 1, text: lines[i].trim().slice(0, 200) });
          }
        }
      }

      countRe.lastIndex = 0;
      results.push({
        path: relativePath,
        name: basename(entry.name, '.md'),
        folder: noteFolderOf(relativePath),
        titleMatch,
        matchCount: (contentLower.match(countRe) || []).length,
        snippets,
        tags
      });
    }
  }
}

// =============================================================================
// LINK GRAPH
// =============================================================================

export async function getVaultGraph(vaultId) {
  const vault = await getVaultById(vaultId);
  if (!vault) return { error: 'VAULT_NOT_FOUND' };
  if (!await pathExists(vault.path)) return { error: 'PATH_NOT_FOUND' };

  const edges = [];
  const skipped = newSkipTally();
  const { nodes, resolveLink } = await loadLinkIndex(vault.path, skipped);
  const nodePaths = new Set(nodes.map(node => node.path));

  for (const node of nodes) {
    // Two spellings of one page (title and filename) are still one edge.
    const targets = new Set(node.wikilinks.map(link => resolveLink(link)?.path));
    for (const target of targets) {
      if (nodePaths.has(target)) edges.push({ source: node.path, target });
    }
  }

  return {
    nodes: nodes.map(({ path, name, folder, tags }) => ({ path, name, folder, tags })),
    edges,
    totalNodes: nodes.length,
    totalEdges: edges.length,
    // Evicted notes are missing from the graph entirely — and so is every edge
    // into them, which would otherwise render a wrong topology as authoritative.
    skippedUnavailable: skipped.count
  };
}

// The whole vault plus the resolver over it. An evicted note is absent from
// `nodes` but still claims its path and filename, so another page's title or
// alias cannot take over a link that names it.
async function loadLinkIndex(vaultPath, skipped) {
  const nodes = [];
  const unread = [];
  await collectNotes(vaultPath, vaultPath, nodes, unread, skipped);
  return { nodes, resolveLink: createWikilinkResolver([...nodes, ...unread]) };
}

async function collectNotes(rootPath, currentPath, nodes, unread, skipped) {
  const entries = await readdir(currentPath, { withFileTypes: true });

  // Read this directory's markdown files concurrently, but apply them in the
  // ORIGINAL depth-first entry order (interleaving subdir recursion at the same
  // point).
  const contentReads = new Map();
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    if (entry.isFile() && extname(entry.name) === '.md') {
      contentReads.set(entry.name, readNoteContent(join(currentPath, entry.name), skipped));
    }
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(currentPath, entry.name);

    if (entry.isDirectory()) {
      await collectNotes(rootPath, fullPath, nodes, unread, skipped);
    } else if (entry.isFile() && extname(entry.name) === '.md') {
      const content = await contentReads.get(entry.name);
      const relativePath = relativeNotePath(rootPath, fullPath);
      const noteName = basename(entry.name, '.md');
      if (content === null) {   // evicted from iCloud — skip, don't block
        unread.push({ path: relativePath, name: noteName });
        continue;
      }
      const { frontmatter, tags, wikilinks } = parseNoteMetadata(content);

      nodes.push({
        path: relativePath,
        name: noteName,
        folder: noteFolderOf(relativePath),
        ...noteLinkNames(frontmatter),
        tags,
        wikilinks,
        // Backlinks also count links written in frontmatter.
        allLinks: extractWikilinks(content)
      });
    }
  }
}

// =============================================================================
// PARSING HELPERS
// =============================================================================

const WIKILINK_RE = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
const TAG_RE = /(?:^|\s)#([a-zA-Z][a-zA-Z0-9_/-]*)/g;

function splitNoteFrontmatter(content) {
  let frontmatter = null;
  let body = content;

  if (content.startsWith('---')) {
    const endIndex = content.indexOf('---', 3);
    if (endIndex !== -1) {
      frontmatter = parseSimpleYaml(content.slice(3, endIndex).trim());
      body = content.slice(endIndex + 3).trim();
    }
  }

  return { frontmatter, body };
}

export function stripNoteFrontmatter(content) {
  return splitNoteFrontmatter(content).body;
}

function extractWikilinks(text) {
  return [...new Set([...text.matchAll(WIKILINK_RE)].map(match => match[1].trim()))];
}

function parseNoteMetadata(content) {
  const { frontmatter, body } = splitNoteFrontmatter(content);
  const wikilinks = extractWikilinks(body);
  let match;

  // Extract tags
  const tags = new Set();
  if (frontmatter?.tags) {
    const fmTags = Array.isArray(frontmatter.tags) ? frontmatter.tags : [frontmatter.tags];
    fmTags.forEach(t => tags.add(String(t).replace(/^#/, '')));
  }
  TAG_RE.lastIndex = 0;
  while ((match = TAG_RE.exec(body)) !== null) {
    tags.add(match[1]);
  }

  return { frontmatter, body, tags: [...tags], wikilinks };
}

function parseSimpleYaml(yamlStr) {
  const result = {};
  const lines = yamlStr.split('\n');
  let currentKey = null;
  let currentList = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('- ') && currentKey && currentList) {
      currentList.push(trimmed.slice(2).trim().replace(/^['"]|['"]$/g, ''));
      continue;
    }

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx > 0) {
      const key = trimmed.slice(0, colonIdx).trim();
      const value = trimmed.slice(colonIdx + 1).trim();

      if (!value) {
        currentKey = key;
        currentList = [];
        result[key] = currentList;
      } else {
        currentKey = null;
        currentList = null;
        if (value === 'true') result[key] = true;
        else if (value === 'false') result[key] = false;
        else if (value.startsWith('[') && value.endsWith(']')) {
          result[key] = value.slice(1, -1).split(',').map(s => s.trim().replace(/^['"]|['"]$/g, ''));
        } else {
          result[key] = value.replace(/^['"]|['"]$/g, '');
        }
      }
    }
  }

  return result;
}

// Backlinks are supplementary to a note that already loaded, so an evicted
// neighbour is logged by readNoteContent but not surfaced as a count — the note
// itself is not misreported as empty.
async function findBacklinks(vaultPath, targetPath) {
  const { nodes, resolveLink } = await loadLinkIndex(vaultPath, newSkipTally());
  const target = targetPath.normalize('NFC').toLowerCase();
  return nodes
    .filter(node => node.allLinks.some(link => resolveLink(link)?.path.normalize('NFC').toLowerCase() === target))
    .map(({ path, name }) => ({ path, name }));
}

export async function getVaultTags(vaultId, { tag } = {}) {
  const vault = await getVaultById(vaultId);
  if (!vault) return { error: 'VAULT_NOT_FOUND' };
  if (!await pathExists(vault.path)) return { error: 'PATH_NOT_FOUND' };

  const skipped = newSkipTally();
  const tagCounts = new Map();
  const paths = [];
  await collectTags(vault.path, skipped, (path, tags) => {
    if (tag) {
      if (tags.includes(tag)) paths.push(relativeNotePath(vault.path, path));
      return;
    }
    for (const noteTag of tags) tagCounts.set(noteTag, (tagCounts.get(noteTag) || 0) + 1);
  });
  if (tag) return { paths, skippedUnavailable: skipped.count };

  const tags = [...tagCounts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count);

  return { tags, total: tags.length, skippedUnavailable: skipped.count };
}

async function collectTags(directory, skipped, onTags) {
  const entries = await readdir(directory, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(directory, entry.name);

    if (entry.isDirectory()) {
      await collectTags(fullPath, skipped, onTags);
    } else if (entry.isFile() && extname(entry.name) === '.md') {
      const content = await readNoteContent(fullPath, skipped);
      if (content === null) continue;   // evicted from iCloud — skip, don't block
      onTags(fullPath, parseNoteMetadata(content).tags);
    }
  }
}

export async function getVaultFolders(vaultId) {
  const vault = await getVaultById(vaultId);
  if (!vault) return { error: 'VAULT_NOT_FOUND' };
  if (!await pathExists(vault.path)) return { error: 'PATH_NOT_FOUND' };

  const folders = [];
  await collectFolders(vault.path, vault.path, folders);
  folders.sort();
  return { folders };
}

async function collectFolders(rootPath, currentPath, results) {
  const entries = await readdir(currentPath, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    if (entry.isDirectory()) {
      const fullPath = join(currentPath, entry.name);
      results.push(relativeNotePath(rootPath, fullPath));
      await collectFolders(rootPath, fullPath, results);
    }
  }
}
