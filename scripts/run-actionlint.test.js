import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ACTIONLINT_SHA256_LINUX_AMD64, ACTIONLINT_VERSION, parseActionlintVersion, probeActionlint, selectWorkflowFiles, touchesActionlintTooling } from './lib/actionlint.js';
import { archiveName, archiveUrl, DOWNLOAD_ATTEMPTS, downloadArchive, installActionlint, verifySha256 } from './install-actionlint.js';
import { allWorkflowFiles, resolveTargets } from './run-actionlint.js';

const REPO_ROOT = join(import.meta.dirname, '..');

describe('pinned actionlint', () => {
  const roots = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

  it('provisions from the pins: verifies the checksum before extraction and fails on a wrong one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'actionlint-'));
    roots.push(dir);
    const bytes = Buffer.from('not a real archive');
    const urls = [];
    const extract = vi.fn();
    await expect(installActionlint({ dir, fetchArchive: async (u) => { urls.push(u); return bytes; }, extract })).rejects.toThrow(/checksum mismatch/);
    expect(extract).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'actionlint-cache', archiveName()))).toBe(false);
    expect(urls).toEqual([archiveUrl()]);
    expect(archiveUrl()).toContain(`v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz`);
    expect(() => verifySha256(bytes, createHash('sha256').update(bytes).digest('hex'))).not.toThrow();
    expect(ACTIONLINT_SHA256_LINUX_AMD64).toMatch(/^[0-9a-f]{64}$/);
  });

  it('caches the verified archive and re-verifies SHA-256 on cache hits before extraction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'actionlint-cache-'));
    roots.push(dir);
    const bytes = Buffer.from('valid-archive-payload');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const fetchArchive = vi.fn(async () => bytes);
    const extract = vi.fn();

    const binDir = await installActionlint({ dir, fetchArchive, extract, expectedSha256: digest });
    const cachedArchive = join(dir, 'actionlint-cache', archiveName());
    expect(binDir).toBe(join(dir, 'actionlint-bin'));
    expect(fetchArchive).toHaveBeenCalledTimes(1);
    expect(extract).toHaveBeenCalledWith(cachedArchive, binDir);
    expect(readFileSync(cachedArchive)).toEqual(bytes);

    // Second run reuses the cached archive without downloading and still verifies its checksum.
    fetchArchive.mockClear();
    extract.mockClear();
    await installActionlint({ dir, fetchArchive, extract, expectedSha256: digest });
    expect(fetchArchive).not.toHaveBeenCalled();
    expect(extract).toHaveBeenCalledWith(cachedArchive, binDir);

    // Tampered or corrupted cache entry fails closed before extraction.
    writeFileSync(cachedArchive, Buffer.from('tampered-archive'));
    extract.mockClear();
    await expect(installActionlint({ dir, fetchArchive, extract, expectedSha256: digest })).rejects.toThrow(/checksum mismatch/);
    expect(fetchArchive).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
  });

  describe('archive download', () => {
    const okResponse = (text) => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(text).buffer });
    const statusResponse = (status) => ({ ok: false, status, arrayBuffer: async () => new ArrayBuffer(0) });
    const scripted = (...steps) => vi.fn(async () => {
      const step = steps.shift();
      if (step instanceof Error) throw step;
      return step;
    });
    const sleep = vi.fn(async () => {});
    afterEach(() => { sleep.mockClear(); vi.restoreAllMocks(); });

    it('rides out transient 5xx, 429 and network failures with backoff', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const fetchImpl = scripted(statusResponse(500), new TypeError('fetch failed'), statusResponse(429), okResponse('archive'));
      const bytes = await downloadArchive('https://example.com/a.tgz', { fetchImpl, sleep, baseDelayMs: 10 });
      expect(bytes.toString()).toBe('archive');
      expect(fetchImpl).toHaveBeenCalledTimes(4);
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([10, 20, 40]);
    });

    it('fails at once on a non-transient status', async () => {
      const fetchImpl = scripted(statusResponse(404), okResponse('never'));
      await expect(downloadArchive('https://example.com/a.tgz', { fetchImpl, sleep })).rejects.toThrow('download failed: 404');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it('gives up after the bounded attempts with the last failure', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const fetchImpl = scripted(...Array.from({ length: DOWNLOAD_ATTEMPTS + 1 }, () => statusResponse(503)));
      await expect(downloadArchive('https://example.com/a.tgz', { fetchImpl, sleep })).rejects.toThrow('download failed: 503');
      expect(fetchImpl).toHaveBeenCalledTimes(DOWNLOAD_ATTEMPTS);
      expect(sleep).toHaveBeenCalledTimes(DOWNLOAD_ATTEMPTS - 1);
    });
  });

  it('keeps the pins out of the CI workflow and caches the archive rather than the binary', () => {
    const ci = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).not.toContain(ACTIONLINT_SHA256_LINUX_AMD64);
    expect(ci).toContain('run: node scripts/install-actionlint.js');
    expect(ci).toContain('${{ runner.temp }}/actionlint-cache');
    expect(ci).not.toContain('${{ runner.temp }}/actionlint-bin');
    expect(ci).not.toContain('ACTIONLINT_CACHE_HIT');
    const cacheKeys = ci.match(/key: actionlint-archive-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-[^\n]+/g) ?? [];
    expect(cacheKeys).toHaveLength(2);
    for (const key of cacheKeys) {
      expect(key).toContain("hashFiles('scripts/lib/actionlint.js', 'scripts/install-actionlint.js')");
    }
  });

  it('parses the bare version from the first line of `actionlint -version`', () => {
    expect(parseActionlintVersion('1.7.12\nabc123\nbuilt with go1.26.3 compiler\n')).toBe('1.7.12');
    expect(parseActionlintVersion('')).toBeNull();
    expect(parseActionlintVersion('actionlint: command not found')).toBeNull();
  });

  // The probe decides whether pregate offers the stage or reports it as not
  // covered, so each unavailable state needs its own reason.
  it('is unavailable with a reason when no binary answers, or a different version does', () => {
    const none = probeActionlint({ env: {}, run: () => null });
    expect(none.ok).toBe(false);
    expect(none.reason).toMatch(/need 1\.7\.12/);

    const other = probeActionlint({ env: {}, run: (cmd) => (cmd === 'actionlint' ? '1.6.0\n' : '0.11.0') });
    expect(other).toMatchObject({ ok: false, reason: 'found actionlint 1.6.0, not the pinned 1.7.12' });
  });

  it('is unavailable when shellcheck is missing, since its shell checks would silently not run', () => {
    const run = (cmd) => (cmd === 'actionlint' ? `${ACTIONLINT_VERSION}\n` : null);
    expect(probeActionlint({ env: {}, run })).toMatchObject({ ok: false, reason: expect.stringMatching(/shellcheck is not on PATH/) });
  });

  it('is available from ACTIONLINT_BIN when it reports the pinned version and shellcheck exists', () => {
    const seen = [];
    const run = (cmd) => {
      seen.push(cmd);
      return cmd === '/opt/tools/actionlint' ? `${ACTIONLINT_VERSION}\n` : 'ShellCheck - shell script analysis tool\nversion: 0.11.0\n';
    };
    expect(probeActionlint({ env: { ACTIONLINT_BIN: '/opt/tools/actionlint' }, run }))
      .toEqual({ ok: true, bin: '/opt/tools/actionlint', version: ACTIONLINT_VERSION, shellcheckVersion: '0.11.0' });
    expect(seen).toEqual(['/opt/tools/actionlint', 'shellcheck']);
  });
});

