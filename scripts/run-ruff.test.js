import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PYTHON_FILE_RE,
  RUFF_CONFIG_RE,
  RUFF_SHA256_LINUX_AMD64,
  RUFF_VERSION,
  parseRuffVersion,
  probeRuff,
  selectPythonFiles,
  touchesRuffConfig,
  touchesRuffTooling,
} from './lib/ruff.js';
import { archiveName, archiveUrl, DOWNLOAD_ATTEMPTS, downloadArchive, installRuff, verifySha256 } from './install-ruff.js';
import { allPythonFiles, resolveTargets } from './run-ruff.js';

const REPO_ROOT = join(import.meta.dirname, '..');

describe('pinned ruff', () => {
  const roots = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

  it('provisions from the pins: verifies the checksum before extraction and fails on a wrong one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ruff-'));
    roots.push(dir);
    const bytes = Buffer.from('not a real archive');
    const urls = [];
    const extract = vi.fn();
    await expect(installRuff({ dir, fetchArchive: async (u) => { urls.push(u); return bytes; }, extract })).rejects.toThrow(/checksum mismatch/);
    expect(extract).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'ruff-cache', archiveName()))).toBe(false);
    expect(urls).toEqual([archiveUrl()]);
    expect(archiveUrl()).toBe(`https://github.com/astral-sh/ruff/releases/download/${RUFF_VERSION}/${archiveName()}`);
    expect(() => verifySha256(bytes, createHash('sha256').update(bytes).digest('hex'))).not.toThrow();
    expect(RUFF_SHA256_LINUX_AMD64).toMatch(/^[0-9a-f]{64}$/);
  });

  it('caches the verified archive and re-verifies SHA-256 on cache hits before extraction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ruff-cache-'));
    roots.push(dir);
    const bytes = Buffer.from('valid-archive-payload');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const fetchArchive = vi.fn(async () => bytes);
    const extract = vi.fn();

    const binDir = await installRuff({ dir, fetchArchive, extract, expectedSha256: digest });
    const cachedArchive = join(dir, 'ruff-cache', archiveName());
    expect(binDir).toBe(join(dir, 'ruff-bin'));
    expect(fetchArchive).toHaveBeenCalledTimes(1);
    expect(extract).toHaveBeenCalledWith(cachedArchive, binDir);
    expect(readFileSync(cachedArchive)).toEqual(bytes);

    // Second run reuses the cached archive without downloading and still verifies its checksum.
    fetchArchive.mockClear();
    extract.mockClear();
    await installRuff({ dir, fetchArchive, extract, expectedSha256: digest });
    expect(fetchArchive).not.toHaveBeenCalled();
    expect(extract).toHaveBeenCalledWith(cachedArchive, binDir);

    // Tampered or corrupted cache entry fails closed before extraction.
    writeFileSync(cachedArchive, Buffer.from('tampered-archive'));
    extract.mockClear();
    await expect(installRuff({ dir, fetchArchive, extract, expectedSha256: digest })).rejects.toThrow(/checksum mismatch/);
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
      const bytes = await downloadArchive('https://example.com/ruff.tar.gz', { fetchImpl, sleep, baseDelayMs: 10 });
      expect(bytes.toString()).toBe('archive');
      expect(fetchImpl).toHaveBeenCalledTimes(4);
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([10, 20, 40]);
    });

    it('fails at once on a non-transient status', async () => {
      const fetchImpl = scripted(statusResponse(404), okResponse('never'));
      await expect(downloadArchive('https://example.com/ruff.tar.gz', { fetchImpl, sleep })).rejects.toThrow('download failed: 404');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it('gives up after the bounded attempts with the last failure', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const fetchImpl = scripted(...Array.from({ length: DOWNLOAD_ATTEMPTS + 1 }, () => statusResponse(503)));
      await expect(downloadArchive('https://example.com/ruff.tar.gz', { fetchImpl, sleep })).rejects.toThrow('download failed: 503');
      expect(fetchImpl).toHaveBeenCalledTimes(DOWNLOAD_ATTEMPTS);
      expect(sleep).toHaveBeenCalledTimes(DOWNLOAD_ATTEMPTS - 1);
    });
  });

  it('keeps the pins out of the CI workflow and caches the archive rather than the binary', () => {
    const ci = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).not.toContain(RUFF_SHA256_LINUX_AMD64);
    expect(ci).toContain('node scripts/install-ruff.js');
    expect(ci).toContain('${{ runner.temp }}/ruff-cache');
    expect(ci).not.toContain('${{ runner.temp }}/ruff-bin');
  });

  it('parses the version from `ruff --version` output', () => {
    expect(parseRuffVersion('ruff 0.17.6\n')).toBe('0.17.6');
    expect(parseRuffVersion('ruff 0.17.6 (abc1234 2026-04-01)\n')).toBe('0.17.6');
    expect(parseRuffVersion('')).toBeNull();
    expect(parseRuffVersion('ruff: command not found')).toBeNull();
  });

  it('is unavailable with a reason when no binary answers, or a different version does', () => {
    const none = probeRuff({ env: {}, run: () => null });
    expect(none.ok).toBe(false);
    expect(none.reason).toBe(`no ruff at PATH (need ${RUFF_VERSION})`);

    const missingEnv = probeRuff({ env: { RUFF_BIN: '/opt/bin/ruff' }, run: () => null });
    expect(missingEnv).toEqual({ ok: false, bin: '/opt/bin/ruff', reason: `no ruff at RUFF_BIN (need ${RUFF_VERSION})` });

    const other = probeRuff({ env: {}, run: () => 'ruff 0.14.0\n' });
    expect(other).toEqual({ ok: false, bin: 'ruff', reason: `found ruff 0.14.0, not the pinned ${RUFF_VERSION}` });
  });

  it('is available from RUFF_BIN when it reports the pinned version', () => {
    const seen = [];
    const run = (cmd, args) => {
      seen.push([cmd, ...args]);
      return `ruff ${RUFF_VERSION}\n`;
    };
    expect(probeRuff({ env: { RUFF_BIN: '/opt/tools/ruff' }, run }))
      .toEqual({ ok: true, bin: '/opt/tools/ruff', version: RUFF_VERSION });
    expect(seen).toEqual([['/opt/tools/ruff', '--version']]);
  });
});

