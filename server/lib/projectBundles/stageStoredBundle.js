/** Shared staging for native STORE ZIP64 bundle importers: manifest, member check, space, hash, extract. */
import { isUtf8 } from 'node:buffer';
import { tmpdir } from 'node:os';
import { ServerError } from '../errorHandler.js';
import { mapWithConcurrency } from '../mapWithConcurrency.js';
import { assertBundleSpace } from './bundleSpace.js';
import { withTemporaryStoredZip64 } from './seekableStoredZip64.js';

export const BUNDLE_MANIFEST_DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

const EXTRACT_CONCURRENCY = 16;

const bad = message => new ServerError(message, { status: 400, code: 'BUNDLE_INVALID' });

function assetDigests(assets, label) {
  const digests = new Map();
  for (const asset of assets) {
    const size = digests.get(asset.sha256);
    if (size !== undefined && size !== asset.size) throw bad(`Conflicting ${label} media sizes`);
    digests.set(asset.sha256, asset.size);
  }
  return digests;
}

/**
 * Validate a bundle and extract its `assets/<sha256>` members into private temporary files, then call
 * `use(plan, { archiveHash, sources })` while they exist. Stages run in order so the cheap checks fail first:
 * manifest read and `parseManifest`, member check, `validateBeforeExtract`, space reserve, archive hash, extract.
 *
 * `parseManifest(raw)` validates the manifest and returns the plan. `digestsOf(plan)` returns the `sha -> size`
 * map (default: `plan.assets`). `validateBeforeExtract(plan, sources)` may return a replacement plan; `sources`
 * is the map the extracted paths are added to. Stager failures use `BUNDLE_INVALID` / `BUNDLE_NO_SPACE`; the
 * message names `label`. Domain validators keep their own error codes.
 */
export async function stageStoredBundle(path, { label, manifestMaxBytes = BUNDLE_MANIFEST_DEFAULT_MAX_BYTES, parseManifest, digestsOf,
  validateBeforeExtract, signal, maxEntries }, use) {
  try {
    return await withTemporaryStoredZip64(path, async archive => {
      const bytes = await archive.readSmall('manifest.json', manifestMaxBytes);
      let raw;
      try {
        if (!isUtf8(bytes)) throw new Error('Invalid UTF-8');
        raw = JSON.parse(bytes.toString('utf8'));
      } catch { throw bad(`Invalid ${label} manifest`); }
      let plan = parseManifest(raw);
      const digests = digestsOf ? digestsOf(plan) : assetDigests(plan.assets, label);
      const members = new Map(archive.entries.map(entry => [entry.name, entry.size]));
      if (members.size !== digests.size + 1 || [...digests].some(([sha, size]) => members.get(`assets/${sha}`) !== size)) {
        throw bad(`${label} archive has missing, extra or incorrectly sized members`);
      }
      const sources = new Map();
      if (validateBeforeExtract) plan = (await validateBeforeExtract(plan, sources)) ?? plan;
      await assertBundleSpace(tmpdir(), [...digests.values()].reduce((sum, size) => sum + size, 0), `Insufficient space to stage ${label}`);
      const archiveHash = await archive.sha256();
      const shas = [...digests.keys()];
      const staged = await mapWithConcurrency(shas, EXTRACT_CONCURRENCY, sha => archive.extract(`assets/${sha}`, sha));
      shas.forEach((sha, index) => sources.set(sha, staged[index]));
      return use(plan, { archiveHash, sources });
    }, { signal, ...(maxEntries ? { maxEntries } : {}) });
  } catch (error) {
    if (error.code === 'INVALID_STORED_ZIP64') throw bad(`Malformed or unsupported ${label} ZIP64`);
    throw error;
  }
}