describe('workflow file selection', () => {
  it('keeps only top-level workflow YAML, never other .github files or nested paths', () => {
    expect(selectWorkflowFiles([
      '.github/workflows/ci.yml',
      '.github/workflows/release.yml',
      '.github/workflows/nested/x.yml',
      '.github/dependabot.yml',
      'docs/workflows/ci.yml',
      'scripts/run-actionlint.js',
    ])).toEqual(['.github/workflows/ci.yml', '.github/workflows/release.yml']);
  });

  it('lints every committed workflow in full mode and only the changed ones in files mode', () => {
    const full = resolveTargets({ env: { CI_LINT_MODE: 'full' } });
    expect(full).toEqual(expect.arrayContaining(['.github/workflows/ci.yml', '.github/workflows/release.yml']));
    expect(full.every((path) => path.startsWith('.github/workflows/'))).toBe(true);

    expect(resolveTargets({ env: { CI_LINT_MODE: 'files', CI_LINT_FILES: JSON.stringify(['client/src/App.jsx', '.github/workflows/ci.yml']) } }))
      .toEqual(['.github/workflows/ci.yml']);
  });

  it('expands files mode to every committed workflow when actionlint tooling changes', () => {
    const toolingFiles = [
      'scripts/lib/actionlint.js',
      'scripts/lib/ciToolArchive.js',
      'scripts/install-actionlint.js',
      'scripts/run-actionlint.js',
      'scripts/fixtures/actionlint/runner-context-in-job-env.yml',
    ];
    for (const file of toolingFiles) {
      expect(touchesActionlintTooling([file]), file).toBe(true);
      expect(resolveTargets({ env: { CI_LINT_MODE: 'files', CI_LINT_FILES: JSON.stringify([file]) } }), file)
        .toEqual(allWorkflowFiles());
    }
    expect(touchesActionlintTooling(['scripts/run-shellcheck.js', '.github/workflows/ci.yml'])).toBe(false);

    const extraWorkflow = '.github/workflows/untracked-preview.yml';
    expect(resolveTargets({
      env: {
        CI_LINT_MODE: 'files',
        CI_LINT_FILES: JSON.stringify(['scripts/lib/actionlint.js', extraWorkflow, '.github/workflows/ci.yml']),
      },
    })).toEqual([...new Set([...allWorkflowFiles(), extraWorkflow])].sort());
  });

  it('takes explicit paths relative to the working directory, for the known-bad fixture proof', () => {
    expect(resolveTargets({ argv: ['scripts/fixtures/actionlint/runner-context-in-job-env.yml'], cwd: REPO_ROOT, env: { CI_LINT_MODE: 'full' } }))
      .toEqual(['scripts/fixtures/actionlint/runner-context-in-job-env.yml']);
    expect(resolveTargets({
      argv: ['scripts/fixtures/actionlint/runner-context-in-job-env.yml'],
      cwd: REPO_ROOT,
      env: { CI_LINT_MODE: 'files', CI_LINT_FILES: JSON.stringify(['scripts/run-actionlint.js']) },
    })).toEqual(['scripts/fixtures/actionlint/runner-context-in-job-env.yml']);
  });
});
