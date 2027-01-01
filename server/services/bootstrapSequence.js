/**
 * The load-bearing ORDER of server boot, extracted from `bootstrap.js` (#3451).
 *
 * The bootstrap phase modules supply the migration runner, AI Toolkit, stores,
 * and listener. This module owns when each step runs and accepts the steps as
 * parameters so `bootstrapSequence.test.js` can verify their order and await
 * boundaries without starting the server.
 *
 * Rules for editing:
 *   - Nothing here may import a PortOS service, `db.js`, or the AI Toolkit.
 *     Every dependency arrives as a parameter; that is what keeps this testable.
 *   - `await` vs fire-and-forget is part of the contract, not an accident: an
 *     awaited step blocks every later step, and the tests assert which is which.
 *   - No step here may reach an AI provider (AGENTS.md "No cold-bootstrap LLM
 *     calls"). Boot loads on-disk state and ARMS schedulers, nothing more.
 */

/**
 * Run a best-effort step, logging and continuing on failure. Wrapped in
 * `Promise.resolve` so a synchronous step (or an injected double that returns
 * nothing) flows through the same path as an async one.
 */
const bestEffort = (result, onError) => Promise.resolve(result).catch(onError);

/** Shared shape for the "log it and keep booting" handlers below. */
const logFailure = (label) => (err) => console.error(`❌ bootstrap: ${label}: ${err?.message ?? err}`);

/** Same, but keeping the stack — used where a failure is worth a full trace. */
const logFailureWithStack = (label) => (err) => console.error(`❌ bootstrap: ${label}: ${err?.stack ?? err}`);

/**
 * Steps the server boot smoke (`scripts/smoke-boot.js`, #8343) replaces with
 * no-ops, per phase. The smoke proves boot survives; these are the steps that
 * would make it DO something — arm schedulers, spawn or recover CoS agents,
 * replay crash recovery, watch share buckets, poll or sync peers, start a local
 * LLM backend. Everything else (migrations, toolkit construction, store
 * checks, the media queue, the DB gate, listen) still runs, because a throw in
 * any of those is exactly what the smoke exists to catch.
 */
export const SMOKE_BOOT_DISABLED_STEPS = Object.freeze({
  preRoute: Object.freeze(['ensureLocalLlmBackend', 'initAutoFixer', 'startSpawner']),
  postRoute: Object.freeze([
    'startBackgroundServices',
    'recoverStuckClassifications',
    'recoverInterruptedRepoClones',
    'initMediaJobDependentHooks',
    // Interrupted-run reconcile needs the real database. A hermetic smoke names
    // a database that does not exist; skipping it keeps that miss off stderr.
    'recoverStoryboardRuns',
    'initSharing',
    'recoverCreativeDirectorProjects'
  ]),
  postListen: Object.freeze(['relayUnloggedBrainRecords', 'startPolling', 'initSyncOrchestrator', 'startBrainScheduler', 'sweepAtomicWriteTemps', 'fillConversationText'])
});

/**
 * Return `steps` with the phase's smoke-disabled steps swapped for no-ops when
 * `smokeBoot` is set; otherwise `steps` unchanged.
 */
export const gateStepsForSmokeBoot = (steps, phase, smokeBoot) => {
  if (!smokeBoot) return steps;
  const disabled = SMOKE_BOOT_DISABLED_STEPS[phase];
  if (!disabled) throw new Error(`Unknown boot phase: ${phase}`);
  return { ...steps, ...Object.fromEntries(disabled.map((name) => [name, () => undefined])) };
};

