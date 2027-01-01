/**
 * Executable coverage for the boot ORDER (#3451).
 *
 * These tests isolate phase ordering with injected steps. bootstrap.test.js
 * exercises the real bindings with isolated service dependencies.
 *
 * Assertions are on the recorded CALL SEQUENCE, not on "each step ran" — a
 * refactor that reorders two steps is exactly the regression this guards.
 * `await` vs fire-and-forget is asserted too, with deferred promises: several
 * steps are correct only because a later one waits (or deliberately doesn't).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  runPreRouteSequence,
  initCosAfterSpawner,
  armCommissionScheduler,
  gateOnDatabase,
  requireDatabaseConnection,
  runDbAndCatalogMigrations,
  warmMandatoryStores,
  runDatabasePhase,
  runPostRouteSequence,
  runPostListenSequence,
  gateStepsForSmokeBoot
} from './bootstrapSequence.js';

/** Records the order steps run in. `impl` lets a step return a value/promise. */
const createRecorder = () => {
  const calls = [];
  const step = (name, impl) => vi.fn((...args) => {
    calls.push(name);
    return impl ? impl(...args) : undefined;
  });
  return { calls, step };
};

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Pre-attached no-op catch would swallow the rejection the code under test
  // must handle, so callers reject only where the sequence has a handler.
  return { promise, resolve, reject };
};

