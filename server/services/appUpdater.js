import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as gitService from './git/sync.js';
import * as pm2Service from './pm2.js';
import { bufferedSpawnOrThrow, prepareCliSpawn } from '../lib/bufferedSpawn.js';
import { parseCommandArgs, validateAppLifecycleCommand, validateCommand } from '../lib/commandSecurity.js';
import { EIDOVERSE_PROCESS_NAME } from '../lib/eidoverse/eidoversePort.js';
import { isDetachedRunning, spawnDetached } from '../lib/detachedSpawn.js';
import { PATHS, sleep } from '../lib/fileUtils.js';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { isDesktopType, usesAppLifecycle } from './appProcessTypes.js';
import { operateAppLifecycle, readAppLifecycleStatus, runAppLifecycleCommand } from './appRuntime/lifecycleCommands.js';
import { startPortosSelfUpdate } from './portosSelfUpdate.js';
import { syncManagedAppFork } from './managedAppRepositories.js';
import { assertEidoverseWorldUpdateReady } from './eidoverse/eidoverseWorldUpgradePreflight.js';
import { eidoverseRecoveryHeld } from './eidoverse/eidoverseRecoveryFence.js';
import { WORKSPACES } from '../lib/ui/copyGlossary.js';

const CMD_TIMEOUT_MS = 5 * 60 * 1000;
const RESTART_WATCH_MS = 10_000;
const RESTART_SAMPLE_MS = 500;

/**
 * Run a command in `cwd`, throwing on timeout, spawn error, or non-zero exit.
 * Thin wrapper over the shared `bufferedSpawnOrThrow` adapter.
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
function runCommand(cmd, args, cwd) {
  return bufferedSpawnOrThrow(cmd, args, { cwd, timeoutMs: CMD_TIMEOUT_MS });
}

/**
 * End the update at a git conflict the pull step could not resolve, handing the
 * checkout to a CoS agent.
 *
 * `updateDefaultBranch` already tried a fast-forward and then a
 * `pull --rebase --autostash`; reaching here means the checkout needs judgement
 * no scripted pull can supply, so nothing downstream may run on it — it may be
 * mid-rebase or carrying conflict markers. The task's first line is stable per
 * repo path so `addTask`'s description+app dedup collapses repeated failed
 * update attempts onto the one open task rather than queueing an agent per click.
 *
 * The CoS task store is imported lazily: this module is reached by every app
 * operation, while the conflict branch is rare, and a static import would pull
 * the whole CoS state graph into that closure (see "Import scoping" in
 * server/AGENTS.md).
 *
 * @returns {Promise<{success: false, steps: object[]}>} the update's own result
 *   shape. Never rejects — a failed enqueue must not mask the conflict message.
 */
async function failWithGitConflict({ app, repoPath, pullResult, stepId, emit, steps }) {
  const error = pullResult.error || 'unknown git error';
  const message = `Could not update ${repoPath}: ${error}. `
    + `A ${WORKSPACES.chiefOfStaff.label} agent has been queued to resolve it.`;
  emit(stepId, 'error', message);
  steps.push({ step: stepId, success: false, message });
  const label = app?.name || repoPath;
  const branch = pullResult.branch || 'the default branch';
  // `app` is what routes the agent's workspace: agentWorkspacePrep resolves the
  // cwd as `getAppWorkspace(metadata.app)`, which returns the app's PRIMARY
  // repoPath. A companion repository has no app record of its own, so claiming
  // the app there would spawn the agent in the wrong checkout — one that isn't
  // even conflicted. Only the primary repo may carry it; a companion conflict
  // runs from the default workspace and is steered by the absolute path below.
  const isPrimaryRepo = app?.repoPath === repoPath;
  const task = {
    description: `Resolve git conflict in ${label} at ${repoPath}`,
    priority: 'HIGH',
    app: (isPrimaryRepo && app?.id) || null,
    context: `Updating ${label} failed: the checkout could not be brought onto origin/${branch}. `
      + `A fast-forward and then a rebase with --autostash were both attempted. `
      + `Error: ${error}\n\n`
      + `The conflicted repository is at ${repoPath}`
      + (isPrimaryRepo ? '' : ` — a companion repository of ${label}, NOT your default workspace, so work there explicitly`)
      + `. Finish or abort any in-progress rebase, reconcile the working tree, commit or restore the `
      + `stashed work, then leave the checkout clean on origin/${branch} so the update can be re-run.`,
    position: 'top'
  };
  const created = await import('./cos/cosTaskStore.js')
    .then(({ addTask }) => addTask(task, 'internal'))
    .catch((err) => {
      console.error(`❌ Failed to queue conflict-resolution task for ${label}: ${err.message}`);
      return null;
    });
  if (created?.duplicate) {
    console.log(`⚠️ Conflict-resolution task already open for ${label} (${created.id})`);
  } else if (created) {
    console.log(`🔀 Queued conflict-resolution task ${created.id} for ${label} on ${branch}`);
  }
  return { success: false, steps };
}

