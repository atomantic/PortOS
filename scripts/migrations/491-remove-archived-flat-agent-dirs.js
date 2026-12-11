/** Remove stray flat runner records left behind after the server archived them. */
import { lstat, readFile, readdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { unlinkGuarded } from '../../server/lib/fileCore.js';

const DATE_BUCKET = /^\d{4}-\d{2}-\d{2}$/;
const METADATA_FILE = 'metadata.json';
const RUNNER_FILES = new Set(['output.txt', METADATA_FILE]);

function fallbackIfMissing(error, fallback) {
  if (error.code === 'ENOENT') return fallback;
  throw error;
}

function list(dir) {
  return readdir(dir, { withFileTypes: true }).catch(error => fallbackIfMissing(error, []));
}

async function eligibleFiles(flatDir) {
  const files = await list(flatDir);
  if (files.some(file => !file.isFile() || !RUNNER_FILES.has(file.name))) return [];
  if (files.some(file => file.name === METADATA_FILE)) {
    try {
      const metadata = JSON.parse(await readFile(join(flatDir, METADATA_FILE), 'utf8'));
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || metadata.status === 'running') return [];
    } catch (error) {
      // Without readable metadata we cannot rule out a running agent.
      if (error instanceof SyntaxError || error.code === 'ENOENT') return [];
      throw error;
    }
  }
  return files;
}

export default {
  async up({ rootDir }) {
    const agentsDir = join(rootDir, 'data', 'cos', 'agents');
    const stat = await lstat(agentsDir).catch(error => fallbackIfMissing(error, null));
    if (!stat?.isDirectory()) return { removed: 0 };

    const directories = (await list(agentsDir)).filter(entry => entry.isDirectory());
    const flatIds = new Set(directories.map(entry => entry.name).filter(name => name.startsWith('agent-')));
    let removed = 0;
    for (const bucket of directories) {
      if (!flatIds.size) break;
      if (!DATE_BUCKET.test(bucket.name)) continue;
      const bucketDir = join(agentsDir, bucket.name);
      for (const entry of await list(bucketDir)) {
        if (!entry.isDirectory() || !flatIds.has(entry.name)) continue;
        const archiveMetadata = await lstat(join(bucketDir, entry.name, METADATA_FILE))
          .catch(error => fallbackIfMissing(error, null));
        if (!archiveMetadata?.isFile()) continue;

        flatIds.delete(entry.name);
        const flatDir = join(agentsDir, entry.name);
        const files = await eligibleFiles(flatDir);
        if (!files.length) continue;
        // Unlink only inspected artifacts. An unexpected new file keeps the
        // directory in place instead of being swept up by a recursive removal.
        for (const file of files) {
          await unlinkGuarded(join(flatDir, file.name)).catch(error => fallbackIfMissing(error));
        }
        try {
          await rmdir(flatDir);
          removed += 1;
        } catch (error) {
          if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
        }
      }
    }
    return { removed };
  },
};
