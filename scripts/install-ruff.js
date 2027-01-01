/**
 * Hosted (linux/amd64) acquisition of the pinned ruff, driven by the
 * pins in scripts/lib/ruff.js.
 *
 * One edit to the pins updates CI and the local probe.
 * Transient download failures are retried with backoff; the archive's SHA-256
 * is verified before anything is extracted.
 */
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { RUFF_SHA256_LINUX_AMD64, RUFF_VERSION } from './lib/ruff.js';
import {
  DOWNLOAD_ATTEMPTS,
  downloadArchive as downloadToolArchive,
  extractTarArchive,
  installCachedArchive,
  runInstallerCli,
  verifyArchiveSha256,
} from './lib/ciToolArchive.js';

export { DOWNLOAD_ATTEMPTS };

const ARCHIVE_STEM = 'ruff-x86_64-unknown-linux-gnu';

export function archiveName() {
  return `${ARCHIVE_STEM}.tar.gz`;
}

export function archiveUrl(version = RUFF_VERSION) {
  return `https://github.com/astral-sh/ruff/releases/download/${version}/${archiveName()}`;
}

export function verifySha256(bytes, expected = RUFF_SHA256_LINUX_AMD64) {
  return verifyArchiveSha256(bytes, expected, 'ruff');
}

/** Fetch the archive bytes, retrying only transient failures. */
export function downloadArchive(url, options = {}) {
  return downloadToolArchive(url, { tool: 'ruff', ...options });
}

function defaultExtract(archivePath, binDir) {
  extractTarArchive(archivePath, binDir, ['--strip-components=1', `${ARCHIVE_STEM}/ruff`]);
}

/**
 * Download (or reuse a cached archive), verify its SHA-256, then extract.
 * Throws before extraction on a bad checksum, including on cache hits.
 */
export function installRuff({
  dir,
  fetchArchive = downloadArchive,
  extract = defaultExtract,
  expectedSha256 = RUFF_SHA256_LINUX_AMD64,
} = {}) {
  return installCachedArchive({
    tool: 'ruff',
    dir,
    archiveName: archiveName(),
    archiveUrl: archiveUrl(),
    expectedSha256,
    fetchArchive,
    extract,
  });
}

if (isDirectlyInvoked(import.meta.url)) {
  await runInstallerCli({ tool: 'ruff', version: RUFF_VERSION, install: installRuff });
}