// Per-app lock to prevent concurrent updates
const updatingApps = new Set();
const DASHBOARD_OPEN_SCRIPT = 'scripts/open-ui-in-browser.js';
const DASHBOARD_OPEN_CONTROL_DIR = join(tmpdir(), 'portos-dashboard-open');

/**
 * Start the post-update dashboard handoff before any PortOS process is
 * restarted. The handoff is deliberately detached through the shared
 * double-fork helper: PM2's tree-kill would otherwise take the helper down
 * with portos-server before it can wait for the browser to return.
 *
 * Only the paths that restart PortOS from HERE need it. The delegated
 * self-update does not: update.sh runs `open-ui-in-browser.js` itself once the
 * ecosystem is back up.
 *
 * @param {object} app
 * @returns {Promise<void>}
 */
async function startDashboardHandoff(app) {
  if (app.id !== PORTOS_APP_ID) return;

  const scriptPath = join(app.repoPath, DASHBOARD_OPEN_SCRIPT);
  const alreadyRunning = await isDetachedRunning(DASHBOARD_OPEN_CONTROL_DIR, {
    executable: process.execPath,
    args: [scriptPath],
  }).catch((err) => {
    // Do not let an unreadable control dir be mistaken for an idle one: the
    // detached helper clears stale sentinels before launching and could then
    // race a handoff that is still alive after the previous PM2 restart.
    console.error(`⚠️ Dashboard auto-open status check failed: ${err.message}`);
    return true;
  });
  if (alreadyRunning) return;

  const handoff = await spawnDetached(
    process.execPath,
    [scriptPath],
    // spawnDetached leaves this process's tree on every platform — pm2 kills on
    // Windows with `taskkill /T`, which walks the same parent tree the POSIX
    // double-fork escapes, so without it the handoff dies with portos-server.
    { cwd: app.repoPath, controlDir: DASHBOARD_OPEN_CONTROL_DIR, cleanup: true },
  ).catch((err) => {
    console.error(`⚠️ Dashboard auto-open could not start: ${err.message}`);
    return null;
  });
  handoff?.on('error', (err) => {
    console.error(`⚠️ Dashboard auto-open failed: ${err.message}`);
  });
}

/**
 * Whether two filesystem paths name the same directory. A trailing slash, a
 * symlinked checkout, or a different case on APFS/NTFS all spell one path more
 * than one way — and the caller below turns "these differ" into "take the
 * ATTACHED spawn", which is exactly the headless failure of #5976. Resolve
 * symlinks where possible, and case-fold on the platforms whose filesystems
 * are case-insensitive by default (mirrors `scripts/lib/directInvocation.js`).
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function isSamePath(a, b) {
  if (!a || !b) return false;
  const caseFold = process.platform === 'win32' || process.platform === 'darwin';
  const normalize = (path) => {
    // realpath throws when the path does not exist yet; resolve() alone still
    // collapses a trailing slash and any '..' segment.
    const absolute = (() => {
      try {
        return realpathSync(resolve(path));
      } catch {
        return resolve(path);
      }
    })();
    return caseFold ? absolute.toLowerCase() : absolute;
  };
  return normalize(a) === normalize(b);
}

/**
 * Run a full update cycle for an app:
 * 1. switch to origin's default branch and fast-forward it
 * 2. run an explicitly declared app update routine, when one exists
 * 3. restart the app's PM2 processes
 *
 * A generic managed app must opt in to dependency installs, migrations, or a
 * build: guessing those steps from a package.json can freeze or break apps
 * whose lifecycle does not resemble PortOS.
 *
 * PortOS itself is a managed app. Its compatibility shim and shared Node
 * update lifecycle are delegated to `portosSelfUpdate` — the same launcher the Update
 * page uses — which owns the restart and the dashboard handoff for that case.
 * That branch resolves as soon as the detached script is RUNNING and reports
 * `selfUpdateStarted`, because this process does not outlive the script's
 * `pm2 delete`.
 *
 * @param {object} app - The app object (must have repoPath, pm2ProcessNames, pm2Home)
 * @param {function} emit - Callback (step, status, message) for progress updates
 * @param {object} [options]
 * @param {boolean} [options.syncFork] - fast-forward the origin fork first
 * @param {boolean} [options.acknowledgeFork] - PortOS preflight acknowledgement
 * @param {boolean} [options.acknowledgePersistentMindImageBackup] - PortOS preflight acknowledgement
 * @returns {Promise<{success: boolean, steps: object[], selfUpdateStarted?: boolean}>}
 */
