/**
 * Hosted (linux/amd64) acquisition of the pinned ruff, driven by the
 * pins in scripts/lib/ruff.js.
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
import { RUFF_SHA256_LINUX_AMD64, RUFF_VERSION } from './lib/ruff.js';

const ARCHIVE_STEM = 'ruff-x86_64-unknown-linux-gnu';

export function archiveName() {
  return `${ARCHIVE_STEM}.tar.gz`;
}

export function archiveUrl(version = RUFF_VERSION) {
  return `https://github.com/astral-sh/ruff/releases/download/${version}/${archiveName()}`;
}

export function verifySha256(bytes, expected = RUFF_SHA256_LINUX_AMD64) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) throw new Error(`ruff archive checksum mismatch: expected ${expected}, got ${actual}`);
}

export const DOWNLOAD_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 2000;
const ATTEMPT_TIMEOUT_MS = 60_000;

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
    console.log(`🔁 ruff download attempt ${attempt}/${attempts} failed (${failure.message}); retrying in ${delayMs}ms`);
    await sleep(delayMs);
  }
}

function defaultExtract(archivePath, binDir) {
  const r = spawnSync('tar', ['-xzf', archivePath, '-C', binDir, '--strip-components=1', `${ARCHIVE_STEM}/ruff`], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('tar extraction failed');
}

/**
 * Download (or reuse a cached archive), verify its SHA-256, then extract.
 * Throws before extraction on a bad checksum, including on cache hits.
 */
export async function installRuff({
  dir,
  fetchArchive = downloadArchive,
  extract = defaultExtract,
  expectedSha256 = RUFF_SHA256_LINUX_AMD64,
} = {}) {
  const cacheDir = join(dir, 'ruff-cache');
  const binDir = join(dir, 'ruff-bin');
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
  const binDir = await installRuff({ dir });
  if (process.env.GITHUB_PATH) appendFileSync(process.env.GITHUB_PATH, `${binDir}\n`);
  console.log(`✅ ruff ${RUFF_VERSION} installed to ${binDir}`);
}
