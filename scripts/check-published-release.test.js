import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  checkPublishedRelease,
  isPublishedStableRelease,
  runCheckPublishedRelease,
} from './check-published-release.js';

const REPO = 'atomantic/PortOS';
const TAG = 'v1.2.3';
const SCRIPT_PATH = join(import.meta.dirname, 'check-published-release.js');

describe('isPublishedStableRelease', () => {
  it('accepts a published stable release payload', () => {
    expect(isPublishedStableRelease({
      isDraft: false,
      isPrerelease: false,
      publishedAt: '2026-12-22T00:00:00Z',
    })).toBe(true);
  });

  it.each([
    ['draft release', { isDraft: true, isPrerelease: false, publishedAt: '2026-12-22T00:00:00Z' }],
    ['prerelease', { isDraft: false, isPrerelease: true, publishedAt: '2026-12-22T00:00:00Z' }],
    ['null publishedAt', { isDraft: false, isPrerelease: false, publishedAt: null }],
    ['empty publishedAt', { isDraft: false, isPrerelease: false, publishedAt: '' }],
    ['whitespace publishedAt', { isDraft: false, isPrerelease: false, publishedAt: '   ' }],
    ['null payload', null],
    ['array payload', []],
  ])('rejects %s', (_label, payload) => {
    expect(isPublishedStableRelease(payload)).toBe(false);
  });
});