export async function updateApp(app, emit, options = {}) {
  const dir = app.repoPath;
  if (updatingApps.has(dir)) {
    return { success: false, steps: [{ step: 'lock', success: false, message: 'Update already in progress' }] };
  }
  updatingApps.add(dir);

  try {
    if (options.installPackages) {
      const { installManagedPackages } = await import('./worktree/installManagedPackages.js');
      return await installManagedPackages(app, emit, (manager, args, cwd) => {
        const invocation = prepareCliSpawn(manager, args);
        return bufferedSpawnOrThrow(invocation.command, invocation.args, { cwd, timeoutMs: CMD_TIMEOUT_MS, processGroup: true, shell: false });
      });
    }
    return await _doUpdate(app, emit, options);
  } finally {
    updatingApps.delete(dir);
  }
}

async function restartUpdatedProcess(app, name) {
  if (app.privateLaunchPolicy) {
    const options = await (await import('./appOnboarding.js')).privateLaunchOptions(app);
    return pm2Service.restartFromEcosystem(name, app.repoPath, app.pm2Home, options);
  }
  if (name === EIDOVERSE_PROCESS_NAME) {
    const { restartEidoverseProcess } = await import('./eidoverse/eidoverseLaunch.js');
    return restartEidoverseProcess(app);
  }
  // PortOS cannot delete its own processes, and desktop apps are command-launched.
  if (app.id === PORTOS_APP_ID || isDesktopType(app.type)) return pm2Service.restartApp(name, app.pm2Home);
  // Recreate ecosystem-declared processes so a launcher the pull changed takes effect.
  return pm2Service.restartFromEcosystem(name, app.repoPath, app.pm2Home);
}

async function readRestartProcesses(name, pm2Home) {
  const processes = await pm2Service.listProcessesStrict(pm2Home);
  return processes?.filter(process => process.name === name) ?? null;
}

async function observeRestart(name, pm2Home, before, recreated = false) {
  const end = performance.now() + RESTART_WATCH_MS;
  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(resolve, RESTART_WATCH_MS, null); });
  const baselines = new Map();
  // The last PM2 read that completed. A null sample (the read missed the deadline or PM2 gave no answer)
  // is not a verdict, so it must not erase the earlier answers.
  let current;
  try {
    do {
      const sample = await Promise.race([readRestartProcesses(name, pm2Home), deadline]);
      if (sample !== null) current = sample;
      if (sample?.length === 0) return 'PM2 reports no matching process';
      for (const process of sample ?? []) {
        if (['errored', 'stopped'].includes(process.status)) return `PM2 reports ${process.status}`;
        if (!baselines.has(process.pm_id)) {
          // A recreated entry starts at zero, so crashes before our first sample still count.
          // PM2 can hand it the deleted entry's pm_id, so a matching id does not mean the same entry.
          const previous = recreated ? undefined : before?.find(entry => entry.pm_id === process.pm_id);
          // An explicit restart increments the same entry's counter only from online/launching.
          const baseline = before === null && !recreated ? process.restarts
            : previous ? previous.restarts + (['online', 'launching'].includes(previous.status) ? 1 : 0) : 0;
          baselines.set(process.pm_id, baseline);
        }
        if (process.restarts - baselines.get(process.pm_id) >= 2) return 'restarted at least twice after the update';
      }
      const remaining = end - performance.now();
      if (remaining > 0) await sleep(Math.min(RESTART_SAMPLE_MS, remaining));
    } while (performance.now() < end);
    if (!current) return 'PM2 status could not be verified';
    if (before && current.length < before.length) return 'PM2 reports fewer instances than before the restart';
    const offline = current.find(process => process.status !== 'online');
    return offline ? `PM2 still reports ${offline.status}` : null;
  } finally {
    clearTimeout(timer);
  }
}

