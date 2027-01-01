import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// memoryBackend caches the selected backend in module scope, so each scenario
// re-imports the module fresh via vi.resetModules() + dynamic import. The four
// dependencies are mocked at the top; the db health result is driven per-test
// through the mocked checkHealth().

const checkHealth = vi.fn();
const ensureSchema = vi.fn();

vi.mock('../../lib/db.js', () => ({
  checkHealth: (...args) => checkHealth(...args),
  ensureSchema: (...args) => ensureSchema(...args),
}));

// Sentinel modules so we can assert which backend was selected without
// pulling in the real (DB/file) implementations.
vi.mock('./memory.js', () => ({ __backend: 'file', invalidateCaches: vi.fn() }));
vi.mock('./memoryDB.js', () => ({ __backend: 'postgres', invalidateCaches: vi.fn() }));
vi.mock('./memoryConfig.js', () => ({ DEFAULT_MEMORY_CONFIG: {} }));

const ORIGINAL_ENV = { ...process.env };

async function loadFresh() {
  vi.resetModules();
  return import('./memoryBackend.js');
}

describe('memoryBackend backend selection', () => {
  beforeEach(() => {
    checkHealth.mockReset();
    ensureSchema.mockReset();
    ensureSchema.mockResolvedValue(undefined);
    // Start each test from a clean env; individual tests opt in to flags.
    delete process.env.MEMORY_BACKEND;
    delete process.env.NODE_ENV;
    delete process.env.VITEST;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('selects PostgreSQL when MEMORY_BACKEND=postgres', async () => {
    process.env.MEMORY_BACKEND = 'postgres';
    const mod = await loadFresh();
    const name = await mod.ensureBackend();
    expect(name).toBe('postgres');
    expect(ensureSchema).toHaveBeenCalled();
    expect(checkHealth).not.toHaveBeenCalled();
  });

  it('honors the explicit MEMORY_BACKEND=file escape hatch even when Postgres is healthy', async () => {
    process.env.MEMORY_BACKEND = 'file';
    // Postgres is fully available — the explicit escape hatch must still win.
    checkHealth.mockResolvedValue({ connected: true, hasSchema: true });
    const mod = await loadFresh();
    const name = await mod.ensureBackend();
    expect(name).toBe('file');
    // Escape hatch short-circuits before any health probe.
    expect(checkHealth).not.toHaveBeenCalled();
  });

  it('auto-detects PostgreSQL when unset and the DB is healthy', async () => {
    checkHealth.mockResolvedValue({ connected: true, hasSchema: true });
    const mod = await loadFresh();
    const name = await mod.ensureBackend();
    expect(name).toBe('postgres');
    expect(ensureSchema).toHaveBeenCalled();
  });

  it('does NOT silently fall back to file when unset and Postgres is unavailable (non-test mode)', async () => {
    process.env.NODE_ENV = 'production';
    checkHealth.mockResolvedValue({ connected: false, hasSchema: false, error: 'ECONNREFUSED' });
    const mod = await loadFresh();
    await expect(mod.ensureBackend()).rejects.toThrow(/PostgreSQL is required/);
    expect(mod.getBackendName()).toBeNull();
  });

  it('answers an unreachable DB with 503 DATABASE_UNAVAILABLE on first use', async () => {
    process.env.NODE_ENV = 'production';
    checkHealth.mockResolvedValue({ connected: false, hasSchema: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not reachable, so features that use the database are unavailable. Start or repair it in Settings → Database, then retry.' });
    const mod = await loadFresh();
    const error = await mod.ensureBackend().catch((e) => e);
    expect(error.status).toBe(503);
    expect(error.code).toBe('DATABASE_UNAVAILABLE');
    expect(error.message).toBe('PostgreSQL is not reachable, so features that use the database are unavailable. Start or repair it in Settings → Database, then retry.');
    expect(error.message).not.toMatch(/setup:db|PGMODE/);
  });

  it('logs an unreachable DB at startup by its code, with the setup command and no Settings pointer', async () => {
    process.env.NODE_ENV = 'production';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      checkHealth.mockResolvedValue({ connected: false, hasSchema: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not reachable, so features that use the database are unavailable. Start or repair it in Settings → Database, then retry.' });
      const mod = await loadFresh();
      await mod.ensureBackend().catch(() => {});
      const lines = errorSpy.mock.calls.map(([line]) => String(line));
      expect(lines).toContainEqual(expect.stringContaining('unreachable (DATABASE_UNAVAILABLE)'));
      expect(lines).toContainEqual(expect.stringContaining('npm run setup:db'));
      expect(lines.join('\n')).not.toMatch(/Settings/);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('answers a restore in progress with 503 DATABASE_MAINTENANCE and no setup advice', async () => {
    process.env.NODE_ENV = 'production';
    checkHealth.mockResolvedValue({ connected: false, hasSchema: false, code: 'DATABASE_MAINTENANCE', error: 'Database restore in progress; retry after it finishes.' });
    const mod = await loadFresh();
    const error = await mod.ensureBackend().catch((e) => e);
    expect(error.status).toBe(503);
    expect(error.code).toBe('DATABASE_MAINTENANCE');
    expect(error.message).toBe('Database restore in progress; retry after it finishes.');
    expect(error.message).not.toMatch(/setup:db/);
  });

  it('keeps the setup message without a 503 status when the schema is missing (non-test mode)', async () => {
    process.env.NODE_ENV = 'production';
    checkHealth.mockResolvedValue({ connected: true, hasSchema: false });
    const mod = await loadFresh();
    const error = await mod.ensureBackend().catch((e) => e);
    expect(error.message).toMatch(/run `npm run setup:db`/);
    expect(error.status).toBeUndefined();
  });

  it('throws when unset and Postgres is connected but schema is missing (non-test mode)', async () => {
    process.env.NODE_ENV = 'production';
    checkHealth.mockResolvedValue({ connected: true, hasSchema: false });
    const mod = await loadFresh();
    await expect(mod.ensureBackend()).rejects.toThrow(/PostgreSQL is required/);
  });

  it('allows the file fallback in test mode when unset and Postgres is unavailable', async () => {
    process.env.NODE_ENV = 'test';
    checkHealth.mockResolvedValue({ connected: false, hasSchema: false, error: 'no db' });
    const mod = await loadFresh();
    const name = await mod.ensureBackend();
    expect(name).toBe('file');
  });

  it.each([['test', undefined], [undefined, '1'], ['development', '1']])('bypasses a healthy DB with NODE_ENV=%s and VITEST=%s', async (nodeEnv, vitest) => {
    // Regression guard: a developer's machine commonly has a live `portos` DB
    // running (federated to real peers). The test runner must never write to
    // it — fixture creation would pollute the DB and fan out to peers, and
    // cleanup tombstones would delete real records. Test mode must short-circuit
    // to the file backend BEFORE the health probe runs.
    if (nodeEnv !== undefined) process.env.NODE_ENV = nodeEnv;
    if (vitest !== undefined) process.env.VITEST = vitest;
    checkHealth.mockResolvedValue({ connected: true, hasSchema: true });
    const mod = await loadFresh();
    const name = await mod.ensureBackend();
    expect(name).toBe('file');
    expect(checkHealth).not.toHaveBeenCalled();
  });
});
