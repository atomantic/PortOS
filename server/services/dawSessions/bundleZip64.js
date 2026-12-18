/** Validate and privately stage a native DAW STORE ZIP64 before publication. */
import { isUtf8 } from 'node:buffer';
import { statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ServerError } from '../../lib/errorHandler.js';
import { withTemporaryStoredZip64 } from '../../lib/projectBundles/seekableStoredZip64.js';
import { DAW_MANIFEST_MAX_BYTES, parseDawBundleManifest } from './bundle.js';

const bad = message => new ServerError(message, { status: 400, code: 'DAW_BUNDLE_INVALID' });

/** The callback may use the staged source paths only until it returns. */
export async function withStagedDawBundleZip64(path, operation, { signal } = {}) {
  try {
    return await withTemporaryStoredZip64(path, async archive => {
      const bytes = await archive.readSmall('manifest.json', DAW_MANIFEST_MAX_BYTES);
      let raw;
      try {
        if (!isUtf8(bytes)) throw new Error('Invalid UTF-8');
        raw = JSON.parse(bytes.toString('utf8'));
      } catch { throw bad('Invalid DAW manifest'); }
      const plan = parseDawBundleManifest(raw);
      const archiveHash = await archive.sha256();
      const expected = new Map();
      for (const asset of plan.assets) {
        const size = expected.get(asset.sha256);
        if (size !== undefined && size !== asset.size) throw bad('Conflicting DAW media sizes');
        expected.set(asset.sha256, asset.size);
      }
      const members = new Map(archive.entries.map(entry => [entry.name, entry.size]));
      if (members.size !== expected.size + 1 || [...expected].some(([digest, size]) => members.get(`assets/${digest}`) !== size)) {
        throw bad('Missing, extra or incorrectly sized DAW media');
      }
      const required = [...expected.values()].reduce((sum, size) => sum + size, 0);
      const space = await statfs(tmpdir());
      const free = space.bavail * space.bsize;
      const reserve = Math.max(256 * 1024 * 1024, Math.floor(free * 0.05));
      if (required > free - reserve) throw new ServerError('Insufficient space to stage DAW media', { status: 507, code: 'DAW_BUNDLE_NO_SPACE' });
      const contents = new Map();
      for (const digest of expected.keys()) contents.set(digest, await archive.extract(`assets/${digest}`, digest));
      return operation({ ...plan, contents }, archiveHash);
    }, { signal });
  } catch (error) {
    if (error.code === 'INVALID_STORED_ZIP64') throw bad('Malformed or unsupported DAW ZIP64');
    throw error;
  }
}