async function restartAndCheckProcess(app, name) {
  const before = await readRestartProcesses(name, app.pm2Home);
  const failure = await restartUpdatedProcess(app, name).then(
    (result) => result?.success === false ? (result.error || 'PM2 refused the restart')
      : observeRestart(name, app.pm2Home, before, result?.recreated?.includes(name) === true),
    (error) => error.message,
  );
  if (!failure) return null;
  const logs = await pm2Service.getLogs(name, 10, app.pm2Home, { errorOnly: true }).catch(() => '');
  const lastError = logs.trim().split(/\r?\n/).at(-1)?.trim();
  return `${name}: ${failure}${lastError ? `. Last PM2 error: ${lastError}` : ''}`;
}

function standardUpdateScriptPath(dir) {
  return join(dir, process.platform === 'win32' ? 'update.ps1' : 'update.sh');
}

/** The checkout's declared `portos:update` package script, or undefined (never for command-managed apps). */
async function readPackageUpdate(dir, commandManaged) {
  const pkgPath = join(dir, 'package.json');
  if (commandManaged || !existsSync(pkgPath)) return undefined;
  const pkg = JSON.parse(await readFile(pkgPath, 'utf-8'));
  return pkg?.scripts?.['portos:update'];
}

/** True when the app's update routine is the checkout's standard update script (no custom command or package script). */
async function usesStandardUpdateScript(dir, commandManaged, configuredUpdate) {
  if (commandManaged || configuredUpdate) return false;
  if (await readPackageUpdate(dir, commandManaged)) return false;
  return existsSync(standardUpdateScriptPath(dir));
}

/**
 * Phase 1 (Eidoverse only): verify save formats, prepare a rehearsal/recovery,
 * and settle which processes restart afterwards.
 * @returns {Promise<{managedRecovery: object|undefined, processNames: string[]}>}
 */
async function preflightEidoverseUpdate(app, emit, steps, processNames, { syncFork, automatic, eidoverseSession }) {
  emit('eidoverse-world-check', 'running', 'Checking Eidoverse save formats...');
  const saveCheck = await assertEidoverseWorldUpdateReady(app, {
    prepareRehearsal: async (selection, inspect) => {
      emit('eidoverse-world-check', 'running', 'Preparing an isolated rehearsal of the selected legacy save...');
      const { prepareEidoverseUpdateRehearsal } = await import('./eidoverse/eidoverseUpdateRehearsal.js');
      return prepareEidoverseUpdateRehearsal(app, selection, inspect, syncFork, { recover: !automatic, session: eidoverseSession });
    },
  }).catch(error => {
    emit('eidoverse-world-check', 'failed', error.message);
    throw error;
  });
  const { inactiveWarning, managedRecovery } = saveCheck;
  if (managedRecovery) {
    const status = await pm2Service.getAppStatusStrict(EIDOVERSE_PROCESS_NAME, app.pm2Home);
    if (!status || !['online', 'launching', 'waiting restart', 'stopped', 'errored', 'not_found'].includes(status.status)) {
      const message = 'Could not confirm whether Eidoverse should restart after recovery. No save was converted.';
      emit('eidoverse-world-check', 'failed', message);
      throw eidoverseRecoveryHeld(message);
    }
    processNames = processNames.filter(name => name !== EIDOVERSE_PROCESS_NAME);
    if (['online', 'launching', 'waiting restart'].includes(status.status)) processNames.push(EIDOVERSE_PROCESS_NAME);
  }
  if (inactiveWarning) {
    emit('eidoverse-world-check', 'warning', inactiveWarning);
    steps.push({ step: 'eidoverse-world-check', success: true, warning: inactiveWarning });
  } else {
    emit('eidoverse-world-check', 'done', managedRecovery ? 'Legacy save and existing owner verified for this update'
      : `No incompatible save markers found (world join and ${WORKSPACES.chiefOfStaff.label} status not checked)`);
  }
  return { managedRecovery, processNames };
}