/**
 * Pre-route boot ordering (`bootstrapServices`).
 *
 * Load-bearing points, in order:
 *   0. `awaitDatabase` runs before everything and is awaited. Later steps, CoS
 *      init and the post-route recovery steps read PostgreSQL once and are not
 *      retried, so a boot that outruns the database would leave them undone.
 *   1. `applyDataMigrations` runs next and is awaited — the toolkit reads
 *      stage-config.json / providers.json, so a pull-and-restart that skipped
 *      `npm run migrations` must still land new prompt stages before then.
 *   2. `loadUsage` runs after file migrations so it sees the normalized
 *      legacy ledger when importing it.
 *   3. `verifyCollections` runs before anything can serve a request, and only
 *      logs: a hard exit on a schema mismatch is worse than a noisy log.
 *   4. `createToolkit` → `registerToolkitShims` → `warmProviders`: the shims
 *      hand the toolkit to the compatibility modules before the providers file
 *      is warmed, so the codex-sentinel migration write completes before any
 *      request can consult providers state (hence the await).
 *   5. `registerRunners` before the workers below, so a run dispatched by the
 *      spawner cannot land on a toolkit without PortOS's CLI/TUI runners.
 *   6. `startSpawner` LAST, and its promise is returned (not awaited): CoS init
 *      in the post-route phase gates on it so `task:ready` can't be emitted
 *      before the spawner registered its listener.
 *
 * Returns `{ aiToolkit, spawnerReady }`.
 */
export const runPreRouteSequence = async ({
  awaitDatabase,
  applyDataMigrations,
  loadUsage,
  verifyCollections,
  createToolkit,
  registerToolkitShims,
  warmProviders,
  ensureLocalLlmBackend,
  registerRunners,
  initAutoFixer,
  initTaskLearning,
  startSpawner
}) => {
  // Not best-effort: nothing below may run without the database.
  await awaitDatabase();
  await bestEffort(applyDataMigrations(), logFailureWithStack('Migration run failed at startup'));
  await bestEffort(loadUsage(), logFailureWithStack('Usage load failed at startup'));
  await bestEffort(verifyCollections(), logFailureWithStack('Collection version check failed at startup'));

  const aiToolkit = createToolkit();
  registerToolkitShims(aiToolkit);
  await bestEffort(warmProviders(aiToolkit), logFailure('Failed to load providers at startup'));

  // Fire-and-forget: a local backend that won't start must not delay the boot.
  ensureLocalLlmBackend();

  registerRunners(aiToolkit);
  console.log('🔧 Registered PortOS CLI + TUI runners via aiToolkit runner extension points');

  initAutoFixer();
  initTaskLearning();

  const spawnerReady = bestEffort(startSpawner(), logFailure('Failed to initialize spawner'));
  return { aiToolkit, spawnerReady };
};

/**
 * CoS auto-start must wait for the spawner. `cos.init()` can emit `task:ready`
 * for pending tasks while it initializes; emitted before the spawner registered
 * its listener, those events are dropped and the tasks sit forever.
 */
export const initCosAfterSpawner = ({ spawnerReady, initCos, isStopping = () => false }) =>
  Promise.resolve(spawnerReady)
    .then(() => { if (!isStopping()) return initCos(); })
    .catch(logFailure('CoS init failed'));

/**
 * Legacy INLINE commission feedback is split into the federated store BEFORE the
 * per-commission crons are armed (#2686), so a fire reads the federated view.
 * The commission→project back-pointer is backfilled here too: the dispatch path
 * only consults a commission when the project names one, so a project minted
 * before the back-pointer existed would keep running on the provider frozen at
 * its fire — and would be invisible to the commission's stop.
 *
 * All best-effort; none of them blocks boot, and none makes an LLM call.
 */
export const armCommissionScheduler = ({
  backfillCommissionFeedback, backfillProjectCommissionIds, startCommissionScheduler,
}) => {
  bestEffort(backfillCommissionFeedback(), logFailure('Commission feedback backfill failed'));
  bestEffort(backfillProjectCommissionIds(), logFailure('Commission back-pointer backfill failed'));
  bestEffort(startCommissionScheduler(), logFailure('Creative Commission scheduler init failed'));
};

/**
 * Probe PostgreSQL and, while it is unreachable, retry with capped exponential
 * backoff (1 s → 2 s → 4 s … capped at 10 s) for up to `retryWindowMs`. This
 * handles transient DB delays on host reboot or slow Postgres startup. Only
 * connectivity is retried; returns the last health result. `escapeHatch`
 * probes once. `sleep`, `now`, and `retryWindowMs` are injected for testing.
 */
