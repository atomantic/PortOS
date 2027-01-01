/**
 * Shared Node-builtin-only archive downloader, SHA-256 verifier, cache manager,
 * and CLI runner for pinned CI linter installers (actionlint, ruff).
 *
 * Builtins only: both installers run in CI before `npm ci` (enforced by
 * scripts/pre-install-entrypoints.test.js).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const DOWNLOAD_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 2000;
// The archive is a few MB; a stalled connection must fail into a retry rather
// than hang the job until its own timeout. The signal also bounds the body read.
const ATTEMPT_TIMEOUT_MS = 60_000;

// GitHub's release-asset CDN intermittently answers 5xx/429 or drops the
// connection; one such blip turned main red (#20949). Those are retried with
// backoff. Any other non-OK status (404 for a bad pin, 403) is a real fault
// and fails at once, as does a checksum mismatch after a successful download.
const isTransientStatus = (status) => status === 429 || status >= 500;

/** Verify the SHA-256 digest of archive bytes before caching or extraction. */
export function verifyArchiveSha256(bytes, expected, tool) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) throw new Error(`${tool} archive checksum mismatch: expected ${expected}, got ${actual}`);
}

/** Fetch archive bytes, retrying only transient failures with exponential backoff. */
export async function downloadArchive(url, {
  tool = 'archive',
  fetchImpl = fetch,
  attempts = DOWNLOAD_ATTEMPTS,
  baseDelayMs = RETRY_BASE_DELAY_MS,
  timeoutMs = ATTEMPT_TIMEOUT_MS,
  sleep = (ms) => delay(ms),
} = {}) {
  for (let attempt = 1; ; attempt++) {
    let failure;
    // A rejected fetch (DNS, reset, timeout, truncated body) is a network fault: transient.
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) }).catch((err) => { failure = err; return null; });
    if (res?.ok) {
      const bytes = await res.arrayBuffer().catch((err) => { failure = err; return null; });
      if (bytes) return Buffer.from(bytes);
    } else if (res) {
      failure = new Error(`download failed: ${res.status} ${url}`);
      if (!isTransientStatus(res.status)) throw failure;
    }
    if (attempt >= attempts) throw failure;
    const delayMs = baseDelayMs * 2 ** (attempt - 1);
    console.log(`🔁 ${tool} download attempt ${attempt}/${attempts} failed (${failure.message}); retrying in ${delayMs}ms`);
    await sleep(delayMs);
  }
}

/** Extract files from a `.tar.gz` archive into `binDir` using `tar`. */
export function extractTarArchive(archivePath, binDir, tarArgs) {
  const r = spawnSync('tar', ['-xzf', archivePath, '-C', binDir, ...tarArgs], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('tar extraction failed');
}

/**
 * Download (or reuse a cached archive), verify its SHA-256, then extract.
 * Throws before extraction on a bad checksum, including on cache hits.
 */
export async function installCachedArchive({
  tool,
  dir,
  archiveName,
  archiveUrl,
  expectedSha256,
  fetchArchive = (url) => downloadArchive(url, { tool }),
  extract,
}) {
  const cacheDir = join(dir, `${tool}-cache`);
  const binDir = join(dir, `${tool}-bin`);
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const archivePath = join(cacheDir, archiveName);
  if (existsSync(archivePath)) {
    verifyArchiveSha256(readFileSync(archivePath), expectedSha256, tool);
  } else {
    const bytes = await fetchArchive(archiveUrl);
    verifyArchiveSha256(bytes, expectedSha256, tool);
    writeFileSync(archivePath, bytes);
  }
  extract(archivePath, binDir);
  return binDir;
}

/** Run an installer from the CLI, registering the bin dir on `GITHUB_PATH` when set. */
export async function runInstallerCli({ tool, version, install, env = process.env }) {
  const dir = env.RUNNER_TEMP || env.TMPDIR || '/tmp';
  const binDir = await install({ dir });
  if (env.GITHUB_PATH) appendFileSync(env.GITHUB_PATH, `${binDir}\n`);
  console.log(`✅ ${tool} ${version} installed to ${binDir}`);
  return binDir;
}
