import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COS_RUNNER_TOKEN_ENV,
  COS_RUNNER_TOKEN_RELATIVE_PATH,
  ensureCosRunnerAuthToken,
  readCosRunnerAuthToken,
  withCosRunnerAuthHeaders,
} from './cosRunnerAuth.js';

describe('cosRunnerAuth', () => {
  const tempDirs = [];

  const makeTempDataDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'portos-cos-auth-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('provisions a 32-byte hex secret with mode 0600 and reuses it across restarts', () => {
    const dataDir = makeTempDataDir();
    expect(readCosRunnerAuthToken({ dataDir, env: {} })).toBeNull();

    const first = ensureCosRunnerAuthToken({ dataDir, env: {} });
    expect(first).toMatch(/^[a-f0-9]{64}$/);

    const tokenPath = join(dataDir, COS_RUNNER_TOKEN_RELATIVE_PATH);
    expect(readFileSync(tokenPath, 'utf8').trim()).toBe(first);
    if (process.platform !== 'win32') {
      expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    }

    const second = ensureCosRunnerAuthToken({ dataDir, env: {} });
    expect(second).toBe(first);
    expect(readCosRunnerAuthToken({ dataDir, env: {} })).toBe(first);
  });

  it('tightens loose permissions on an existing token file to 0600 on POSIX', () => {
    const dataDir = makeTempDataDir();
    const token = ensureCosRunnerAuthToken({ dataDir, env: {} });
    const tokenPath = join(dataDir, COS_RUNNER_TOKEN_RELATIVE_PATH);
    if (process.platform !== 'win32') {
      chmodSync(tokenPath, 0o644);
      expect(statSync(tokenPath).mode & 0o777).toBe(0o644);
    }
    expect(ensureCosRunnerAuthToken({ dataDir, env: {} })).toBe(token);
    if (process.platform !== 'win32') {
      expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    }
  });

  it('honors explicit environment variable override without writing to disk', () => {
    const dataDir = makeTempDataDir();
    const env = { [COS_RUNNER_TOKEN_ENV]: '  explicit-override-token  ' };
    expect(readCosRunnerAuthToken({ dataDir, env })).toBe('explicit-override-token');
    expect(ensureCosRunnerAuthToken({ dataDir, env })).toBe('explicit-override-token');
    expect(readCosRunnerAuthToken({ dataDir, env: {} })).toBeNull();
  });

  it('preserves an existing token file written by a concurrent peer', () => {
    const dataDir = makeTempDataDir();
    const existing = 'a'.repeat(64);
    const tokenPath = join(dataDir, COS_RUNNER_TOKEN_RELATIVE_PATH);
    ensureCosRunnerAuthToken({ dataDir, env: {} });
    writeFileSync(tokenPath, `${existing}\n`, { mode: 0o600 });

    expect(ensureCosRunnerAuthToken({ dataDir, env: {} })).toBe(existing);
  });

  it('merges Authorization: Bearer header for both plain objects and Headers instances', () => {
    const dataDir = makeTempDataDir();
    const token = ensureCosRunnerAuthToken({ dataDir, env: {} });

    expect(withCosRunnerAuthHeaders({ 'Content-Type': 'application/json' }, { dataDir, env: {} })).toEqual({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    });

    const headers = withCosRunnerAuthHeaders(new Headers({ 'X-Custom': '1' }), { dataDir, env: {} });
    expect(headers).toBeInstanceOf(Headers);
    expect(headers.get('X-Custom')).toBe('1');
    expect(headers.get('Authorization')).toBe(`Bearer ${token}`);
  });
});