export const waitForDatabase = async ({
  checkHealth,
  escapeHatch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  retryWindowMs = 120000
}) => {
  let health = await checkHealth();

  if (!health.connected && !escapeHatch) {
    const deadline = now() + retryWindowMs;
    let delayMs = 1000;
    let attempt = 1;
    while (now() < deadline) {
      console.log(`⏳ PostgreSQL unreachable — retrying in ${Math.floor(delayMs / 1000)}s (attempt ${attempt})`);
      await sleep(delayMs);
      health = await checkHealth();
      if (health.connected) break;
      // Exponential backoff, capped at 10s.
      delayMs = Math.min(delayMs * 2, 10000);
      attempt += 1;
    }
  }
  return health;
};

const logUnbootableDatabase = (health) => {
  // An unreachable DB is named by its code at startup: the code's message points at Settings, which is not reachable while the server refuses to start.
  const detail = health.code === 'DATABASE_UNAVAILABLE' ? health.code : health.error;
  const reason = health.connected ? 'required schema missing' : `unreachable (${detail || 'connection failed'})`;
  console.error(`❌ PostgreSQL is required but ${reason} — refusing to start.`);
  console.error('   Set up the database with: npm run setup:db');
  console.error('   Dev/test only: set PGMODE=file in .env to boot without PostgreSQL (unsupported for production).');
};

/**
 * The first pre-route step: hold boot until PostgreSQL connects, or refuse to
 * start when the retry window ends. The schema is not checked here; that is
 * `gateOnDatabase`'s job, after the file migrations. `escapeHatch` skips the
 * probe entirely (the gate still probes and warns).
 */
export const requireDatabaseConnection = async ({ escapeHatch, onUnbootable = () => process.exit(1), ...wait }) => {
  if (escapeHatch) return;
  const health = await waitForDatabase(wait);
  if (health.connected) return;
  logUnbootableDatabase(health);
  await onUnbootable();
};

/**
 * PostgreSQL health gate. An EXISTING install can be reachable but lag the
 * current schema, so a connected-but-incomplete DB gets one `ensureSchema()`
 * upgrade + re-probe BEFORE we declare it unbootable. Both the memory schema and
 * the creative-catalog schema are required — the catalog has no file-backed
 * equivalent.
 *
 * An unreachable DB is retried by `waitForDatabase`. The schema-missing path
 * (connected but incomplete schema) still fails immediately — that is a setup
 * error, not a transient one.
 *
 * `escapeHatch` (MEMORY_BACKEND=file / NODE_ENV=test, dev+test only) downgrades
 * the fail-fast to a warning and skips retry. `onUnbootable` defaults to exiting
 * the process; it is injected so the gate can be exercised without killing the
 * test runner. `sleep`, `now`, and `retryWindowMs` are passed to the retry loop.
 */
export const gateOnDatabase = async ({
  checkHealth,
  ensureSchema,
  escapeHatch,
  onUnbootable = () => process.exit(1),
  sleep,
  now,
  retryWindowMs
}) => {
  let health = await waitForDatabase({ checkHealth, escapeHatch, sleep, now, retryWindowMs });

  // If connected, try to upgrade an incomplete schema.
  if (health.connected && (!health.hasSchema || !health.hasCatalogSchema)) {
    // try/catch is appropriate here: this runs outside the request lifecycle, so
    // an uncaught throw would crash boot. A truly uninitialized DB (base tables
    // absent) makes ensureSchema() throw — log and fall through to the gate.
    try {
      await ensureSchema();
      health = await checkHealth();
    } catch (err) {
      console.error(`🗄️  Schema upgrade on boot failed: ${err.message}`);
    }
  }

  const dbReady = Boolean(health.connected && health.hasSchema && health.hasCatalogSchema);
  if (!escapeHatch && !dbReady) {
    logUnbootableDatabase(health);
    onUnbootable();
  } else if (escapeHatch && !dbReady) {
    console.warn(`⚠️  PostgreSQL unavailable (${health.error || 'no schema'}) — booting via escape hatch; catalog/DB features are disabled.`);
  }
  return { dbReady };
};

