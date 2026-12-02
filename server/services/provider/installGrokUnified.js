/** Download only the vendor's release artifact, never an installer script. */
import { chmod, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDirectlyInvoked } from '../../../scripts/lib/directInvocation.js';
import { promisify } from 'node:util';
import { createArtifactHttpTransport } from '../../lib/artifactHttpTransport.js';
import { execFile } from '../../lib/childProcess.js';
import { streamResumableDownload, verifyDownloadHash } from '../../lib/downloadPreflight.js';
import { artifactDownloadEnv } from '../../lib/processEnv.js';
import { GROK_UNIFIED_FEED, grokUnifiedBin, grokUnifiedTarget, isGrokUnifiedBanner } from '../../lib/grokUnifiedRuntime.js';

const matchesRelease = (banner, version) => isGrokUnifiedBanner(banner) && banner.startsWith(`grok ${version} `);
const MIRROR = 'https://storage.googleapis.com/grok-build-public-artifacts/cli/unified';
const MAX_BINARY_BYTES = 1024 ** 3;
const probeVersion = async (candidate, args, { signal }) => {
  const { stdout } = await promisify(execFile)(candidate, args, {
    timeout: 15_000, signal, killSignal: 'SIGKILL', maxBuffer: 4096,
    // The fresh binary only needs to print its version; no access tokens,
    // user's Grok configuration, or live daemon are needed for that.
    cwd: dirname(candidate), env: { HOME: dirname(candidate), PATH: '/usr/bin:/bin' },
  });
  return stdout.trim();
};

async function manifest(url, fetchImpl, signal) {
  const response = await fetchImpl(url, { signal, redirect: 'error' });
  if (!response.ok || !response.body) throw new Error(`Release metadata is unavailable (HTTP ${response.status}).`);
  const reader = response.body.getReader();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text.trim();
      text += Buffer.from(value).toString('ascii');
      if (text.length > 512) throw new Error('Invalid release metadata.');
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function releaseFrom(feed, target, fetchImpl, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  const version = await manifest(`${feed}/latest`, fetchImpl, deadline);
  if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)) throw new Error('Invalid Grok release version.');
  const object = `agent-host-${version}-${target}`;
  const url = `${feed}/${object}`;
  const [checksum, file, ...extra] = (await manifest(`${url}.sha256`, fetchImpl, deadline)).split(/\s+/);
  if (!/^[0-9a-f]{64}$/i.test(checksum) || (file && file !== object) || extra.length) {
    throw new Error('Invalid Grok release checksum.');
  }
  return { version, url, checksum };
}

export async function readGrokUnifiedRelease({
  target = grokUnifiedTarget(), fetchImpl, signal = AbortSignal.timeout(20_000),
} = {}) {
  if (!/^(macos|linux)-(aarch64|x86_64)$/.test(target ?? '')) throw new Error('Unified Grok is unavailable on this platform.');
  const request = fetchImpl ?? await createArtifactHttpTransport(artifactDownloadEnv(), { signal });
  return releaseFrom(GROK_UNIFIED_FEED, target, request, signal).catch(() => {
    signal.throwIfAborted();
    return releaseFrom(MIRROR, target, request, signal);
  });
}

export async function installGrokUnified({
  destination = grokUnifiedBin(), target = grokUnifiedTarget(), fetchImpl, expectedVersion,
  probe = probeVersion, signal = AbortSignal.timeout(20 * 60_000), log = console.log,
} = {}) {
  if (!destination) throw new Error('PortOS managed tools storage is unavailable.');
  const request = fetchImpl ?? await createArtifactHttpTransport(artifactDownloadEnv(), { signal });
  const release = await readGrokUnifiedRelease({ target, fetchImpl: request, signal });
  if (expectedVersion && release.version !== expectedVersion) {
    throw new Error('The Grok Unified release changed. Refresh the update card before retrying.');
  }
  signal.throwIfAborted();
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const file = await lstat(destination).catch(() => null);
  const existing = file?.isFile() && file.size <= MAX_BINARY_BYTES
    ? await verifyDownloadHash(destination, release.checksum, { signal }).catch(() => null) : null;
  signal.throwIfAborted();
  if (existing?.ok && matchesRelease(await probe(destination, ['--version'], { signal }).catch(() => null), release.version)) {
    log(`Grok Unified ${release.version} is already installed.`);
    return release.version;
  }
  const scratch = await mkdtemp(join(dirname(destination), '.install-'));
  const candidate = join(scratch, 'grok');
  try {
    log(`Downloading Grok Unified ${release.version} (${target}).`);
    let announced = 0;
    const sizeLimit = new AbortController();
    await streamResumableDownload({
      url: release.url, destPath: candidate, expectedSha256: release.checksum, signal: AbortSignal.any([signal, sizeLimit.signal]),
      fetchImpl: (url, options) => request(url, { ...options, redirect: 'error' }),
      idleStallTimeoutMs: 60_000,
      onBytes: (received, total) => {
        if (received > MAX_BINARY_BYTES || total > MAX_BINARY_BYTES) {
          sizeLimit.abort(new Error('Grok binary exceeds the download size limit.'));
          return;
        }
        const mib = Math.floor(received / 2 ** 20);
        if (mib >= announced + 32) {
          announced = mib;
          log(`Downloaded ${mib} MiB${total ? ` of ${Math.round(total / 2 ** 20)} MiB` : ''}.`);
        }
      },
    });
    log('SHA-256 verified. Checking the binary version.');
    await chmod(candidate, 0o700);
    const banner = await probe(candidate, ['--version'], { signal });
    if (!matchesRelease(banner, release.version)) {
      throw new Error('The verified Grok binary did not report the expected unified version.');
    }
    signal.throwIfAborted();
    await rename(candidate, destination);
    log(`Grok Unified ${release.version} is ready.`);
    return release.version;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (isDirectlyInvoked(import.meta.url)) {
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  await installGrokUnified({ expectedVersion: process.argv[2], signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20 * 60_000)]) }).catch((error) => {
    // A filesystem exception may embed a username or private path.
    console.error(error?.code === 'DOWNLOAD_HASH_MISMATCH' ? 'Grok checksum verification failed.' :
      error?.code ? 'Grok installation could not finish. Check connectivity, free space and file permissions.' : error.message);
    process.exitCode = 1;
  });
}
