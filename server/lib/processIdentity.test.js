import { afterEach, describe, expect, it, vi } from 'vitest';
import { processLiveness, processStartedAt, processStartedAtAsync } from './processIdentity.js';

describe('processLiveness', () => {
  it('reports dead only for ESRCH; EPERM and other failures read as alive', () => {
    const failing = code => () => { throw Object.assign(new Error(code), { code }); };
    expect(processLiveness(42, { kill: failing('ESRCH') })).toBe('dead');
    expect(processLiveness(42, { kill: failing('EPERM') })).toBe('alive');
    expect(processLiveness(42, { kill: failing('EIO') })).toBe('alive');
    expect(processLiveness(42, { kill: () => true })).toBe('alive');
    expect(processLiveness(0)).toBe('dead');
    expect(processLiveness(1.5)).toBe('dead');
  });
  it('sees this process as alive', () => {
    expect(processLiveness(process.pid)).toBe('alive');
  });
});

describe('processStartedAt', () => {
  it('parses ps lstart output and the Windows ISO form', () => {
    expect(processStartedAt(7, { platform: 'darwin', run: () => 'Mon Jan  5 10:11:12 2026\n' })).toBe(Date.parse('Mon Jan  5 10:11:12 2026'));
    expect(processStartedAt(7, { platform: 'win32', run: () => '2026-01-05T10:11:12.0000000Z\r\n' })).toBe(Date.parse('2026-01-05T10:11:12Z'));
  });
  it('returns null when the probe fails or prints nothing', () => {
    expect(processStartedAt(7, { run: () => { throw new Error('boom'); } })).toBeNull();
    expect(processStartedAt(7, { run: () => '\n' })).toBeNull();
    expect(processStartedAt(-1)).toBeNull();
  });
  it('reads a stable start for the real current process', () => {
    const first = processStartedAt(process.pid);
    expect(Number.isFinite(first)).toBe(true);
    expect(processStartedAt(process.pid)).toBe(first);
  });
});

describe('ps environment', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('withholds server secrets from both probes', async () => {
    vi.stubEnv('PRIVACY_VAULT_KEY', 'vault');
    vi.stubEnv('PORTOS_API_TOKEN', 'session');
    const run = vi.fn(() => 'Mon Jan  5 10:11:12 2026\n');
    processStartedAt(7, { platform: 'darwin', run });
    await processStartedAtAsync(7, { platform: 'darwin', run });
    expect(run).toHaveBeenCalledTimes(2);
    for (const [, , { env }] of run.mock.calls) {
      expect(env).toMatchObject({ PATH: process.env.PATH, LC_ALL: 'C' });
      expect(env).not.toHaveProperty('PRIVACY_VAULT_KEY');
      expect(env).not.toHaveProperty('PORTOS_API_TOKEN');
    }
  });
});

describe('processStartedAtAsync', () => {
  it('parses ps lstart output and the Windows ISO form identically to processStartedAt', async () => {
    const darwinRun = vi.fn(async () => ({ stdout: 'Mon Jan  5 10:11:12 2026\n', stderr: '' }));
    expect(await processStartedAtAsync(7, { platform: 'darwin', run: darwinRun })).toBe(Date.parse('Mon Jan  5 10:11:12 2026'));
    expect(darwinRun).toHaveBeenCalledWith('ps', ['-o', 'lstart=', '-p', '7'], expect.objectContaining({
      encoding: 'utf8',
      timeout: 5000,
      env: expect.objectContaining({ LC_ALL: 'C' }),
    }));

    const winRun = vi.fn(async () => ({ stdout: '2026-01-05T10:11:12.0000000Z\r\n', stderr: '' }));
    expect(await processStartedAtAsync(7, { platform: 'win32', run: winRun })).toBe(Date.parse('2026-01-05T10:11:12Z'));
    expect(winRun).toHaveBeenCalledWith('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "(Get-Process -Id 7 -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')",
    ], { encoding: 'utf8', timeout: 5000 });

    // Also supports plain string output from injected run mocks.
    expect(await processStartedAtAsync(7, { platform: 'linux', run: async () => 'Mon Jan  5 10:11:12 2026\n' }))
      .toBe(Date.parse('Mon Jan  5 10:11:12 2026'));
  });

  it('returns null on probe failure, timeout, empty output, or invalid pid', async () => {
    expect(await processStartedAtAsync(7, { run: async () => { throw new Error('ETIMEDOUT'); } })).toBeNull();
    expect(await processStartedAtAsync(7, { run: () => { throw new Error('spawn ENOENT'); } })).toBeNull();
    expect(await processStartedAtAsync(7, { run: async () => ({ stdout: '\n' }) })).toBeNull();
    expect(await processStartedAtAsync(-1)).toBeNull();
    expect(await processStartedAtAsync(0)).toBeNull();
    expect(await processStartedAtAsync(1.5)).toBeNull();
  });

  it('reads the same stable start as processStartedAt for the real current process', async () => {
    const syncStart = processStartedAt(process.pid);
    const asyncStart = await processStartedAtAsync(process.pid);
    expect(Number.isFinite(asyncStart)).toBe(true);
    expect(asyncStart).toBe(syncStart);
  });
});