/**
 * DB schema + catalog/media migrations, in dependency order. Best-effort as a
 * group (a transient hiccup mid-walk shouldn't crash an otherwise-healthy boot)
 * EXCEPT `runDbMigrations`, which is FATAL: each migration is transactional so a
 * failure rolls back un-applied, but a partially-migrated install serving
 * requests is worse than a hard stop.
 *
 * Order notes: `ensureSchema` first (base tables + the schema_migrations
 * tracking table); the versioned delta runner next, before any store warm or
 * `listen()`, so a half-applied delta can't race a request; `repairUniverseTags`
 * after the bible→catalog promotion so the rows it rewrites exist;
 * `reconcileCanonCatalog` last so it reconciles rows already at the current
 * payload-shape version.
 *
 * `loadDbMigrationRunner` is a separate step from running it on purpose: only a
 * migration that RAN and failed is fatal. A runner module that can't even be
 * loaded falls to the group's log-and-continue handler, exactly as it did when
 * the `await import(...)` sat outside the inner try.
 *
 * Skipped entirely when `!dbReady` (escape hatch) — every step below would throw.
 */
export const runDbAndCatalogMigrations = async ({
  dbReady,
  ensureSchema,
  loadDbMigrationRunner,
  migrateBibleToCatalog,
  repairUniverseTags,
  migrateCatalogPayload,
  reconcileCanonCatalog,
  initMediaAssetIndex,
  seedCatalogAlba,
  onMigrationFailure = () => process.exit(1)
}) => {
  if (!dbReady) return;
  try {
    await ensureSchema();
    const runDbMigrations = await loadDbMigrationRunner();
    try {
      await runDbMigrations();
    } catch (err) {
      console.error(`❌ DB migration failed at boot — refusing to start: ${err?.stack ?? err.message}`);
      onMigrationFailure();
      return;
    }
    await migrateBibleToCatalog();
    await repairUniverseTags();
    await migrateCatalogPayload();
    await reconcileCanonCatalog();
    await initMediaAssetIndex();
    await seedCatalogAlba();
  } catch (err) {
    console.error(`🪄 catalog migrations failed at boot: ${err.message}`);
  }
};

/**
 * Mandatory PostgreSQL store warmups (#1014–1017, #1001, #997) + legacy prune.
 * Each touch forces backend selection and runs a one-time, marker-gated file→DB
 * import that MUST complete before `listen()` — so the first request/sync sees
 * fully-migrated records, never a half-applied import racing a request.
 *
 * Order is load-bearing: series before issues (issues soft-ref series), both
 * before Story Builder (sessions soft-ref both), Creative Director before the
 * prune (the prune stamps a single completion marker once no domain is blocked,
 * so CD's marker must already exist), and `pruneLegacyFiles` LAST for the same
 * reason.
 *
 * A failure here is FATAL, unlike the best-effort catalog migrations above: a
 * store that couldn't select its backend would serve unmigrated/empty data.
 */
export const warmMandatoryStores = async ({
  warmUniverses,
  warmSeries,
  warmIssues,
  warmStoryBuilder,
  warmWritersRoom,
  warmCatalogUserTypes,
  warmCreativeDirector,
  pruneLegacyFiles,
  onWarmFailure = () => process.exit(1)
}) => {
  try {
    await Promise.all([
      warmUniverses(),
      warmSeries().then(() => warmIssues()).then(() => warmStoryBuilder()),
      warmWritersRoom(),
      warmCatalogUserTypes(),
      warmCreativeDirector(),
    ]);
    await pruneLegacyFiles();
  } catch (err) {
    console.error(`❌ Mandatory store warmup failed at boot — refusing to start: ${err?.stack ?? err.message}`);
    onWarmFailure();
  }
};

/**
 * Database phase: gate, then migrate, then (only on a real DB) warm the stores,
 * reconcile the provider connection graph, and arm the Stacker News schedulers. The warm/arm pair is skipped on the
 * escape hatch for the same reason the migrations are — there is no DB to read.
 *
 * Returns the gate result so a caller can branch on `dbReady`.
 */