describe('Python file selection', () => {
  it('recognizes .py paths and excludes known-bad ruff fixtures', () => {
    expect(PYTHON_FILE_RE.test('scripts/ml/_runner_common.py')).toBe(true);
    expect(PYTHON_FILE_RE.test('scripts/run-ruff.js')).toBe(false);
    expect(selectPythonFiles([
      'scripts/ml/_runner_common.py',
      'server/services/codeAnimation/blenderStarter.py',
      'server/lib/darwinAgentSupervisor.py',
      'scripts/lib/darwinTestProcesses.py',
      'scripts/fixtures/ltx_prompt_encoding.py',
      'scripts/fixtures/ruff/undefined-name.py',
      'scripts/run-ruff.js',
      'docs/README.md',
    ])).toEqual([
      'scripts/ml/_runner_common.py',
      'server/services/codeAnimation/blenderStarter.py',
      'server/lib/darwinAgentSupervisor.py',
      'scripts/lib/darwinTestProcesses.py',
      'scripts/fixtures/ltx_prompt_encoding.py',
    ]);
  });

  it('lints every tracked eligible Python file in full mode and only changed ones in files mode', () => {
    const full = resolveTargets({ env: { CI_LINT_MODE: 'full' } });
    expect(full).toEqual(allPythonFiles());
    expect(full).toEqual(expect.arrayContaining([
      'scripts/ml/_runner_common.py',
      'server/services/codeAnimation/blenderStarter.py',
      'server/lib/darwinAgentSupervisor.py',
      'scripts/lib/darwinTestProcesses.py',
    ]));
    expect(full.some((path) => path.startsWith('scripts/fixtures/ruff/'))).toBe(false);

    expect(resolveTargets({
      env: {
        CI_LINT_MODE: 'files',
        CI_LINT_FILES: JSON.stringify([
          'client/src/App.jsx',
          'server/services/rigging/autoSkinWorker.py',
        ]),
      },
    })).toEqual(['server/services/rigging/autoSkinWorker.py']);

    expect(RUFF_CONFIG_RE.test('ruff.toml')).toBe(true);
    expect(RUFF_CONFIG_RE.test('server/ruff.toml')).toBe(false);
    expect(touchesRuffConfig(['ruff.toml'])).toBe(true);
    expect(touchesRuffConfig(['scripts/ml/_runner_common.py'])).toBe(false);
    expect(resolveTargets({
      env: {
        CI_LINT_MODE: 'files',
        CI_LINT_FILES: JSON.stringify(['ruff.toml']),
      },
    })).toEqual(allPythonFiles());

    const untracked = 'scripts/ml/untracked_preview.py';
    expect(resolveTargets({
      env: {
        CI_LINT_MODE: 'files',
        CI_LINT_FILES: JSON.stringify([
          'ruff.toml',
          untracked,
          'scripts/ml/_runner_common.py',
          'scripts/fixtures/ruff/undefined-name.py',
        ]),
      },
    })).toEqual([...new Set([...allPythonFiles(), untracked])].sort());

    for (const file of [
      'scripts/lib/ruff.js',
      'scripts/lib/ciToolArchive.js',
      'scripts/install-ruff.js',
      'scripts/run-ruff.js',
      'scripts/fixtures/ruff/undefined-name.py',
    ]) {
      expect(touchesRuffTooling([file]), file).toBe(true);
      const targets = resolveTargets({
        env: { CI_LINT_MODE: 'files', CI_LINT_FILES: JSON.stringify([file]) },
      });
      expect(targets, file).toEqual(allPythonFiles());
      expect(targets, file).not.toContain('scripts/fixtures/ruff/undefined-name.py');
    }
    expect(touchesRuffTooling(['scripts/run-shellcheck.js', 'ruff.toml'])).toBe(false);
    expect(resolveTargets({
      env: {
        CI_LINT_MODE: 'files',
        CI_LINT_FILES: JSON.stringify([
          'scripts/lib/ruff.js',
          untracked,
          'scripts/fixtures/ruff/undefined-name.py',
        ]),
      },
    })).toEqual([...new Set([...allPythonFiles(), untracked])].sort());
  });

  it('takes explicit positional paths relative to cwd for the known-bad fixture proof', () => {
    expect(resolveTargets({
      argv: ['scripts/fixtures/ruff/undefined-name.py'],
      cwd: REPO_ROOT,
      env: { CI_LINT_MODE: 'full' },
    })).toEqual(['scripts/fixtures/ruff/undefined-name.py']);
    expect(resolveTargets({
      argv: ['scripts/fixtures/ruff/undefined-name.py'],
      cwd: REPO_ROOT,
      env: { CI_LINT_MODE: 'files', CI_LINT_FILES: JSON.stringify(['scripts/run-ruff.js']) },
    })).toEqual(['scripts/fixtures/ruff/undefined-name.py']);
  });
});