/** Sync the origin fork from canonical upstream; returns the runtime merge outcome, if any. */
async function syncAppFork(app, emit, steps) {
  emit('git-sync-fork', 'running', 'Syncing the origin fork from canonical upstream...');
  const sync = await syncManagedAppFork(app, { includeRuntimeBranch: app.id !== PORTOS_APP_ID });
  const syncMessage = sync.alreadyUpToDate
    ? `${sync.fullName} is already current`
    : `Synced ${sync.fullName} from ${sync.source}`;
  const { runtimeMerge } = sync;
  const message = runtimeMerge
    ? `${syncMessage}. ${runtimeMerge.alreadyUpToDate
      ? `${runtimeMerge.target} already contains ${runtimeMerge.source}`
      : `Merged ${runtimeMerge.source} into ${runtimeMerge.target}`}`
    : syncMessage;
  emit('git-sync-fork', 'done', message);
  steps.push({ step: 'git-sync-fork', success: true, message });
  return runtimeMerge;
}

/** Hand PortOS's own update to the detached self-updater and return the final result. */
async function delegateToPortosSelfUpdate(emit, steps, { automatic, acknowledgeInterruption, acknowledgeFork, acknowledgePersistentMindImageBackup, targetCommit }) {
  // PortOS is itself a managed app, so an App Management update reaches
  // update.sh through THIS path. `portosSelfUpdate` owns everything about
  // launching that script — including why nothing may await it — and this
  // returns the moment it is running. Read that module before changing this.
  //
  // `refresh` runs the standard lifecycle without a newer release. The
  // supervisor owns the checkout before its script pulls any source.
  //
  // No `io`: App Management renders the run from its own `app:update:step`
  // frames (`onStep`), so mirroring the whole stream onto
  // `portos:update:*` as well would double the fan-out for no new reader.
  const launch = await startPortosSelfUpdate({
    ...(automatic ? { automatic } : {}),
    ...(acknowledgeInterruption ? { acknowledgeInterruption } : {}),
    acknowledgeFork,
    acknowledgePersistentMindImageBackup,
    preflightAlreadyRun: true,
    mode: 'refresh',
    ...(targetCommit ? { targetCommit } : {}),
    onStep: emit,
  });
  const launched = 'PortOS update running — this process restarts as part of it';
  emit('app-update', 'running', launched);
  steps.push({ step: 'app-update', success: true, message: launched });
  return { success: true, steps, selfUpdateStarted: true, supervisorPid: launch.supervisorPid,
    completed: launch.completed, completion: launch.completion };
}

/**
 * Phase 2: pull the app checkout (or the pinned Eidoverse commit) and its
 * companion repositories.
 * @returns {Promise<object|null>} a failure result on an unresolved git conflict, else null
 */