/** Let every already-queued microtask + promise continuation drain. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runPreRouteSequence — pre-route boot order', () => {
  const buildDeps = (recorder, overrides = {}) => {
    const { step } = recorder;
    return {
      awaitDatabase: step('awaitDatabase', () => Promise.resolve()),
      applyDataMigrations: step('applyDataMigrations', () => Promise.resolve()),
      loadUsage: step('loadUsage', () => Promise.resolve()),
      verifyCollections: step('verifyCollections', () => Promise.resolve()),
      createToolkit: step('createToolkit', () => ({ id: 'toolkit' })),
      registerToolkitShims: step('registerToolkitShims'),
      warmProviders: step('warmProviders', () => Promise.resolve([])),
      ensureLocalLlmBackend: step('ensureLocalLlmBackend'),
      registerRunners: step('registerRunners'),
      initAutoFixer: step('initAutoFixer'),
      initTaskLearning: step('initTaskLearning'),
      startSpawner: step('startSpawner', () => Promise.resolve()),
      ...overrides
    };
  };

  it('runs every step exactly once, in the documented order', async () => {
    const recorder = createRecorder();
    await runPreRouteSequence(buildDeps(recorder));
    expect(recorder.calls).toEqual([
      'awaitDatabase',
      'applyDataMigrations',
      'loadUsage',
      'verifyCollections',
      'createToolkit',
      'registerToolkitShims',
      'warmProviders',
      'ensureLocalLlmBackend',
      'registerRunners',
      'initAutoFixer',
      'initTaskLearning',
      'startSpawner'
    ]);
  });

  it('under the boot smoke (#8343), migrates and builds the toolkit but starts no local LLM, auto-fixer, or spawner', async () => {
    const recorder = createRecorder();
    const { spawnerReady } = await runPreRouteSequence(gateStepsForSmokeBoot(buildDeps(recorder), 'preRoute', true));
    await spawnerReady;
    expect(recorder.calls).toEqual([
      'awaitDatabase',
      'applyDataMigrations',
      'loadUsage',
      'verifyCollections',
      'createToolkit',
      'registerToolkitShims',
      'warmProviders',
      'registerRunners',
      'initTaskLearning'
    ]);
  });

  it('returns the constructed toolkit and a spawner promise', async () => {
    const recorder = createRecorder();
    const { aiToolkit, spawnerReady } = await runPreRouteSequence(buildDeps(recorder));
    expect(aiToolkit).toEqual({ id: 'toolkit' });
    await expect(spawnerReady).resolves.toBeUndefined();
  });

  it('hands the SAME toolkit instance to the shims, the provider warm, and the runners', async () => {
    const recorder = createRecorder();
    const deps = buildDeps(recorder);
    const { aiToolkit } = await runPreRouteSequence(deps);
    expect(deps.registerToolkitShims).toHaveBeenCalledWith(aiToolkit);
    expect(deps.warmProviders).toHaveBeenCalledWith(aiToolkit);
    expect(deps.registerRunners).toHaveBeenCalledWith(aiToolkit);
  });

  it('awaits the data migrations before the toolkit reads its config files', async () => {
    const recorder = createRecorder();
    const gate = deferred();
    const deps = buildDeps(recorder, {
      applyDataMigrations: recorder.step('applyDataMigrations', () => gate.promise)
    });
    const done = runPreRouteSequence(deps);
    await flush();
    // The toolkit reads stage-config.json / providers.json — a migration that
    // hasn't landed yet means "Stage X not found" on an updated install.
    expect(recorder.calls).toEqual(['awaitDatabase', 'applyDataMigrations']);
    gate.resolve();
    await done;
    expect(recorder.calls.indexOf('loadUsage')).toBeGreaterThan(recorder.calls.indexOf('applyDataMigrations'));
    expect(recorder.calls).toContain('createToolkit');
  });

  it('awaits usage loading after migrations before continuing startup', async () => {
    const recorder = createRecorder();
    const gate = deferred();
    const deps = buildDeps(recorder, {
      loadUsage: recorder.step('loadUsage', () => gate.promise)
    });
    const done = runPreRouteSequence(deps);
    await flush();
    expect(recorder.calls).toEqual(['awaitDatabase', 'applyDataMigrations', 'loadUsage']);
    gate.resolve();
    await done;
    expect(recorder.calls).toContain('verifyCollections');
  });

  it('awaits the provider warm before registering runners', async () => {
    const recorder = createRecorder();
    const gate = deferred();
    const deps = buildDeps(recorder, {
      warmProviders: recorder.step('warmProviders', () => gate.promise)
    });
    const done = runPreRouteSequence(deps);
    await flush();
    expect(recorder.calls).not.toContain('registerRunners');
    gate.resolve([]);
    await done;
    expect(recorder.calls).toContain('registerRunners');
  });

  it('keeps booting when the migration run and the collection check both fail', async () => {
    const recorder = createRecorder();
    const deps = buildDeps(recorder, {
      applyDataMigrations: recorder.step('applyDataMigrations', () => Promise.reject(new Error('migrations exploded'))),
      verifyCollections: recorder.step('verifyCollections', () => Promise.reject(new Error('schema drift')))
    });
    await expect(runPreRouteSequence(deps)).resolves.toMatchObject({ aiToolkit: { id: 'toolkit' } });
    // A noisy log the user can act on beats a server that refuses to start.
    expect(recorder.calls).toContain('createToolkit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Migration run failed at startup'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Collection version check failed at startup'));
  });

  it('resolves spawnerReady even when the spawner fails, so CoS init is never blocked', async () => {
    const recorder = createRecorder();
    const deps = buildDeps(recorder, {
      startSpawner: recorder.step('startSpawner', () => Promise.reject(new Error('spawner down')))
    });
    const { spawnerReady } = await runPreRouteSequence(deps);
    await expect(spawnerReady).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Failed to initialize spawner'));
  });

  it('does not reach the toolkit itself — every touch goes through an injected step', async () => {
    // AGENTS.md "No cold-bootstrap LLM calls": the sequence may construct and
    // hand off the toolkit, never dispatch a run through it.
    const executeRun = vi.fn();
    const recorder = createRecorder();
    const deps = buildDeps(recorder, {
      createToolkit: recorder.step('createToolkit', () => ({
        services: { runner: { executeRun }, providers: { executeRun }, prompts: { executeRun } }
      }))
    });
    await runPreRouteSequence(deps);
    expect(executeRun).not.toHaveBeenCalled();
  });
});

describe('waiting for PostgreSQL before the first step that reads it', () => {
  const down = { connected: false, error: 'ECONNREFUSED' };
  // A fake clock: sleeping is what moves time, so the retry window elapses instantly.
  const fakeClock = () => {
    let timeMs = 0;
    return { sleep: vi.fn(async (ms) => { timeMs += ms; }), now: () => timeMs };
  };

  const bootDeps = (recorder, database) => {
    const { step } = recorder;
    return {
      awaitDatabase: () => requireDatabaseConnection(database),
      applyDataMigrations: step('applyDataMigrations'),
      loadUsage: step('loadUsage'),
      verifyCollections: step('verifyCollections'),
      createToolkit: () => ({}),
      registerToolkitShims: () => {},
      warmProviders: () => {},
      ensureLocalLlmBackend: () => {},
      registerRunners: () => {},
      initAutoFixer: () => {},
      initTaskLearning: () => {},
      startSpawner: step('startSpawner')
    };
  };

  it('runs boot reads, CoS init and recovery once each, only after a probe connects', async () => {
    const recorder = createRecorder();
    const { step } = recorder;
    const answers = [down, down, { connected: true }];
    const onUnbootable = vi.fn();
    const { spawnerReady } = await runPreRouteSequence(bootDeps(recorder, {
      checkHealth: step('probe', async () => answers.shift()),
      escapeHatch: false,
      onUnbootable,
      ...fakeClock()
    }));
    let cosStarted;
    const initCos = step('initCos');
    await runPostRouteSequence({
      startBackgroundServices: () => { cosStarted = initCosAfterSpawner({ spawnerReady, initCos }); },
      ensureSelf: () => {},
      initSyncLog: () => {},
      recoverStuckClassifications: () => {},
      recoverInterruptedRepoClones: () => {},
      initMediaJobQueue: () => {},
      initMediaJobDependentHooks: () => {},
      recoverStoryboardRuns: step('recoverStoryboardRuns'),
      resumeMediaJobCompletions: () => {},
      initSharing: () => {},
      recoverCreativeDirectorProjects: () => {},
      runDatabasePhase: () => {},
      loadSeriesCoverBackfill: () => () => {},
      startListening: () => {}
    });
    await cosStarted;

    expect(recorder.calls.slice(0, 7)).toEqual([
      'probe', 'probe', 'probe', 'applyDataMigrations', 'loadUsage', 'verifyCollections', 'startSpawner'
    ]);
    expect(recorder.calls.slice(7).sort()).toEqual(['initCos', 'recoverStoryboardRuns']);
    expect(onUnbootable).not.toHaveBeenCalled();
  });

  it('refuses to start, without running a later step, when the window ends disconnected', async () => {
    const recorder = createRecorder();
    // A real process exit never returns to the sequence.
    const onUnbootable = vi.fn(() => { throw new Error('exited'); });
    const clock = fakeClock();
    await expect(runPreRouteSequence(bootDeps(recorder, {
      checkHealth: async () => down,
      escapeHatch: false,
      onUnbootable,
      ...clock
    }))).rejects.toThrow('exited');

    expect(recorder.calls).toEqual([]);
    expect(onUnbootable).toHaveBeenCalledTimes(1);
    expect(clock.now()).toBeGreaterThanOrEqual(120000);
    const refusals = console.error.mock.calls.filter(([line]) => line.includes('PostgreSQL is required but unreachable'));
    expect(refusals).toHaveLength(1);
  });

  it('neither sleeps nor logs a retry when the database is already up', async () => {
    const clock = fakeClock();
    await requireDatabaseConnection({ checkHealth: async () => ({ connected: true }), escapeHatch: false, ...clock });
    expect(clock.sleep).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
  });

  it('skips the probe on the file backend', async () => {
    const checkHealth = vi.fn();
    await requireDatabaseConnection({ checkHealth, escapeHatch: true });
    expect(checkHealth).not.toHaveBeenCalled();
  });
});

describe('initCosAfterSpawner', () => {
  it('does not start CoS when shutdown interrupts spawner initialization', async () => {
    const spawner = deferred();
    const initCos = vi.fn();
    let stopping = false;
    const done = initCosAfterSpawner({ spawnerReady: spawner.promise, initCos, isStopping: () => stopping });
    stopping = true;
    spawner.resolve();
    await done;
    expect(initCos).not.toHaveBeenCalled();
  });

  it('waits for the spawner before CoS init, so task:ready listeners exist', async () => {
    const spawner = deferred();
    const initCos = vi.fn(() => Promise.resolve());
    const done = initCosAfterSpawner({ spawnerReady: spawner.promise, initCos });
    await flush();
    expect(initCos).not.toHaveBeenCalled();
    spawner.resolve();
    await done;
    expect(initCos).toHaveBeenCalledTimes(1);
  });

  it('logs instead of throwing when CoS init fails', async () => {
    await initCosAfterSpawner({
      spawnerReady: Promise.resolve(),
      initCos: () => Promise.reject(new Error('cos boom'))
    });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('CoS init failed'));
  });
});

describe('armCommissionScheduler', () => {
  it('runs both backfills before arming the per-commission crons', () => {
    const { calls, step } = createRecorder();
    armCommissionScheduler({
      backfillCommissionFeedback: step('feedback', () => Promise.resolve()),
      backfillProjectCommissionIds: step('backpointer', () => Promise.resolve()),
      startCommissionScheduler: step('arm', () => Promise.resolve())
    });
    expect(calls).toEqual(['feedback', 'backpointer', 'arm']);
  });

  it('arms the scheduler even if both backfills fail, and logs each', async () => {
    const arm = vi.fn(() => Promise.reject(new Error('cron boom')));
    armCommissionScheduler({
      backfillCommissionFeedback: () => Promise.reject(new Error('backfill boom')),
      backfillProjectCommissionIds: () => Promise.reject(new Error('backpointer boom')),
      startCommissionScheduler: arm
    });
    await flush();
    expect(arm).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Commission feedback backfill failed'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Commission back-pointer backfill failed'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Creative Commission scheduler init failed'));
  });
});

describe('gateOnDatabase', () => {
  const healthy = { connected: true, hasSchema: true, hasCatalogSchema: true };

  it('reports ready without touching ensureSchema when the DB is current', async () => {
    const ensureSchema = vi.fn();
    const onUnbootable = vi.fn();
    const result = await gateOnDatabase({
      checkHealth: vi.fn(async () => healthy),
      ensureSchema,
      escapeHatch: false,
      onUnbootable
    });
    expect(result).toEqual({ dbReady: true });
    expect(ensureSchema).not.toHaveBeenCalled();
    expect(onUnbootable).not.toHaveBeenCalled();
  });

  it('upgrades and re-probes an install that merely lags the current schema', async () => {
    const { calls, step } = createRecorder();
    // First probe reports the catalog schema missing (the shape an install that
    // pulled new code but hasn't re-run ensureSchema is in); the second, after
    // the upgrade, reports healthy.
    const probes = [{ connected: true, hasSchema: true, hasCatalogSchema: false }, healthy];
    const onUnbootable = vi.fn();
    const result = await gateOnDatabase({
      checkHealth: step('checkHealth', () => Promise.resolve(probes.shift())),
      ensureSchema: step('ensureSchema', () => Promise.resolve()),
      escapeHatch: false,
      onUnbootable
    });
    expect(calls).toEqual(['checkHealth', 'ensureSchema', 'checkHealth']);
    expect(result).toEqual({ dbReady: true });
    expect(onUnbootable).not.toHaveBeenCalled();
  });

  it('refuses to start when the DB is unreachable and no escape hatch is set', async () => {
    vi.useFakeTimers();
    try {
      let timeMs = 0;
      const sleep = vi.fn(async (ms) => {
        timeMs += ms;
        vi.advanceTimersByTime(ms);
      });
      const now = () => timeMs;
      const onUnbootable = vi.fn();
      const result = await gateOnDatabase({
        checkHealth: vi.fn(async () => ({ connected: false, error: 'ECONNREFUSED' })),
        ensureSchema: vi.fn(),
        escapeHatch: false,
        onUnbootable,
        sleep,
        now,
        retryWindowMs: 120000
      });
      expect(result).toEqual({ dbReady: false });
      expect(onUnbootable).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('PostgreSQL is required but unreachable'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls through the failed upgrade of an uninitialized DB to the fail-fast', async () => {
    const onUnbootable = vi.fn();
    await gateOnDatabase({
      checkHealth: vi.fn(async () => ({ connected: true, hasSchema: false, hasCatalogSchema: false })),
      ensureSchema: vi.fn(async () => {
        throw new Error('relation "memories" does not exist');
      }),
      escapeHatch: false,
      onUnbootable
    });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Schema upgrade on boot failed'));
    expect(onUnbootable).toHaveBeenCalledTimes(1);
  });

  it('warns instead of exiting under the dev/test escape hatch', async () => {
    const onUnbootable = vi.fn();
    const result = await gateOnDatabase({
      checkHealth: vi.fn(async () => ({ connected: false, error: 'no server' })),
      ensureSchema: vi.fn(),
      escapeHatch: true,
      onUnbootable
    });
    expect(result).toEqual({ dbReady: false });
    expect(onUnbootable).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('booting via escape hatch'));
  });

  it('logs an unreachable DB by its code with npm run setup:db and no Settings pointer', async () => {
    vi.useFakeTimers();
    try {
      let timeMs = 0;
      const sleep = vi.fn(async (ms) => {
        timeMs += ms;
        vi.advanceTimersByTime(ms);
      });
      await gateOnDatabase({
        checkHealth: vi.fn(async () => ({ connected: false, code: 'DATABASE_UNAVAILABLE', error: 'PostgreSQL is not reachable, so features that use the database are unavailable. Start or repair it in Settings → Database, then retry.' })),
        ensureSchema: vi.fn(),
        escapeHatch: false,
        onUnbootable: vi.fn(),
        sleep,
        now: () => timeMs,
        retryWindowMs: 0
      });
      const lines = console.error.mock.calls.map(([line]) => String(line));
      expect(lines).toContainEqual(expect.stringContaining('unreachable (DATABASE_UNAVAILABLE)'));
      expect(lines).toContainEqual(expect.stringContaining('npm run setup:db'));
      expect(lines.join('\n')).not.toMatch(/Settings/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries with exponential backoff when DB is unreachable, succeeds on 3rd attempt', async () => {
    vi.useFakeTimers();
    try {
      const { calls, step } = createRecorder();
      const healthy = { connected: true, hasSchema: true, hasCatalogSchema: true };
      // Unreachable on probes 1 & 2, healthy on probe 3.
      const probes = [
        { connected: false, error: 'ECONNREFUSED' },
        { connected: false, error: 'ECONNREFUSED' },
        healthy
      ];
      let timeMs = 0;
      const sleep = vi.fn(async (ms) => {
        timeMs += ms;
        vi.advanceTimersByTime(ms);
      });
      const now = () => timeMs;

      const result = await gateOnDatabase({
        checkHealth: step('checkHealth', async () => Promise.resolve(probes.shift())),
        ensureSchema: step('ensureSchema', () => Promise.resolve()),
        escapeHatch: false,
        onUnbootable: vi.fn(),
        sleep,
        now,
        retryWindowMs: 120000
      });

      expect(result).toEqual({ dbReady: true });
      expect(calls).toEqual(['checkHealth', 'checkHealth', 'checkHealth']);
      // Logged two retry attempts (before probes 2 and 3).
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('PostgreSQL unreachable — retrying in 1s'));
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('PostgreSQL unreachable — retrying in 2s'));
      // Total elapsed time: 1s + 2s = 3s.
      expect(timeMs).toBe(3000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exits after retrying for the full window when DB stays unreachable', async () => {
    vi.useFakeTimers();
    try {
      let timeMs = 0;
      const sleep = vi.fn(async (ms) => {
        timeMs += ms;
        vi.advanceTimersByTime(ms);
      });
      const now = () => timeMs;
      const onUnbootable = vi.fn();

      await gateOnDatabase({
        checkHealth: vi.fn(async () => ({ connected: false, error: 'ECONNREFUSED' })),
        ensureSchema: vi.fn(),
        escapeHatch: false,
        onUnbootable,
        sleep,
        now,
        retryWindowMs: 6000 // Small window for testing: 1s + 2s + 4s = 7s > 6s, so it stops at 6s.
      });

      expect(onUnbootable).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('PostgreSQL is required but unreachable'));
      // Elapsed time should be close to the window (6s), plus the final check after window expiry.
      expect(timeMs).toBeGreaterThanOrEqual(6000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips retry and fails immediately when DB is unreachable and escape hatch is set', async () => {
    vi.useFakeTimers();
    try {
      const sleep = vi.fn();
      const onUnbootable = vi.fn();
      const result = await gateOnDatabase({
        checkHealth: vi.fn(async () => ({ connected: false, error: 'ECONNREFUSED' })),
        ensureSchema: vi.fn(),
        escapeHatch: true,
        onUnbootable,
        sleep
      });

      expect(result).toEqual({ dbReady: false });
      expect(sleep).not.toHaveBeenCalled();
      expect(onUnbootable).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('booting via escape hatch'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('still fails fast when DB is reachable but schema is missing, even after retry attempts', async () => {
    vi.useFakeTimers();
    try {
      const { calls, step } = createRecorder();
      let timeMs = 0;
      const sleep = vi.fn(async (ms) => {
        timeMs += ms;
        vi.advanceTimersByTime(ms);
      });
      const now = () => timeMs;
      const onUnbootable = vi.fn();

      await gateOnDatabase({
        checkHealth: step('checkHealth', async () =>
          Promise.resolve({ connected: true, hasSchema: false, hasCatalogSchema: false })
        ),
        ensureSchema: step('ensureSchema', async () => {
          throw new Error('base tables missing');
        }),
        escapeHatch: false,
        onUnbootable,
        sleep,
        now,
        retryWindowMs: 120000
      });

      // Only one probe (no retry because DB is connected). No re-check after ensureSchema fails.
      expect(calls).toEqual(['checkHealth', 'ensureSchema']);
      expect(sleep).not.toHaveBeenCalled();
      expect(onUnbootable).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Schema upgrade on boot failed'));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('runDbAndCatalogMigrations', () => {
  const buildDeps = (recorder, overrides = {}) => {
    const { step } = recorder;
    return {
      dbReady: true,
      ensureSchema: step('ensureSchema', () => Promise.resolve()),
      loadDbMigrationRunner: step('loadDbMigrationRunner', () =>
        Promise.resolve(step('runDbMigrations', () => Promise.resolve()))),
      migrateBibleToCatalog: step('migrateBibleToCatalog', () => Promise.resolve()),
      repairUniverseTags: step('repairUniverseTags', () => Promise.resolve()),
      migrateCatalogPayload: step('migrateCatalogPayload', () => Promise.resolve()),
      reconcileCanonCatalog: step('reconcileCanonCatalog', () => Promise.resolve()),
      initMediaAssetIndex: step('initMediaAssetIndex', () => Promise.resolve()),
      seedCatalogAlba: step('seedCatalogAlba', () => Promise.resolve()),
      onMigrationFailure: vi.fn(),
      ...overrides
    };
  };

  it('walks the migrations in dependency order', async () => {
    const recorder = createRecorder();
    await runDbAndCatalogMigrations(buildDeps(recorder));
    expect(recorder.calls).toEqual([
      'ensureSchema',
      'loadDbMigrationRunner',
      'runDbMigrations',
      'migrateBibleToCatalog',
      'repairUniverseTags',
      'migrateCatalogPayload',
      'reconcileCanonCatalog',
      'initMediaAssetIndex',
      'seedCatalogAlba'
    ]);
  });

  it('runs nothing at all on the file escape hatch', async () => {
    const recorder = createRecorder();
    await runDbAndCatalogMigrations(buildDeps(recorder, { dbReady: false }));
    expect(recorder.calls).toEqual([]);
  });

  it('treats a failed schema-delta migration as fatal and skips the rest', async () => {
    const recorder = createRecorder();
    const deps = buildDeps(recorder, {
      loadDbMigrationRunner: recorder.step('loadDbMigrationRunner', () =>
        Promise.resolve(recorder.step('runDbMigrations', () => Promise.reject(new Error('delta 42 failed')))))
    });
    await runDbAndCatalogMigrations(deps);
    expect(recorder.calls).toEqual(['ensureSchema', 'loadDbMigrationRunner', 'runDbMigrations']);
    expect(deps.onMigrationFailure).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('DB migration failed at boot'));
  });

  it('is NOT fatal when the migration runner module itself cannot be loaded', async () => {
    // Only a migration that RAN and failed leaves a possibly-half-applied
    // install; a runner that never loaded applied nothing, so it takes the
    // group's log-and-continue path.
    const recorder = createRecorder();
    const deps = buildDeps(recorder, {
      loadDbMigrationRunner: recorder.step('loadDbMigrationRunner', () => Promise.reject(new Error('module missing')))
    });
    await runDbAndCatalogMigrations(deps);
    expect(deps.onMigrationFailure).not.toHaveBeenCalled();
    expect(recorder.calls).toEqual(['ensureSchema', 'loadDbMigrationRunner']);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('catalog migrations failed at boot'));
  });

  it('keeps booting when a best-effort catalog migration fails', async () => {
    const recorder = createRecorder();
    const deps = buildDeps(recorder, {
      repairUniverseTags: recorder.step('repairUniverseTags', () => Promise.reject(new Error('tag repair hiccup')))
    });
    await runDbAndCatalogMigrations(deps);
    expect(deps.onMigrationFailure).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('catalog migrations failed at boot'));
    // Later steps are skipped (they share one try block) but boot continues.
    expect(recorder.calls).toEqual([
      'ensureSchema',
      'loadDbMigrationRunner',
      'runDbMigrations',
      'migrateBibleToCatalog',
      'repairUniverseTags'
    ]);
  });
});

describe('warmMandatoryStores', () => {
  const buildDeps = (recorder, overrides = {}) => {
    const { step } = recorder;
    return {
      warmUniverses: step('warmUniverses', () => Promise.resolve([])),
      warmSeries: step('warmSeries', () => Promise.resolve([])),
      warmIssues: step('warmIssues', () => Promise.resolve([])),
      warmStoryBuilder: step('warmStoryBuilder', () => Promise.resolve([])),
      warmWritersRoom: step('warmWritersRoom', () => Promise.resolve([])),
      warmCatalogUserTypes: step('warmCatalogUserTypes', () => Promise.resolve()),
      warmCreativeDirector: step('warmCreativeDirector', () => Promise.resolve([])),
      pruneLegacyFiles: step('pruneLegacyFiles', () => Promise.resolve()),
      onWarmFailure: vi.fn(),
      ...overrides
    };
  };

  it('warms independent stores concurrently and prunes after every dependency settles', async () => {
    const recorder = createRecorder();
    const series = deferred();
    const issues = deferred();
    const director = deferred();
    const deps = buildDeps(recorder, {
      warmSeries: recorder.step('warmSeries', () => series.promise),
      warmIssues: recorder.step('warmIssues', () => issues.promise),
      warmCreativeDirector: recorder.step('warmCreativeDirector', () => director.promise),
    });
    const warming = warmMandatoryStores(deps);
    expect([...recorder.calls].sort()).toEqual([
      'warmCatalogUserTypes', 'warmCreativeDirector', 'warmSeries', 'warmUniverses', 'warmWritersRoom',
    ]);
    series.resolve();
    await flush();
    expect(recorder.calls.at(-1)).toBe('warmIssues');
    issues.resolve();
    await flush();
    expect(recorder.calls.at(-1)).toBe('warmStoryBuilder');
    director.resolve();
    await warming;
    expect(recorder.calls.at(-1)).toBe('pruneLegacyFiles');
  });

  it('refuses to start when a store cannot select its backend', async () => {
    const recorder = createRecorder();
    const deps = buildDeps(recorder, {
      warmWritersRoom: recorder.step('warmWritersRoom', () => Promise.reject(new Error('import failed')))
    });
    await warmMandatoryStores(deps);
    expect(deps.onWarmFailure).toHaveBeenCalledTimes(1);
    // The prune must NOT run: it would drop the .imported recovery copies while
    // a domain's import is still unfinished.
    expect(recorder.calls).not.toContain('pruneLegacyFiles');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Mandatory store warmup failed at boot'));
  });
});

describe('runDatabasePhase', () => {
  const buildDeps = (recorder, gateResult = { dbReady: true }) => {
    const { step } = recorder;
    return {
      gate: step('gate', () => Promise.resolve(gateResult)),
      migrate: step('migrate', () => Promise.resolve()),
      warmStores: step('warmStores', () => Promise.resolve()),
      reconcileProviderGraph: step('reconcileProviderGraph', () => Promise.resolve()),
      reconcileStackerNews: step('reconcileStackerNews', () => Promise.resolve())
    };
  };

  it('gates, migrates, warms, then arms the opt-in schedulers', async () => {
    const recorder = createRecorder();
    await runDatabasePhase(buildDeps(recorder));
    expect(recorder.calls).toEqual(['gate', 'migrate', 'warmStores', 'reconcileProviderGraph', 'reconcileStackerNews']);
  });

  it('passes the gate result (dbReady + ensureSchema) straight to the migrations', async () => {
    const recorder = createRecorder();
    const gateResult = { dbReady: true, ensureSchema: () => {} };
    const deps = buildDeps(recorder, gateResult);
    const returned = await runDatabasePhase(deps);
    expect(deps.migrate).toHaveBeenCalledWith(gateResult);
    expect(returned).toBe(gateResult);
  });

  it('skips the warm + scheduler arm when there is no usable DB', async () => {
    const recorder = createRecorder();
    await runDatabasePhase(buildDeps(recorder, { dbReady: false }));
    expect(recorder.calls).toEqual(['gate', 'migrate']);
  });
});

describe('runPostRouteSequence — post-route boot order', () => {
  const buildDeps = (recorder, overrides = {}) => {
    const { step } = recorder;
    return {
      startBackgroundServices: step('startBackgroundServices'),
      ensureSelf: step('ensureSelf', () => Promise.resolve()),
      initSyncLog: step('initSyncLog', () => Promise.resolve()),
      recoverStuckClassifications: step('recoverStuckClassifications', () => Promise.resolve()),
      recoverInterruptedRepoClones: step('recoverInterruptedRepoClones', () => Promise.resolve()),
      initMediaJobQueue: step('initMediaJobQueue', () => Promise.resolve()),
      initMediaJobDependentHooks: step('initMediaJobDependentHooks'),
      recoverStoryboardRuns: step('recoverStoryboardRuns', () => Promise.resolve()),
      resumeMediaJobCompletions: step('resumeMediaJobCompletions'),
      initSharing: step('initSharing', () => Promise.resolve()),
      recoverCreativeDirectorProjects: step('recoverCreativeDirectorProjects', () => Promise.resolve()),
      runDatabasePhase: step('runDatabasePhase', () => Promise.resolve({ dbReady: true })),
      loadSeriesCoverBackfill: step('loadSeriesCoverBackfill', () =>
        Promise.resolve(step('backfillSeriesCoverImages', () => Promise.resolve()))),
      startListening: step('startListening'),
      onFatal: vi.fn(),
      ...overrides
    };
  };

  it('walks the whole chain in the documented order, ending in listen()', async () => {
    const recorder = createRecorder();
    const deps = buildDeps(recorder);
    await runPostRouteSequence(deps);
    expect(recorder.calls).toEqual([
      'startBackgroundServices',
      'ensureSelf',
      'initSyncLog',
      'recoverStuckClassifications',
      'recoverInterruptedRepoClones',
      'initMediaJobQueue',
      'initMediaJobDependentHooks',
      'recoverStoryboardRuns',
      'resumeMediaJobCompletions',
      'initSharing',
      'recoverCreativeDirectorProjects',
      'runDatabasePhase',
      'loadSeriesCoverBackfill',
      'backfillSeriesCoverImages',
      'startListening'
    ]);
    expect(deps.onFatal).not.toHaveBeenCalled();
  });

  it('under the boot smoke (#8343), arms no background services and replays no recovery, but still listens', async () => {
    const recorder = createRecorder();
    const deps = buildDeps(recorder);
    await runPostRouteSequence(gateStepsForSmokeBoot(deps, 'postRoute', true));
    expect(recorder.calls).toEqual([
      'ensureSelf',
      'initSyncLog',
      'initMediaJobQueue',
      'resumeMediaJobCompletions',
      'runDatabasePhase',
      'loadSeriesCoverBackfill',
      'backfillSeriesCoverImages',
      'startListening'
    ]);
    expect(deps.onFatal).not.toHaveBeenCalled();
  });

  it('leaves every step in place outside the boot smoke', () => {
    const deps = buildDeps(createRecorder());
    expect(gateStepsForSmokeBoot(deps, 'postRoute', false)).toBe(deps);
  });

  it('arms the background services synchronously, before the chain awaits anything', () => {
    const recorder = createRecorder();
    const promise = runPostRouteSequence(buildDeps(recorder));
    expect(recorder.calls).toEqual(['startBackgroundServices']);
    return promise;
  });

  it('awaits the sync log before brain recovery can append to it', async () => {
    const recorder = createRecorder();
    const gate = deferred();
    const deps = buildDeps(recorder, {
      initSyncLog: recorder.step('initSyncLog', () => gate.promise)
    });
    const done = runPostRouteSequence(deps);
    await flush();
    // Recovering earlier would mint colliding sync sequence numbers and corrupt
    // every peer's cursor.
    expect(recorder.calls).not.toContain('recoverStuckClassifications');
    expect(recorder.calls).not.toContain('recoverInterruptedRepoClones');
    gate.resolve();
    await done;
    expect(recorder.calls).toContain('recoverStuckClassifications');
    expect(recorder.calls).toContain('recoverInterruptedRepoClones');
  });

  it('awaits the media job queue before wiring its completion hooks', async () => {
    const recorder = createRecorder();
    const gate = deferred();
    const deps = buildDeps(recorder, {
      initMediaJobQueue: recorder.step('initMediaJobQueue', () => gate.promise)
    });
    const done = runPostRouteSequence(deps);
    await flush();
    // The hooks must be listening before the queue replays `completed` for
    // reloaded jobs, and no route may enqueue against a half-init queue.
    expect(recorder.calls).toEqual(['startBackgroundServices', 'ensureSelf', 'initSyncLog', 'recoverStuckClassifications', 'recoverInterruptedRepoClones', 'initMediaJobQueue']);
    gate.resolve();
    await done;
    expect(recorder.calls).toContain('initMediaJobDependentHooks');
    expect(recorder.calls).toContain('startListening');
  });

  it('finishes interrupted clone recovery before accepting requests', async () => {
    const recorder = createRecorder();
    const gate = deferred();
    const deps = buildDeps(recorder, {
      recoverInterruptedRepoClones: recorder.step('recoverInterruptedRepoClones', () => gate.promise),
    });
    const done = runPostRouteSequence(deps);
    await flush();
    expect(recorder.calls).not.toContain('initMediaJobQueue');
    expect(recorder.calls).not.toContain('startListening');
    gate.resolve();
    await done;
    expect(recorder.calls).toContain('startListening');
  });

  it('does NOT await inbox recovery, sharing, CD recovery, or the cover backfill', async () => {
    const recorder = createRecorder();
    const stuck = deferred();
    const deps = buildDeps(recorder, {
      recoverStuckClassifications: recorder.step('recoverStuckClassifications', () => stuck.promise),
      initSharing: recorder.step('initSharing', () => deferred().promise),
      recoverCreativeDirectorProjects: recorder.step('recoverCreativeDirectorProjects', () => deferred().promise),
      loadSeriesCoverBackfill: recorder.step('loadSeriesCoverBackfill', () =>
        Promise.resolve(recorder.step('backfillSeriesCoverImages', () => deferred().promise)))
    });
    // None of these ever settle; the server must still start listening.
    await runPostRouteSequence(deps);
    expect(recorder.calls).toContain('startListening');
    stuck.resolve();
  });

  it('awaits the series-cover backfill MODULE but not the backfill itself', async () => {
    const recorder = createRecorder();
    const load = deferred();
    const deps = buildDeps(recorder, {
      loadSeriesCoverBackfill: recorder.step('loadSeriesCoverBackfill', () => load.promise)
    });
    const done = runPostRouteSequence(deps);
    await flush();
    expect(recorder.calls).not.toContain('startListening');
    // A script that won't even load is a real breakage, so the load sits on the
    // fatal path; the cosmetic backfill run never delays the listener.
    load.resolve(recorder.step('backfillSeriesCoverImages', () => deferred().promise));
    await done;
    expect(recorder.calls).toContain('startListening');
    expect(deps.onFatal).not.toHaveBeenCalled();
  });

  it('is fatal when the series-cover backfill module cannot be loaded', async () => {
    const recorder = createRecorder();
    const deps = buildDeps(recorder, {
      loadSeriesCoverBackfill: recorder.step('loadSeriesCoverBackfill', () => Promise.reject(new Error('script missing')))
    });
    await runPostRouteSequence(deps);
    expect(deps.onFatal).toHaveBeenCalledTimes(1);
    expect(recorder.calls).not.toContain('startListening');
  });

  it('finishes the database phase before the listener opens', async () => {
    const recorder = createRecorder();
    const gate = deferred();
    const deps = buildDeps(recorder, {
      runDatabasePhase: recorder.step('runDatabasePhase', () => gate.promise)
    });
    const done = runPostRouteSequence(deps);
    await flush();
    // A request landing on a partially-migrated install is the failure mode.
    expect(recorder.calls).not.toContain('startListening');
    gate.resolve({ dbReady: true });
    await done;
    expect(recorder.calls).toContain('startListening');
  });

  it.each(['ensureSelf', 'runDatabasePhase', 'loadSeriesCoverBackfill'])('stops the boot chain when shutdown interrupts %s', async (stepName) => {
    const recorder = createRecorder();
    const gate = deferred();
    let stopping = false;
    const deps = buildDeps(recorder, {
      [stepName]: recorder.step(stepName, () => gate.promise),
      isStopping: () => stopping,
    });
    const done = runPostRouteSequence(deps);
    await flush();
    expect(recorder.calls).toContain(stepName);
    stopping = true;
    const callsAtShutdown = [...recorder.calls];
    gate.resolve(recorder.step('backfillSeriesCoverImages'));
    await done;
    expect(recorder.calls).toEqual(callsAtShutdown);
    expect(deps.startListening).not.toHaveBeenCalled();
    expect(deps.onFatal).not.toHaveBeenCalled();
  });

  it('is fatal when an awaited step rejects, and never opens the listener', async () => {
    const recorder = createRecorder();
    const deps = buildDeps(recorder, {
      initMediaJobQueue: recorder.step('initMediaJobQueue', () => Promise.reject(new Error('queue half-init')))
    });
    await runPostRouteSequence(deps);
    expect(deps.onFatal).toHaveBeenCalledTimes(1);
    expect(recorder.calls).not.toContain('startListening');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Instance init failed'));
  });

  it('logs one line of per-phase milliseconds before the listener opens', async () => {
    const recorder = createRecorder();
    // Each phase spends 10ms of injected clock; process start is t=0.
    let clock = 0;
    const tick = (impl) => () => { clock += 10; return impl?.(); };
    const deps = buildDeps(recorder, {
      now: () => clock,
      ensureSelf: tick(),
      runDatabasePhase: tick(() => ({ dbReady: true })),
      startListening: recorder.step('startListening', () => {
        // Logged before listen(), so the line reports the time to listening.
        expect(console.log).toHaveBeenCalledTimes(1);
      })
    });
    await runPostRouteSequence(deps);
    expect(recorder.calls).toContain('startListening');
    const [line] = console.log.mock.calls.at(-1);
    expect(line).not.toContain('\n');
    expect(line).toBe('⏱️  Boot phases (ms): self=10 syncLog=0 cloneRecovery=0 mediaQueue=0 database=10 coverBackfillLoad=0 — 20ms since process start');
  });

  it('is NOT fatal when a fire-and-forget step rejects', async () => {
    const recorder = createRecorder();
    const deps = buildDeps(recorder, {
      recoverStuckClassifications: recorder.step('recoverStuckClassifications', () => Promise.reject(new Error('brain boom'))),
      recoverInterruptedRepoClones: recorder.step('recoverInterruptedRepoClones', () => Promise.reject(new Error('clone boom'))),
      initSharing: recorder.step('initSharing', () => Promise.reject(new Error('bucket gone'))),
      loadSeriesCoverBackfill: recorder.step('loadSeriesCoverBackfill', () =>
        Promise.resolve(recorder.step('backfillSeriesCoverImages', () => Promise.reject(new Error('no covers')))))
    });
    await runPostRouteSequence(deps);
    await flush();
    expect(deps.onFatal).not.toHaveBeenCalled();
    expect(recorder.calls).toContain('startListening');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Brain recovery failed'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Brain clone recovery failed'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Sharing init failed'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('series cover backfill failed at boot'));
  });
});

describe('runPostListenSequence — inside the listen callback', () => {
  const buildDeps = (recorder, overrides = {}) => {
    const { step } = recorder;
    return {
      announceListening: step('announceListening'),
      setupProcessErrorHandlers: step('setupProcessErrorHandlers'),
      reconcileMediaAssetIndex: step('reconcileMediaAssetIndex', () => Promise.resolve()),
      recoverInterruptedRuns: step('recoverInterruptedRuns', () => Promise.resolve()),
      backfillOriginInstanceId: step('backfillOriginInstanceId', () => Promise.resolve()),
      relayUnloggedBrainRecords: step('relayUnloggedBrainRecords', () => Promise.resolve(0)),
      startPolling: step('startPolling'),
      initSyncOrchestrator: step('initSyncOrchestrator'),
      startBrainScheduler: step('startBrainScheduler'),
      sweepAtomicWriteTemps: step('sweepAtomicWriteTemps'),
      ...overrides
    };
  };

  it('announces, arms the safety net, then backfills before peer sync starts', async () => {
    const recorder = createRecorder();
    await runPostListenSequence(buildDeps(recorder));
    expect(recorder.calls).toEqual([
      'announceListening',
      'setupProcessErrorHandlers',
      'reconcileMediaAssetIndex',
      'recoverInterruptedRuns',
      'backfillOriginInstanceId',
      'relayUnloggedBrainRecords',
      'startPolling',
      'initSyncOrchestrator',
      'startBrainScheduler',
      'sweepAtomicWriteTemps'
    ]);
  });

  it('under the boot smoke (#8343), never starts peer polling or sync', async () => {
    const recorder = createRecorder();
    await runPostListenSequence(gateStepsForSmokeBoot(buildDeps(recorder), 'postListen', true));
    expect(recorder.calls).toEqual(['announceListening', 'setupProcessErrorHandlers', 'reconcileMediaAssetIndex', 'recoverInterruptedRuns', 'backfillOriginInstanceId']);
  });

  it('starts the media index sweep after listening and never waits on it (#16556)', async () => {
    const recorder = createRecorder();
    // The sweep never settles; peer sync and scheduling must still start.
    await runPostListenSequence(buildDeps(recorder, {
      reconcileMediaAssetIndex: recorder.step('reconcileMediaAssetIndex', () => deferred().promise)
    }));
    expect(recorder.calls.indexOf('reconcileMediaAssetIndex')).toBeGreaterThan(recorder.calls.indexOf('announceListening'));
    expect(recorder.calls).toContain('startBrainScheduler');
  });

  it('recovers interrupted AI runs after listening and never waits on it (#16557)', async () => {
    const recorder = createRecorder();
    // A large run store must not hold back peer sync or scheduling.
    await runPostListenSequence(buildDeps(recorder, {
      recoverInterruptedRuns: recorder.step('recoverInterruptedRuns', () => deferred().promise)
    }));
    expect(recorder.calls.filter(call => call === 'recoverInterruptedRuns')).toHaveLength(1);
    expect(recorder.calls.indexOf('recoverInterruptedRuns')).toBeGreaterThan(recorder.calls.indexOf('announceListening'));
    expect(recorder.calls).toContain('startBrainScheduler');
  });

  it('logs an interrupted-run recovery failure and keeps booting', async () => {
    const recorder = createRecorder();
    await runPostListenSequence(buildDeps(recorder, {
      recoverInterruptedRuns: recorder.step('recoverInterruptedRuns', () => Promise.reject(new Error('runs unreadable')))
    }));
    await flush();
    expect(recorder.calls).toContain('startBrainScheduler');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Interrupted AI run recovery failed: runs unreadable'));
  });

  it('logs a media index sweep failure and keeps booting', async () => {
    const recorder = createRecorder();
    await runPostListenSequence(buildDeps(recorder, {
      reconcileMediaAssetIndex: recorder.step('reconcileMediaAssetIndex', () => Promise.reject(new Error('disk gone')))
    }));
    await flush();
    expect(recorder.calls).toContain('startBrainScheduler');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Media asset index boot reconcile failed: disk gone'));
  });

  it('does not start peer polling until origin tags are backfilled', async () => {
    const recorder = createRecorder();
    const gate = deferred();
    const done = runPostListenSequence(buildDeps(recorder, {
      backfillOriginInstanceId: recorder.step('backfillOriginInstanceId', () => gate.promise)
    }));
    await flush();
    // Polling a peer first would ship records with no originInstanceId.
    expect(recorder.calls).not.toContain('startPolling');
    gate.resolve();
    await done;
    expect(recorder.calls).toContain('startPolling');
  });

  it('keeps peer sync and scheduling disarmed when shutdown interrupts the origin backfill', async () => {
    const recorder = createRecorder();
    const gate = deferred();
    let stopping = false;
    const done = runPostListenSequence(buildDeps(recorder, {
      backfillOriginInstanceId: recorder.step('backfillOriginInstanceId', () => gate.promise),
      isStopping: () => stopping,
    }));
    stopping = true;
    gate.resolve();
    await done;
    expect(recorder.calls).toEqual(['announceListening', 'setupProcessErrorHandlers', 'reconcileMediaAssetIndex', 'recoverInterruptedRuns', 'backfillOriginInstanceId']);
  });

  it('starts peer sync even when the brain relay sweep fails', async () => {
    const recorder = createRecorder();
    await runPostListenSequence(buildDeps(recorder, {
      relayUnloggedBrainRecords: recorder.step('relayUnloggedBrainRecords', () => Promise.reject(new Error('sweep boom')))
    }));
    await flush();
    expect(recorder.calls).toContain('initSyncOrchestrator');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Brain relay sweep failed'));
  });

  it('logs and continues when the backfill fails', async () => {
    const recorder = createRecorder();
    await runPostListenSequence(buildDeps(recorder, {
      backfillOriginInstanceId: recorder.step('backfillOriginInstanceId', () => Promise.reject(new Error('tag boom')))
    }));
    expect(recorder.calls).not.toContain('startPolling');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Post-startup init failed'));
  });
});
