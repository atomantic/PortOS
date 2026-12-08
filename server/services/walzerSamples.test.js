import { createHash } from 'crypto';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WALZER_BUNDLED_SAMPLES, WALZER_VERSION } from '../lib/walzerSampleCatalog.js';
import { getWalzerStatus, resolveWalzerSamplePath, setupWalzerSamples } from './walzerSamples.js';

describe('walzerSamples service', () => {
  let cacheDir;

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), 'portos-walzer-test-'));
  });

  afterEach(async () => {
    await rm(cacheDir, { recursive: true, force: true });
  });

  it('reports not ready with a clear message when cache is empty', async () => {
    const status = await getWalzerStatus({ cacheDir });
    expect(status.ready).toBe(false);
    expect(status.version).toBe(WALZER_VERSION);
    expect(status.installedCount).toBe(0);
    expect(status.totalCount).toBe(WALZER_BUNDLED_SAMPLES.length);
    expect(status.missingCount).toBe(WALZER_BUNDLED_SAMPLES.length);
    expect(status.message).toContain('not installed');
  });

  it('rejects unknown filenames and traversal attempts in resolveWalzerSamplePath', async () => {
    const first = WALZER_BUNDLED_SAMPLES[0];
    await writeFile(join(cacheDir, first.file), Buffer.from('fLaCtest'));
    expect(await resolveWalzerSamplePath(first.file, { cacheDir })).toBe(join(cacheDir, first.file));
    expect(await resolveWalzerSamplePath('../etc/passwd', { cacheDir })).toBeNull();
    expect(await resolveWalzerSamplePath('unknown-sound.flac', { cacheDir })).toBeNull();
    expect(await resolveWalzerSamplePath(WALZER_BUNDLED_SAMPLES[1].file, { cacheDir })).toBeNull();
  });

  it('rejects files whose SHA-256 prefix does not match the pinned manifest', async () => {
    const first = WALZER_BUNDLED_SAMPLES[0];
    const badBytes = Buffer.from('corrupted-not-matching-hash');
    const fetchImpl = async () => new Response(badBytes, { status: 200 });
    const result = await setupWalzerSamples({ cacheDir, fetchImpl });
    expect(result.outcome).toBe('error');
    expect(result.error).toContain('Integrity check failed');
    expect(await resolveWalzerSamplePath(first.file, { cacheDir })).toBeNull();
  });

  it('reports ready when every pinned sample file is present and skips redundant downloads', async () => {
    for (const entry of WALZER_BUNDLED_SAMPLES) {
      await writeFile(join(cacheDir, entry.file), Buffer.from('fLaC'));
    }
    const status = await getWalzerStatus({ cacheDir });
    expect(status.ready).toBe(true);
    expect(status.installedCount).toBe(WALZER_BUNDLED_SAMPLES.length);
    expect(status.missingCount).toBe(0);

    let fetchCalls = 0;
    const result = await setupWalzerSamples({
      cacheDir,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(Buffer.from(''), { status: 500 });
      },
    });
    expect(result.outcome).toBe('ready');
    expect(result.downloaded).toBe(0);
    expect(fetchCalls).toBe(0);
  });

  it('verifies SHA-256 hash format of the pinned catalog', () => {
    expect(WALZER_BUNDLED_SAMPLES.length).toBeGreaterThan(100);
    for (const entry of WALZER_BUNDLED_SAMPLES) {
      expect(entry.file).toMatch(/^[A-Za-z0-9._-]+\.flac$/);
      expect(entry.hash).toMatch(/^[0-9a-f]{12}$/);
    }
    const sampleHash = createHash('sha256').update('probe').digest('hex');
    expect(sampleHash.length).toBe(64);
  });
});