async function pullAppRepositories(app, emit, steps, { managedRecovery, runtimeMerge }) {
  const dir = app.repoPath;
  emit('git-pull', 'running', runtimeMerge ? `Updating from origin/${runtimeMerge.target}...` : 'Updating from origin default branch...');
  const pullResult = managedRecovery
    ? await import('./eidoverse/eidoversePinnedCheckout.js')
      .then(({ updatePinnedEidoverseCheckout }) => updatePinnedEidoverseCheckout(dir, { branch: managedRecovery.branch, commit: managedRecovery.commit }))
      .catch(() => {
        const message = 'The managed checkout could not advance to the exact reviewed Worlds commit. No save was converted.';
        emit('eidoverse-world-check', 'failed', message);
        throw eidoverseRecoveryHeld(message);
      })
    : runtimeMerge
      ? await gitService.updateDefaultBranch(dir, { expectedRuntime: runtimeMerge })
      : await gitService.updateDefaultBranch(dir);
  if (pullResult.conflict) {
    return failWithGitConflict({ app, repoPath: dir, pullResult, stepId: 'git-pull', emit, steps });
  }
  const pullMsg = pullResult.output?.trim() || `${pullResult.branch} is up to date`;
  emit('git-pull', 'done', pullMsg);
  steps.push({ step: 'git-pull', success: true, message: pullMsg });

  const companionRepoPaths = Array.isArray(app.companionRepoPaths)
    ? [...new Set(app.companionRepoPaths)].filter((path) => path && path !== dir)
    : [];
  for (let index = 0; index < companionRepoPaths.length; index += 1) {
    const companionPath = companionRepoPaths[index];
    const stepId = `git-pull:companion-${index + 1}`;
    emit(stepId, 'running', `Pulling companion repository ${index + 1}/${companionRepoPaths.length}...`);
    const companionPull = await gitService.updateDefaultBranch(companionPath);
    if (companionPull.conflict) {
      return failWithGitConflict({ app, repoPath: companionPath, pullResult: companionPull, stepId, emit, steps });
    }
    const companionMessage = companionPull.output?.trim() || `${companionPull.branch} is up to date`;
    emit(stepId, 'done', companionMessage);
    steps.push({ step: stepId, success: true, message: companionMessage });
  }
  return null;
}

/**
 * Phase 3: install Eidoverse dependencies, run the declared update routine
 * from the freshly pulled checkout, then apply any managed save recovery.
 * @returns {Promise<{app: object}|{failure: object}>} the (possibly re-synced) app, or a failure result
 */
async function runDeclaredUpdateRoutine(app, emit, steps, ctx) {
  const { commandManaged, configuredUpdate, isEidoverse, detachSelfUpdate, managedRecovery } = ctx;
  const dir = app.repoPath;
  let packageManagerCommand = ctx.packageManagerCommand;

  if (isEidoverse) {
    emit('app-update', 'running', 'Installing Eidoverse Worlds dependencies...');
    try {
      const { installEidoverseDependencies } = await import('./eidoverse/eidoverse.js');
      const { command } = await installEidoverseDependencies(dir);
      const { syncEidoverseStartCommand } = await import('./eidoverse/eidoverseLaunch.js');
      app = await syncEidoverseStartCommand(app, command);
      packageManagerCommand = command;
    } catch (error) {
      const message = error.message;
      emit('app-update', 'error', message);
      steps.push({ step: 'app-update', success: false, message });
      return { failure: { success: false, steps } };
    }
  }

  // Read declared update routines from the newly pulled checkout.
  const packageUpdate = await readPackageUpdate(dir, commandManaged);
  const standardScriptPath = standardUpdateScriptPath(dir);
  const usesStandardScript = !commandManaged && !configuredUpdate && !packageUpdate && existsSync(standardScriptPath);
  const hasUpdateRoutine = configuredUpdate || packageUpdate || usesStandardScript;
  if (commandManaged && configuredUpdate) {
    emit('app-update', 'running', 'Running the configured app update command...');
    await runAppLifecycleCommand(app, 'update', configuredUpdate);
    emit('app-update', 'done', 'App update routine complete');
  } else if (hasUpdateRoutine) {
    // A configured runtime may be an absolute Bun path, which is trusted app
    // configuration but not a commandSecurity allowlist token. Only free-form
    // registry commands go through that parser; the package-script form is a
    // fixed argument list selected by PortOS.
    const command = configuredUpdate
      ? validateCommand(configuredUpdate)
      : packageUpdate
        ? { valid: true, baseCommand: packageManagerCommand, args: ['run', 'portos:update'] }
        : process.platform === 'win32'
          ? { valid: true, baseCommand: 'powershell', args: ['-ExecutionPolicy', 'Bypass', '-File', standardScriptPath] }
          : { valid: true, baseCommand: standardScriptPath, args: [] };
    if (!command.valid) throw new Error(`Update command is not allowed: ${command.error}`);
    if (app.id === PORTOS_APP_ID && !detachSelfUpdate) {
      // Never silent: this is PortOS about to run its update routine ATTACHED,
      // and an attached run is what left the install headless in #5976. Name
      // which of the three narrowings declined it, so an operator debugging the
      // misconfiguration is not sent after the wrong one.
      const reason = configuredUpdate
        ? 'a custom update command is configured'
        : packageUpdate
          ? 'a portos:update package script is configured'
          : 'repoPath is not this checkout';
      console.log(`⚠️ PortOS update is using the attached path — ${reason}`);
    }
    emit('app-update', 'running', 'Running the app update routine...');
    await runCommand(command.baseCommand, command.args, dir);
    emit('app-update', 'done', 'App update routine complete');
  } else if (isEidoverse) {
    emit('app-update', 'done', 'Eidoverse Worlds dependencies installed');
  }
  if (isEidoverse || hasUpdateRoutine) {
    steps.push({ step: 'app-update', success: true });
  }

  if (managedRecovery) {
    emit('eidoverse-world-check', 'running', 'Backing up and converting the legacy save with the Worlds runtime stopped...');
    try {
      const [{ applyEidoverseManagedRecovery }, { stopEidoverseWriter }] = await Promise.all([
        import('./eidoverse/eidoverseManagedRecovery.js'), import('./eidoverse/eidoverseWorldFounding.js'),
      ]);
      await applyEidoverseManagedRecovery(app, managedRecovery, () => stopEidoverseWriter(app));
    } catch (error) {
      emit('eidoverse-world-check', 'failed', error.message);
      throw error;
    }
    const message = 'Verified backup, save conversion, and replay with existing owner permissions.';
    emit('eidoverse-world-check', 'done', message);
    steps.push({ step: 'eidoverse-world-check', success: true, message });
  }
  return { app };
}

