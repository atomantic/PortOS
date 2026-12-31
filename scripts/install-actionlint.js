/**
 * Hosted (linux/amd64) acquisition of the pinned actionlint, driven by the
 * pins in scripts/lib/actionlint.js.
 *
 * One edit to the pins updates CI and the local probe.
 * Transient download failures are retried with backoff; the archive's SHA-256
 * is verified before anything is extracted.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { isDirectlyInvoked } from './lib/directInvocation.js';
import { ACTIONLINT_SHA256_LINUX_AMD64, ACTIONLINT_VERSION } from './lib/actionlint.js';

export function archiveName(version = ACTIONLINT_VERSION) {
  return `actionlint_${version}_linux_amd64.tar.gz`;
}

export function archiveUrl(version = ACTIONLINT_VERSION) {
  return `https://github.com/rhysd/actionlint/releases/download/v${version}/${archiveName(version)}`;
}

export function verifySha256(bytes, expected = ACTIONLINT_SHA256_LINUX_AMD64) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) throw new Error(`actionlint archive checksum mismatch: expected ${expected}, got ${actual}`);
}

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

/** Fetch the archive bytes, retrying only transient failures. */
export async function downloadArchive(url, {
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
    console.log(`🔁 actionlint download attempt ${attempt}/${attempts} failed (${failure.message}); retrying in ${delayMs}ms`);
    await sleep(delayMs);
  }
}

function defaultExtract(archivePath, binDir) {
  const r = spawnSync('tar', ['-xzf', archivePath, '-C', binDir, 'actionlint'], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('tar extraction failed');
}

/**
 * Download (or reuse a cached archive), verify its SHA-256, then extract.
 * Throws before extraction on a bad checksum, including on cache hits.
 */
export async function installActionlint({
  dir,
  fetchArchive = downloadArchive,
  extract = defaultExtract,
  expectedSha256 = ACTIONLINT_SHA256_LINUX_AMD64,
} = {}) {
  const cacheDir = join(dir, 'actionlint-cache');
  const binDir = join(dir, 'actionlint-bin');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const archivePath = join(cacheDir, archiveName());
  if (existsSync(archivePath)) {
    verifySha256(readFileSync(archivePath), expectedSha256);
  } else {
    const bytes = await fetchArchive(archiveUrl());
    verifySha256(bytes, expectedSha256);
    writeFileSync(archivePath, bytes);
  }
  extract(archivePath, binDir);
  return binDir;
}

if (isDirectlyInvoked(import.meta.url)) {
  const dir = process.env.RUNNER_TEMP || process.env.TMPDIR || '/tmp';
  const binDir = await installActionlint({ dir });
  if (process.env.GITHUB_PATH) appendFileSync(process.env.GITHUB_PATH, `${binDir}\n`);
  console.log(`✅ actionlint ${ACTIONLINT_VERSION} installed to ${binDir}`);
}