export const runDatabasePhase = async ({ gate, migrate, warmStores, reconcileProviderGraph, reconcileStackerNews }) => {
  const gateResult = await gate();
  await migrate(gateResult);
  if (gateResult.dbReady) {
    await warmStores();
    // Provider connection graph (#6367): import on first run, then reconcile
    // the DB graph against providers.json — recovering an interrupted
    // projection and absorbing edits a downgraded release or an old client made
    // to the file. AFTER the schema migrations (its tables must exist) and
    // BEFORE listen(), so no request can read a half-reconciled graph. Local
    // I/O only: it reads two stores and writes rows, never a provider.
    await reconcileProviderGraph();
    // OFF by default — arms timers for opted-in accounts only, after their
    // tables exist. No initial sync, no local-LLM call.
    await reconcileStackerNews();
  }
  return gateResult;
};

/**
 * Post-route boot ordering (`runBootSequence`), ending in `startListening()`.
 *
 * PostgreSQL has already connected (the pre-route `awaitDatabase` step), so the
 * background services and recovery steps here may read it. The database phase
 * still owns the schema and migrations.
 *
 * Load-bearing points, in order:
 *   1. `startBackgroundServices` first and NOT awaited — every scheduler in it
 *      is armed, never fired, so nothing below depends on it.
 *   2. `ensureSelf` → `initSyncLog` awaited before anything can mutate brain
 *      records, so sync sequence numbers are loaded before the first append.
 *   3. Brain record recovery AFTER `initSyncLog` (updates append to the sync
 *      log; running earlier mints colliding seqs and corrupts peer cursors).
 *      Interrupted clone recovery is awaited so the first links request cannot
 *      observe an orphaned `cloning` state; inbox recovery remains best-effort
 *      in the background because nothing below reads its result.
 *   4. `initMediaJobQueue` restores the queue before the dependent hooks read
 *      it. The hooks must listen before the queue replays `completed` events.
 *   5. The database phase before `startListening`, so no request can land on a
 *      partially-migrated install.
 *   6. The series-cover backfill MODULE is awaited but the backfill RUN is not:
 *      a cosmetic thumbnail pass must never delay the server accepting
 *      requests, while a script that won't even load is a real breakage and
 *      takes the fatal path.
 *   7. Just before `startListening`, one log line reports each awaited phase's
 *      milliseconds plus the time since process start, so a slow boot names its
 *      slow phase. `now` is injected for the tests; it defaults to
 *      `performance.now()`, whose origin is process start.
 *
 * Returns the chain's promise; a rejection anywhere in it is fatal.
 */
export const runPostRouteSequence = ({
  startBackgroundServices,
  ensureSelf,
  initSyncLog,
  recoverStuckClassifications,
  recoverInterruptedRepoClones,
  initMediaJobQueue,
  initMediaJobDependentHooks,
  recoverStoryboardRuns,
  resumeMediaJobCompletions,
  initSharing,
  recoverCreativeDirectorProjects,
  runDatabasePhase: databasePhase,
  loadSeriesCoverBackfill,
  startListening,
  isStopping = () => false,
  onFatal = () => process.exit(1),
  now = () => performance.now()
}) => {
  if (isStopping()) return Promise.resolve();
  // An awaited boot step can settle after SIGTERM has closed the listeners
  // and quiesced workers. Never re-arm recovery or open a listener afterwards.
  const whileRunning = (step) => () => { if (!isStopping()) return step(); };
  const phaseMs = [];
  const timed = (name, step) => async () => {
    const startedAt = now();
    const result = await step();
    phaseMs.push(`${name}=${Math.round(now() - startedAt)}`);
    return result;
  };
  startBackgroundServices();

  return Promise.resolve()
    .then(whileRunning(timed('self', ensureSelf)))
    .then(whileRunning(timed('syncLog', initSyncLog)))
    .then(whileRunning(timed('cloneRecovery', () => {
      bestEffort(recoverStuckClassifications(), logFailure('Brain recovery failed'));
      return bestEffort(recoverInterruptedRepoClones(), logFailure('Brain clone recovery failed'));
    })))
    .then(whileRunning(timed('mediaQueue', () => initMediaJobQueue({ deferCompletionRecovery: true }))))
    .then(whileRunning(initMediaJobDependentHooks))
    // Awaited: recovery and the completion hooks both rewrite whole boards, so
    // the hooks must not arm until recovery has finished its saves.
    .then(whileRunning(() => bestEffort(recoverStoryboardRuns(), logFailure('Storyboard run recovery failed'))))
    .then(whileRunning(() => {
      // Recovery may wait behind a backup cut; arm it without blocking boot.
      resumeMediaJobCompletions();
    }))
    .then(whileRunning(() => {
      // Sharing attaches directory watchers + drains the offline manifest
      // backlog. Fire-and-forget — a failed bucket shouldn't block boot.
      bestEffort(initSharing(), logFailure('Sharing init failed'));
    }))
    .then(whileRunning(() => {
      // Nudges Creative Director projects the media-queue reload just marked
      // 'failed (interrupted by restart)' so they don't sit frozen. Owns its own
      // failure path (it must resolve the CD recovery gate either way).
      recoverCreativeDirectorProjects();
    }))
    .then(whileRunning(timed('database', databasePhase)))
    .then(whileRunning(timed('coverBackfillLoad', async () => {
      // Load awaited, run not — see point 6 above.
      const backfillSeriesCoverImages = await loadSeriesCoverBackfill();
      if (!isStopping()) bestEffort(backfillSeriesCoverImages(), logFailure('series cover backfill failed at boot'));
    })))
    .then(whileRunning(() => {
      console.log(`⏱️  Boot phases (ms): ${phaseMs.join(' ')} — ${Math.round(now())}ms since process start`);
      return startListening();
    }))
    .catch((err) => {
      if (isStopping()) return;
      console.error(`❌ Instance init failed: ${err.message}`);
      onFatal();
    });
};