/**
 * Phase 4: restart the app through its lifecycle commands or PM2.
 * @returns {Promise<object|null>} a failure result, else null
 */
async function restartAppAfterUpdate(app, emit, steps, { commandManaged, previousLifecycleStatus, configuredUpdate, declaredNames, processNames }) {
  if (commandManaged) {
    if (previousLifecycleStatus === 'online') {
      emit('restart', 'running', 'Restarting with the app’s configured lifecycle...');
      try {
        const current = await readAppLifecycleStatus(app);
        await operateAppLifecycle(app, current === 'stopped' ? 'start' : 'restart');
      } catch (error) {
        emit('restart', 'error', error.message);
        steps.push({ step: 'restart', success: false, message: error.message });
        return { success: false, steps };
      }
      emit('restart', 'done', 'App is accepting connections');
      steps.push({ step: 'restart', success: true });
    } else {
      if (configuredUpdate && await readAppLifecycleStatus(app) !== 'stopped') {
        const message = 'The update command did not leave the app confirmed stopped. Check its native supervisor.';
        emit('restart', 'error', message);
        steps.push({ step: 'restart', success: false, message });
        return { success: false, steps };
      }
      const message = 'App was stopped before the update and was not restarted';
      emit('restart', 'skipped', message);
      steps.push({ step: 'restart', success: true, skipped: true, message });
    }
  }

  if (declaredNames.length > 0 && processNames.length === 0) {
    const msg = 'App is not running — checkout updated without restarting';
    emit('restart', 'skipped', msg);
    steps.push({ step: 'restart', success: true, skipped: true, message: msg });
  }
  if (processNames.length > 0) {
    // Saves may have changed while pulling or building. Check again before
    // restarting the sequencer on the newly updated checkout.
    if (processNames.includes(EIDOVERSE_PROCESS_NAME)) {
      await assertEidoverseWorldUpdateReady(app).catch(error => {
        emit('eidoverse-world-check', 'failed', error.message);
        throw error;
      });
    }
    emit('restart', 'running', 'Restarting app...');
    await startDashboardHandoff(app);
    const restartResults = await Promise.all(processNames.map(name => restartAndCheckProcess(app, name)));
    const failures = restartResults.filter(Boolean);
    if (failures.length > 0) {
      const message = failures.join('; ');
      emit('restart', 'error', message);
      steps.push({ step: 'restart', success: false, message });
      return { success: false, steps };
    }
    emit('restart', 'done', `Restarted ${processNames.length} process(es)`);
    steps.push({ step: 'restart', success: true });
  }
  return null;
}

