// Shared filesystem boundaries for the legacy creative importers. Only ENOENT
// means absence; a present source that cannot be verified keeps import pending.
import { readFile, readdir, stat, rename } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { PATHS } from '../lib/fileUtils.js';
import { markerExists, writeMarker } from '../lib/migrationMarker.js';
import { query } from '../lib/db.js';

const absent = error => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

export async function legacyDirectory(path) {
  const entry = await stat(path).catch(absent);
  if (entry && !entry.isDirectory()) throw new Error('Legacy import source is not a directory');
  return entry;
}

export async function readLegacyJSON(path) {
  const raw = await readFile(path, 'utf8').then(value => ({ value }), error => ({ error }));
  if (raw.error) return { status: raw.error.code === 'ENOENT' ? 'missing' : 'invalid' };
  return Promise.resolve().then(() => JSON.parse(raw.value)).then(
    value => value && typeof value === 'object' ? { status: 'valid', value } : { status: 'invalid' },
    () => ({ status: 'invalid' }),
  );
}

export async function parkLegacyFile(path, aside) {
  // Preserve an older recovery copy; do not replace it with a different source.
  if (await stat(aside).catch(absent)) return false;
  return rename(path, aside).then(() => true, () => false);
}

export function incompleteImport(domain, counts, incomplete) {
  const sources = [...new Set(incomplete.map(path => relative(PATHS.data, path)))];
  console.warn(`⚠️ legacy import: ${domain}→DB import incomplete: ${sources.length} source(s) could not be verified or parked; retained for retry: ${sources.slice(0, 5).join(', ')}${sources.length > 5 ? ' (more sources omitted)' : ''}`);
  return { ok: true, reason: 'incomplete', ...counts, incomplete: sources.length, sources };
}

export async function migrateLegacyCollectionDir({
  domain,
  legacyDirname,
  importedDirname = null,
  markerFilename,
  table,
  recordPattern,
  importRecord,
  parkEachRecord = false,
  followSymlinks = false,
  freshCounts = {},
  afterRecords = null,
  formatImportedLog = null,
  formatRenameFailedLog = null,
}) {
  if (!/^[a-z_][a-z0-9_]*$/.test(table)) throw new Error('Invalid legacy migration table name');
  if (await markerExists(markerFilename)) return { ok: true, reason: 'already-applied', imported: 0 };

  const legacyDir = join(PATHS.data, legacyDirname);
  const dirStat = await legacyDirectory(legacyDir);

  // Fresh install (no legacy dir): no-op WITHOUT stamping the marker (keeps the
  // recovery escape hatch open if a user later restores a .imported backup).
  if (!dirStat) {
    return { ok: true, reason: 'fresh-install', imported: 0, ...freshCounts };
  }

  const entries = await readdir(legacyDir, { withFileTypes: true });
  let imported = 0;
  let skipped = 0;
  const incomplete = [];
  for (const entry of entries) {
    const name = entry.name;
    if (!recordPattern.test(name)) continue;
    const recordPath = join(legacyDir, name, 'index.json');
    if (!entry.isDirectory()) {
      if (!followSymlinks || !entry.isSymbolicLink?.()) continue;
      // Preserve legacy symlinked-record support: follow links to directories,
      // and fail closed on broken, unreadable, or non-directory targets.
      const target = await stat(join(legacyDir, name)).then(s => s, () => null);
      if (!target?.isDirectory()) { incomplete.push(recordPath); continue; }
    }
    const source = await readLegacyJSON(recordPath);
    if (source.status === 'missing') {
      // Current DB-backed records may own file-primary siblings without legacy
      // metadata. Confirm the row instead of treating those directories as loss.
      const existing = await query(`SELECT id FROM ${table} WHERE id = $1`, [name]);
      if (!existing.rows.length) incomplete.push(recordPath);
      skipped += 1;
      continue;
    }
    if (source.status !== 'valid' || source.value?.id !== name) { incomplete.push(recordPath); continue; }
    const inserted = await importRecord(source.value);
    if (inserted === null) { incomplete.push(recordPath); continue; }
    if (inserted) imported += 1;
    else skipped += 1;
    if (parkEachRecord && !await parkLegacyFile(recordPath, `${recordPath}.imported`)) incomplete.push(recordPath);
  }

  const extraCounts = afterRecords ? (await afterRecords({ legacyDir, incomplete })) || {} : {};
  const counts = { imported, skipped, ...extraCounts };

  if (incomplete.length) return incompleteImport(domain, counts, incomplete);

  if (importedDirname) {
    try {
      await rename(legacyDir, join(PATHS.data, importedDirname));
    } catch (err) {
      const msg = formatRenameFailedLog
        ? formatRenameFailedLog(counts, err)
        : `⚠️ ${legacyDirname}→DB import: imported ${imported} record(s) but renaming ${legacyDirname} aside failed (${err.message}) — leaving dir, will retry marker next boot`;
      console.warn(msg);
      return { ok: true, reason: 'imported-rename-failed', ...counts };
    }
  }

  await writeMarker(markerFilename, { migratedAt: new Date().toISOString(), ...counts, reason: 'imported' });
  const msg = formatImportedLog
    ? formatImportedLog(counts)
    : importedDirname
      ? `📦 ${legacyDirname}→DB import: imported ${imported} record(s) (${skipped} skipped); data/${legacyDirname} renamed to ${importedDirname}`
      : `📦 ${legacyDirname}→DB import: imported ${imported} record(s) (${skipped} skipped); index.json renamed aside in place`;
  console.log(msg);
  return { ok: true, reason: 'imported', ...counts };
}