/**
 * Inside the `listen()` callback: announce the URLs, arm the process-level
 * safety net, then backfill origin tags before peer polling + sync start — the
 * backfill stamps `originInstanceId` on legacy rows, and polling a peer before
 * it completes would ship untagged records. The brain relay sweep (#8351) also
 * waits for the backfill, so the entries it appends carry the stamped origin;
 * it runs in the background because nothing after it reads its result.
 *
 * The media asset index sweep (#16556) starts right after the safety net and is
 * never awaited: it re-reads every image and video on disk, which on a large
 * library is the slowest part of boot. Until it finishes the gallery serves the
 * previous boot's rows. Its completed-hooks were subscribed before `listen()`
 * (the database phase), so nothing generated meanwhile is missed.
 *
 * Interrupted-run recovery (#16557) starts beside it and is never awaited: it
 * reads every AI run record, which grows without bound. It only closes runs
 * whose owning process and child are proven dead, so nothing this process
 * starts meanwhile can be touched, and a run list served before it finishes
 * shows those runs as still open for a moment.
 */
export const runPostListenSequence = ({
  announceListening,
  setupProcessErrorHandlers,
  reconcileMediaAssetIndex,
  recoverInterruptedRuns,
  backfillOriginInstanceId,
  relayUnloggedBrainRecords,
  startPolling,
  initSyncOrchestrator,
  startBrainScheduler,
  sweepAtomicWriteTemps = () => undefined,
  fillConversationText = () => undefined,
  isStopping = () => false
}) => {
  if (isStopping()) return Promise.resolve();
  announceListening();
  setupProcessErrorHandlers();
  bestEffort(reconcileMediaAssetIndex(), logFailure('Media asset index boot reconcile failed'));
  bestEffort(recoverInterruptedRuns(), logFailure('Interrupted AI run recovery failed'));
  // Reads the changed conversation archives one at a time; never awaited. No provider call.
  bestEffort(fillConversationText(), logFailure('Conversation full-text fill failed'));
  return bestEffort(
    Promise.resolve(backfillOriginInstanceId()).then(() => {
      if (isStopping()) return;
      bestEffort(relayUnloggedBrainRecords(), logFailure('Brain relay sweep failed'));
      startPolling();
      initSyncOrchestrator();
      startBrainScheduler();
      bestEffort(sweepAtomicWriteTemps(), logFailure('Atomic write temp sweep failed'));
    }),
    logFailure('Post-startup init failed')
  );
};