async function _doUpdate(app, emit, {
  syncFork = false,
  acknowledgeFork = false,
  acknowledgePersistentMindImageBackup = false,
  automatic = false,
  acknowledgeInterruption = false,
  eidoverseSession,
  targetCommit,
}) {
  const dir = app.repoPath;
  const steps = [];
  const packageManager = app.type === 'bun' ? 'bun' : 'npm';
  const configuredRuntime = parseCommandArgs(app.startCommands?.[0] || '')[0];
  const packageManagerCommand = packageManager === 'bun' && configuredRuntime
    ? configuredRuntime
    : packageManager;

  const commandManaged = usesAppLifecycle(app);
  const configuredUpdate = typeof app.updateCommand === 'string' ? app.updateCommand.trim() : '';
  if (commandManaged && configuredUpdate) {
    const command = validateAppLifecycleCommand(configuredUpdate);
    if (!command.valid) {
      const message = `Invalid update command: ${command.error}. No files were updated.`;
      emit('app-update', 'error', message);
      return { success: false, steps: [{ step: 'app-update', success: false, message }] };
    }
  }
  // PortOS running THIS checkout's own standard update script is the one case
  // whose update routine deletes the process awaiting it — and the only shape
  // updateExecutor knows how to launch, since it resolves update.sh from
  // `PATHS.root` rather than from the app record. Both narrowings matter: a
  // PortOS record carrying a custom `updateCommand`, or pointing somewhere
  // other than this checkout, keeps the ordinary attached path rather than
  // silently running a different script than the one configured. Only that
  // checkout can qualify, so no other app reads its package.json before the pull.
  const detachSelfUpdate = app.id === PORTOS_APP_ID && isSamePath(dir, PATHS.root)
    && await usesStandardUpdateScript(dir, commandManaged, configuredUpdate);
  // Only the self-updater can install one exact commit. Any other routine would
  // pull the branch tip, which is what a pinned update must never do.
  if (targetCommit && !detachSelfUpdate) {
    const message = 'This PortOS app record does not run the standard self-updater, so it cannot install the commit CI passed. No files were updated.';
    emit('app-update', 'error', message);
    return { success: false, steps: [{ step: 'app-update', success: false, message }] };
  }
  // Snapshot what is running BEFORE any step: `pm2 restart` on a stopped
  // process would START it, and an update routine that stops its own
  // processes must not read as "the app was not running". The detached
  // self-updater brings the ecosystem back up and does the dashboard
  // handoff. Do not ask the outer app updater to restart it too.
  const declaredNames = detachSelfUpdate || commandManaged ? [] : (app.pm2ProcessNames || []);
  let processNames = commandManaged ? [] : await pm2Service.getProcessesToRestartOnUpdate(declaredNames, app.pm2Home);
  const previousLifecycleStatus = commandManaged ? await readAppLifecycleStatus(app) : null;
  if (previousLifecycleStatus === 'unknown') {
    const message = 'Could not read the app’s local status. No files were updated.';
    emit('restart', 'error', message);
    return { success: false, steps: [{ step: 'restart', success: false, message }] };
  }

  const isEidoverse = declaredNames.includes(EIDOVERSE_PROCESS_NAME);
  let managedRecovery;
  if (isEidoverse) {
    ({ managedRecovery, processNames } = await preflightEidoverseUpdate(app, emit, steps, processNames, { syncFork, automatic, eidoverseSession }));
  }
  const runtimeMerge = syncFork ? await syncAppFork(app, emit, steps) : undefined;

  if (detachSelfUpdate) {
    return delegateToPortosSelfUpdate(emit, steps, { automatic, acknowledgeInterruption, acknowledgeFork, acknowledgePersistentMindImageBackup, targetCommit });
  }

  const pullFailure = await pullAppRepositories(app, emit, steps, { managedRecovery, runtimeMerge });
  if (pullFailure) return pullFailure;

  const routine = await runDeclaredUpdateRoutine(app, emit, steps, {
    commandManaged, configuredUpdate, isEidoverse, detachSelfUpdate, managedRecovery, packageManagerCommand,
  });
  if (routine.failure) return routine.failure;

  const restartFailure = await restartAppAfterUpdate(routine.app, emit, steps, {
    commandManaged, previousLifecycleStatus, configuredUpdate, declaredNames, processNames,
  });
  return restartFailure ?? { success: true, steps };
}