describe('checkPublishedRelease', () => {
  it('returns exists=true for a published stable release', () => {
    const runGh = vi.fn(() => ({
      status: 0,
      stdout: JSON.stringify({
        isDraft: false,
        isPrerelease: false,
        publishedAt: '2026-12-22T00:00:00Z',
      }),
      stderr: '',
    }));

    expect(checkPublishedRelease({ repo: REPO, tag: TAG, runGh })).toEqual({
      ok: true,
      exists: true,
      reason: `release ${TAG} is already published`,
    });
    expect(runGh).toHaveBeenCalledWith(REPO, TAG);
  });

  it.each([
    ['release not found', 'release not found\n'],
    ['HTTP 404', 'gh: Not Found (HTTP 404)\n'],
    ['case-insensitive missing message', 'Release Not Found\n'],
  ])('returns exists=false when gh fails with %s', (_label, stderr) => {
    const runGh = vi.fn(() => ({ status: 1, stdout: '', stderr }));

    expect(checkPublishedRelease({ repo: REPO, tag: TAG, runGh })).toEqual({
      ok: true,
      exists: false,
      reason: `release ${TAG} does not exist yet`,
    });
  });

  it.each([
    ['draft release', { isDraft: true, isPrerelease: false, publishedAt: '' }],
    ['prerelease', { isDraft: false, isPrerelease: true, publishedAt: '2026-12-22T00:00:00Z' }],
    ['unpublished timestamp', { isDraft: false, isPrerelease: false, publishedAt: '' }],
  ])('fails closed on %s instead of reporting missing', (_label, payload) => {
    const runGh = vi.fn(() => ({
      status: 0,
      stdout: JSON.stringify(payload),
      stderr: '',
    }));

    const result = checkPublishedRelease({ repo: REPO, tag: TAG, runGh });
    expect(result.ok).toBe(false);
    expect(result.exists).toBeNull();
    expect(result.reason).toContain('not stable and published');
  });

  it.each([
    ['5xx server error', { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway\n' }],
    ['403 rate limit', { status: 1, stdout: '', stderr: 'HTTP 403: API rate limit exceeded\n' }],
    ['network error', { status: 1, stdout: '', stderr: 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host\n' }],
    ['empty stderr non-zero exit', { status: 1, stdout: '', stderr: '' }],
    ['spawn error', { status: null, stdout: '', stderr: '', error: new Error('spawnSync gh ENOENT') }],
  ])('fails closed on %s', (_label, ghResult) => {
    const runGh = vi.fn(() => ghResult);

    const result = checkPublishedRelease({ repo: REPO, tag: TAG, runGh });
    expect(result.ok).toBe(false);
    expect(result.exists).toBeNull();
    expect(result.reason).toContain(`Failed to check release ${TAG}`);
  });

  it.each([
    ['invalid JSON', '<html>502 Bad Gateway</html>'],
    ['empty stdout', ''],
    ['JSON null', 'null'],
    ['JSON array', '[]'],
  ])('fails closed on %s', (_label, stdout) => {
    const runGh = vi.fn(() => ({ status: 0, stdout, stderr: '' }));

    const result = checkPublishedRelease({ repo: REPO, tag: TAG, runGh });
    expect(result.ok).toBe(false);
    expect(result.exists).toBeNull();
    expect(result.reason).toContain('Failed to parse release');
  });

  it.each([
    ['missing repository', { repo: '', tag: TAG }],
    ['whitespace repository', { repo: '   ', tag: TAG }],
    ['missing release tag', { repo: REPO, tag: '' }],
    ['whitespace release tag', { repo: REPO, tag: '  ' }],
  ])('fails closed on %s before invoking gh', (_label, inputs) => {
    const runGh = vi.fn();

    const result = checkPublishedRelease({ ...inputs, runGh });
    expect(result.ok).toBe(false);
    expect(result.exists).toBeNull();
    expect(runGh).not.toHaveBeenCalled();
  });
});

describe('runCheckPublishedRelease', () => {
  it('writes exists=true and exits 0 for a stable release', () => {
    const writeOutput = vi.fn();
    const log = vi.fn();
    const logError = vi.fn();

    const { exitCode } = runCheckPublishedRelease({
      env: { GITHUB_REPOSITORY: REPO, RELEASE_TAG: TAG },
      runGh: () => ({
        status: 0,
        stdout: JSON.stringify({ isDraft: false, isPrerelease: false, publishedAt: '2026-12-22T00:00:00Z' }),
        stderr: '',
      }),
      writeOutput,
      log,
      logError,
    });

    expect(exitCode).toBe(0);
    expect(writeOutput).toHaveBeenCalledWith('exists', true);
    expect(logError).not.toHaveBeenCalled();
  });

  it('writes exists=false and exits 0 on 404', () => {
    const writeOutput = vi.fn();
    const log = vi.fn();
    const logError = vi.fn();

    const { exitCode } = runCheckPublishedRelease({
      env: { GITHUB_REPOSITORY: REPO, RELEASE_TAG: TAG },
      runGh: () => ({ status: 1, stdout: '', stderr: 'HTTP 404: Not Found' }),
      writeOutput,
      log,
      logError,
    });

    expect(exitCode).toBe(0);
    expect(writeOutput).toHaveBeenCalledWith('exists', false);
    expect(logError).not.toHaveBeenCalled();
  });

  it('emits ::error::, writes no exists output, and exits 1 on failure', () => {
    const writeOutput = vi.fn();
    const log = vi.fn();
    const logError = vi.fn();

    const { exitCode } = runCheckPublishedRelease({
      env: { GITHUB_REPOSITORY: REPO, RELEASE_TAG: TAG },
      runGh: () => ({ status: 1, stdout: '', stderr: 'HTTP 503\nService Unavailable' }),
      writeOutput,
      log,
      logError,
    });

    expect(exitCode).toBe(1);
    expect(writeOutput).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('❌ check published release:'));
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^::error::Failed to check release v1\.2\.3: HTTP 503 Service Unavailable$/));
  });
});

describe('check-published-release CLI', () => {
  const runCli = (ghScript) => {
    const dir = mkdtempSync(join(tmpdir(), 'check-published-release-'));
    try {
      const binDir = join(dir, 'bin');
      const outputFile = join(dir, 'github-output');
      writeFileSync(outputFile, '');
      const ghBin = join(dir, 'gh');
      writeFileSync(ghBin, `#!/bin/sh\n${ghScript}\n`);
      chmodSync(ghBin, 0o755);

      const res = spawnSync(process.execPath, [SCRIPT_PATH], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}${delimiter}${binDir}${delimiter}${process.env.PATH || ''}`,
          GITHUB_REPOSITORY: REPO,
          RELEASE_TAG: TAG,
          GITHUB_OUTPUT: outputFile,
        },
      });
      return {
        status: res.status,
        stdout: res.stdout,
        stderr: res.stderr,
        output: readFileSync(outputFile, 'utf8'),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it.skipIf(process.platform === 'win32')('writes exists=false to GITHUB_OUTPUT on 404', () => {
    const res = runCli('echo "release not found" >&2\nexit 1');
    expect(res.status).toBe(0);
    expect(res.output).toBe('exists=false\n');
  });

  it.skipIf(process.platform === 'win32')('exits 1 with ::error:: and no GITHUB_OUTPUT on 502', () => {
    const res = runCli('echo "HTTP 502 Bad Gateway" >&2\nexit 1');
    expect(res.status).toBe(1);
    expect(res.output).toBe('');
    expect(res.stdout).toContain('::error::Failed to check release v1.2.3: HTTP 502 Bad Gateway');
  });
});
