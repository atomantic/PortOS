/** Validate and privately stage a native Film STORE ZIP64 before publication. */
import { isUtf8 } from 'node:buffer';
import { statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ServerError } from '../../lib/errorHandler.js';
import { withTemporaryStoredZip64 } from '../../lib/projectBundles/seekableStoredZip64.js';
import { FILM_MANIFEST_MAX_BYTES, validateFilmBundleEnvelope } from './filmBundleArchive.js';
import { planFilmBundleManifest } from './filmBundleImportPlan.js';
import { validateFilmBundleForRestore } from './filmBundleImport.js';

const bad = message => new ServerError(message, { status: 400, code: 'FILM_BUNDLE_INVALID' });

/** The callback receives validated source paths which remain private and exist only until it returns. */
export async function withStagedFilmBundleZip64(path, operation, { signal } = {}) {
  try {
    return await withTemporaryStoredZip64(path, async archive => {
      const manifestBytes = await archive.readSmall('manifest.json', FILM_MANIFEST_MAX_BYTES);
      let raw;
      try {
        if (!isUtf8(manifestBytes)) throw new Error('Invalid UTF-8');
        raw = JSON.parse(manifestBytes.toString('utf8'));
      } catch { throw bad('Invalid Film manifest'); }
      const manifest = validateFilmBundleEnvelope(raw, { staged: true });
      const expected = new Map();
      for (const asset of manifest.assets) {
        const size = expected.get(asset.sha256);
        if (size !== undefined && size !== asset.size) throw bad('Conflicting Film media sizes');
        expected.set(asset.sha256, asset.size);
      }
      const members = new Map(archive.entries.map(entry => [entry.name, entry.size]));
      if (members.size !== expected.size + 1 || [...expected].some(([digest, size]) => members.get(`assets/${digest}`) !== size)) {
        throw bad('Missing, extra or incorrectly sized Film media');
      }
      // Domain and source-reference validation runs before extracting any media.
      const sources = new Map();
      const plan = planFilmBundleManifest(manifest, sources);
      validateFilmBundleForRestore(plan);
      const archiveHash = await archive.sha256();
      const required = [...expected.values()].reduce((sum, size) => sum + size, 0);
      const space = await statfs(tmpdir());
      const free = space.bavail * space.bsize;
      const reserve = Math.max(256 * 1024 * 1024, Math.floor(free * 0.05));
      if (required > free - reserve) throw new ServerError('Insufficient space to stage Film media', { status: 507, code: 'FILM_BUNDLE_NO_SPACE' });
      for (const digest of expected.keys()) sources.set(digest, await archive.extract(`assets/${digest}`, digest));
      return operation(plan, archiveHash);
    }, { signal });
  } catch (error) {
    if (error.code === 'INVALID_STORED_ZIP64') throw bad('Malformed or unsupported Film ZIP64');
    throw error;
  }
}
