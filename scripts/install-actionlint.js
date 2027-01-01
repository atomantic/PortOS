/**
 * Hosted (linux/amd64) acquisition of the pinned actionlint, driven by the
 * pins in scripts/lib/actionlint.js.
 *
 * One edit to the pins updates CI and the local probe.
 * Transient download failures are retried with backoff; the archive's SHA-256
 * is verified before anything is extracted.
 */
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { ACTIONLINT_SHA256_LINUX_AMD64, ACTIONLINT_VERSION } from './lib/actionlint.js';
import {
  DOWNLOAD_ATTEMPTS,
  downloadArchive as downloadToolArchive,
  extractTarArchive,
  installCachedArchive,
  runInstallerCli,
  verifyArchiveSha256,
} from './lib/ciToolArchive.js';

export { DOWNLOAD_ATTEMPTS };

export function archiveName(version = ACTIONLINT_VERSION) {
  return `actionlint_${version}_linux_amd64.tar.gz`;
}

export function archiveUrl(version = ACTIONLINT_VERSION) {
  return `https://github.com/rhysd/actionlint/releases/download/v${version}/${archiveName(version)}`;
}

export function verifySha256(bytes, expected = ACTIONLINT_SHA256_LINUX_AMD64) {
  return verifyArchiveSha256(bytes, expected, 'actionlint');
}

/** Fetch the archive bytes, retrying only transient failures. */
export function downloadArchive(url, options = {}) {
  return downloadToolArchive(url, { tool: 'actionlint', ...options });
}

function defaultExtract(archivePath, binDir) {
  extractTarArchive(archivePath, binDir, ['actionlint']);
}

/**
 * Download (or reuse a cached archive), verify its SHA-256, then extract.
 * Throws before extraction on a bad checksum, including on cache hits.
 */
export function installActionlint({
  dir,
  fetchArchive = downloadArchive,
  extract = defaultExtract,
  expectedSha256 = ACTIONLINT_SHA256_LINUX_AMD64,
} = {}) {
  return installCachedArchive({
    tool: 'actionlint',
    dir,
    archiveName: archiveName(),
    archiveUrl: archiveUrl(),
    expectedSha256,
    fetchArchive,
    extract,
  });
}

if (isDirectlyInvoked(import.meta.url)) {
  await runInstallerCli({ tool: 'actionlint', version: ACTIONLINT_VERSION, install: installActionlint });
}
