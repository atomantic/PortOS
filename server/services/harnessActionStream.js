/**
 * The SSE runner behind every harness lifecycle action — install, update,
 * remove.
 *
 * Extracted from `routes/providers.js`, which owned the install stream inline,
 * so the Harnesses page can drive update and remove through the SAME single
 * child, single-flight guard, and disconnect-cancels contract. Two copies of
 * that loop would mean two independent guards, and npm's global prefix plus the
 * vendor install scripts all write ONE bin directory — an update racing an
 * install there is exactly the corruption the guard exists to prevent.
 *
 * Installing, updating, or removing a global CLI mutates host state, so every
 * caller is a POST even though the response is SSE-encoded, and the browser
 * reads it with fetch rather than EventSource (which auto-reconnects and would
 * relaunch non-idempotent work on a dropped stream).
 *
 * The request names a runtime *id* and an *action*, both table lookups. The
 * command, package and URL come from `providerRuntimeInstaller.js`'s fixed
 * table, so no request input ever reaches a shell word.
 */

import { createLineReader } from '../lib/streamLines.js';
import { onClientDisconnect, openSseStream } from '../lib/sseDownload.js';
import { createInstallLogger } from '../lib/installLogger.js';
import { ServerError } from '../lib/errorHandler.js';
import { acquireSoftwareJob } from './softwareJobLock.js';
import { markSoftwareChanged } from '../lib/softwareJobLog.js';
import { PII_REPLACEMENTS, redactPii } from '../lib/piiRedactionPatterns.js';
import { scrubSecretTokens } from '../lib/secretText.js';
import { scrubHomePath } from '../lib/homePath.js';
import { stripAnsi } from '../lib/ansiStrip.js';
import { compareHarnessVersions } from '../lib/harnessOutput.js';
import { escapeRegExp } from '../lib/textUtils.js';
import { recordSoftwareMaintenance } from './softwareHistory.js';
import { emitToOperatorsOn } from './socketIo.js';
import { runtimeUpdateEvents } from './runtimeUpdateEvents.js';
import { maintenance } from '../lib/maintenanceAdmission.js';
import { processAbsent } from '../lib/maintenanceDeferredUpdate.js';
import { spawnHarnessActionSupervisor } from './harnessActionSupervisor.js';
import { isSupervisorOnly } from './harnessProcessGroup.js';
import {
  buildRuntimeActionCommand,
  describeRuntimeInstall,
  getProviderRuntime,
  getProviderRuntimeStatus,
  getRuntimeUninstallTarget,
  RUNTIME_ACTIONS,
  spawnRuntimeInstaller,
  stopRuntimeInstaller,
} from './provider/providerRuntimeInstaller.js';

/**
 * One global CLI action at a time — npm's global prefix and the vendor install
 * scripts all write the same bin directory. A lightweight re-entrancy guard for
 * a double-click or a second browser tab, shared by every action so an update
 * cannot start while an install is mid-write. The child stays owned by the
 * request so a client disconnect can terminate it.
 */
let actionInFlight = null;
const CAN_SUPERVISE = process.platform === 'darwin' || process.platform === 'linux';
const MAX_VENDOR_LINE = 200;

/**
 * The one line of vendor output a failure message keeps, redacted before it is
 * cut. It reaches the server log and the saved history, so home paths must
 * already be in a form `softwareHistory.js` will not rewrite.
 */
function redactVendorLine(line) {
  const text = scrubSecretTokens(redactPii(scrubHomePath(line), PII_REPLACEMENTS.bracketed))
    .replace(/\/(?:Users|home)\/[^/\s"'`]+/g, '~')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX_VENDOR_LINE ? `${text.slice(0, MAX_VENDOR_LINE - 1)}…` : text;
}

async function waitForGroup(pid, onWaiting) {
  if (!pid) return;
  let notified = false;
  while (!processAbsent(-pid)) {
    if (!notified) { notified = true; onWaiting(); }
    await new Promise(resolve => { const timer = setTimeout(resolve, 500); timer.unref?.(); });
  }
}

/** Test-only: clear a guard left set by an aborted run. */
export function __resetHarnessActionGuard() {
  actionInFlight = null;
}

/**
 * Per-action copy. `skipWhenInstalled` carries both the short-circuit message
 * AND, by its absence, the "this action needs the harness present" rule — the
 * two are the same fact stated once: an action that has nothing to do when the
 * CLI is there is exactly the one that has something to do when it isn't.
 *
 * Install is the only action with that short-circuit. Update deliberately has
 * none: "you are on the latest" is the vendor updater's answer to give, not
 * ours to guess from a registry read that may be stale or unavailable.
 *
 * Keyed by the same strings as `RUNTIME_ACTIONS`; `providerRuntimeInstaller.test.js`
 * pins the two together, because a fourth action would otherwise reach
 * `ACTION_COPY[action]` as `undefined` and crash mid-stream.
 */
export const HARNESS_ACTION_COPY = Object.freeze({
  install: { verb: 'Installing', noun: 'installer', skipWhenInstalled: 'Already installed — nothing to do.' },
  update: { verb: 'Updating', noun: 'updater', skipWhenInstalled: null },
  uninstall: { verb: 'Removing', noun: 'uninstaller', skipWhenInstalled: null },
});

function validateHarnessActionTarget(runtimeId, action) {
  if (!RUNTIME_ACTIONS.includes(action)) {
    throw new ServerError('Unknown harness action', { status: 400, code: 'UNKNOWN_HARNESS_ACTION', context: { action: String(action || '') } });
  }
  // Table lookups only (no I/O), so a bad request is a plain 400 instead of a
  // stream that only says "no" once the modal is up. The real probe waits until
  // the disconnect handler is registered below.
  const row = getProviderRuntime(runtimeId);
  if (!row) {
    throw new ServerError('Unknown provider runtime', { status: 400, code: 'UNKNOWN_RUNTIME', context: { runtime: String(runtimeId || '') } });
  }
  if (!buildRuntimeActionCommand(row.id, action)) {
    throw new ServerError(
      `PortOS cannot ${action} ${row.label} — it was not installed from a package manager PortOS drives. Follow the vendor instructions instead.`,
      { status: 400, code: 'UNSUPPORTED_HARNESS_ACTION', context: { runtime: row.id, action } },
    );
  }
  return row;
}

/**
 * Run one harness action, streaming the child's output to the browser as SSE.
 *
 * Resolves once the stream has ended. Throws only BEFORE the headers are
 * flushed (unknown id, unsupported action) — after that point every failure is
 * reported as a terminal SSE frame, because the error middleware can no longer
 * send a JSON body to this response.
 *
 * @param {import('../lib/http/index.js').Request} req
 * @param {import('../lib/http/index.js').Response} res
 * @param {{runtime: unknown, action?: string}} params
 */
export async function streamHarnessAction(req, res, { runtime: runtimeId, action = 'install', requireSupervisor = false,
  expectedVersion = null, reviewed = null, preflightTimeoutMs = 15_000 }) {
  const row = validateHarnessActionTarget(runtimeId, action);
  const { send, safeEnd } = openSseStream(res);
  return executeHarnessAction({
    row,
    action,
    requireSupervisor,
    expectedVersion,
    reviewed,
    preflightTimeoutMs,
    send,
    safeEnd,
    onDisconnect: (handler) => onClientDisconnect(req, res, handler),
  });
}

/**
 * Run one harness action without an HTTP SSE response (used by unattended
 * software maintenance). Reuses the exact same single-flight lock,
 * `softwareJobLock`, maintenance reservation, supervisor handshake, and
 * software history recording as `streamHarnessAction`.
 */
export async function runHarnessAction({ runtime: runtimeId, action = 'update', io = null, onEvent = null, preflightTimeoutMs = 15_000 }) {
  const row = validateHarnessActionTarget(runtimeId, action);
  let terminal = null;
  let settle;
  const completed = new Promise((resolve) => { settle = resolve; });
  const send = (frame) => {
    if (frame?.type === 'complete' || frame?.type === 'error') terminal = frame;
    try { onEvent?.(frame); } catch { /* observer error must not disrupt updater */ }
  };
  let ended = false;
  const safeEnd = () => {
    if (ended) return;
    ended = true;
    emitToOperatorsOn(io, 'software:changed', { reason: 'harness' });
    settle({ ok: terminal?.type === 'complete', frame: terminal, runtime: row.id });
  };
  await executeHarnessAction({
    row,
    action,
    requireSupervisor: false,
    expectedVersion: null,
    reviewed: null,
    preflightTimeoutMs,
    send,
    safeEnd,
    onDisconnect: null,
  });
  return completed;
}

async function executeHarnessAction({
  row, action, requireSupervisor, expectedVersion, reviewed, preflightTimeoutMs, send, safeEnd, onDisconnect,
}) {
  const copy = HARNESS_ACTION_COPY[action];
  // The ledger line names the ACTION, not just the harness — three lanes share
  // this logger, and a bare label would file every removal as an install.
  const installLog = createInstallLogger({
    installer: action === 'install' ? row.label : `${row.label} ${action}`,
    target: `${row.command} on PortOS's PATH`,
  });
  const emit = (event) => { installLog.onEvent(event); send(event); };
  // An exact PATH executable is internal review evidence and may include the
  // account name. Do not echo that path through spawn error messages.
  const startError = (err) => err?.code === 'UNVERIFIED_NPM_UNINSTALL'
    ? 'The executable or npm package changed. Refresh and try again.'
    : reviewed
    ? (/^[A-Z0-9_]+$/.test(err?.code || '') ? err.code : 'The reviewed updater could not be started.')
    : action === 'uninstall' ? 'The uninstaller could not be started.' : err.message;
  let child = null;
  let finished = false;
  let clientGone = false;
  let supervisorExited = false;
  let reservation = null;
  let owner = null;
  let cancelPending = null;
  const boundedRead = promise => new Promise(resolve => {
    let active = true;
    const done = value => {
      if (!active) return;
      active = false;
      clearTimeout(timer);
      cancelPending = null;
      resolve(value);
    };
    const timer = setTimeout(() => done(null), preflightTimeoutMs);
    timer.unref?.();
    cancelPending = () => done(null);
    promise.then(done, () => done(null));
    if (clientGone) done(null);
  });
  const releaseOwner = async pid => {
    if (!owner) return true;
    try {
      maintenance.harnessActions.finish(owner.id, pid || null);
    } catch (err) {
      console.error(`❌ Harness action settlement needs recovery: ${err.message}`);
      return false;
    }
    owner = null;
    return true;
  };
  const releaseOrRetry = async pid => {
    const released = await releaseOwner(pid);
    if (!released) {
      const retry = () => {
        const timer = setTimeout(() => {
          void releaseOwner(pid).then(done => {
            if (!done) retry();
            else {
              if (actionInFlight === child || actionInFlight === reservation) actionInFlight = null;
              runtimeUpdateEvents.emit('changed');
            }
          });
        }, 5000);
        timer.unref?.();
      };
      retry();
    }
    return released;
  };

  // Register before the availability probe. If the modal closes while the probe
  // is resolving, do not start work nobody can observe.
  onDisconnect?.(() => {
    clientGone = true;
    cancelPending?.();
    installLog.cancel();
    if (finished) return;
    if (child && !supervisorExited && child.exitCode == null && child.signalCode == null) stopRuntimeInstaller(child);
    safeEnd();
  });

  // Un-cached: the user may have just installed (or removed) this CLI in a
  // terminal, and a stale answer would run redundant or impossible work.
  const status = await getProviderRuntimeStatus(row.id, { fresh: true });
  if (clientGone) return safeEnd();
  if (expectedVersion && (status.version !== expectedVersion || Boolean(status.managedGrok) !== Boolean(reviewed?.managedGrok))) {
    send({ type: 'error', message: 'The installed harness version changed. Refresh the update card before retrying.' });
    runtimeUpdateEvents.emit('changed');
    return safeEnd();
  }
  if (status.installed && copy.skipWhenInstalled && !status.installUnified) {
    send({ type: 'log', message: `${status.label} is already available to PortOS.` });
    send({ type: 'complete', message: copy.skipWhenInstalled });
    return safeEnd();
  }
  if (!status.installed && !copy.skipWhenInstalled) {
    send({ type: 'error', message: `${status.label} is not installed on this host, so there is nothing to ${action}.` });
    return safeEnd();
  }
  // `installable` gates the tool an install/uninstall shells THROUGH (npm,
  // curl). A vendor self-updater runs the harness's own binary, which the
  // installed check above already proved runnable.
  const needsHostTool = action !== 'update' || !row.selfUpdate;
  if (needsHostTool && !status.installable) {
    send({ type: 'error', message: status.blockedReason || `PortOS cannot ${action} ${status.label} on this host.` });
    return safeEnd();
  }
  const uninstallTarget = action === 'uninstall' ? getRuntimeUninstallTarget(row.id) : null;
  if (action === 'uninstall' && !uninstallTarget) {
    send({ type: 'error', message: `PortOS cannot verify that the selected \`${row.command}\` belongs to a matching global npm package. Nothing was removed; use the installation's own package manager or vendor instructions.` });
    return safeEnd();
  }
  if (actionInFlight) {
    send({ type: 'error', message: 'Another harness install is already running. Wait for it to finish or restart PortOS.' });
    return safeEnd();
  }

  // Reserve synchronously before spawning so two requests that finish their
  // status probe together cannot launch competing writes into the same bin
  // directory.
  reservation = {};
  actionInFlight = reservation;
  if (requireSupervisor && !CAN_SUPERVISE) {
    actionInFlight = null;
    send({ type: 'error', message: 'Protected inline harness updates are unavailable on this platform.' });
    return safeEnd();
  }
  // The supervisor runs in another process. The server owns the shared lane
  // until the supervisor and its updater group have stopped.
  let softwareJob;
  try {
    softwareJob = acquireSoftwareJob(`harness:${row.id}`, {
      label: `${status.label} ${action}`,
      usesHomebrew: action === 'update' && Boolean(row.selfUpdate && status.installChannel),
    });
  } catch (error) {
    actionInFlight = null;
    send({ type: 'error', code: error.code, message: error.message });
    return safeEnd();
  }
  // Updates do not wait for PortOS work. A running agent keeps the executable
  // it already opened (POSIX keeps a replaced file's inode alive, and Claude
  // Code's native updater installs side by side and swaps a symlink), so the
  // only exposure is an agent that starts during the brief write — it fails to
  // launch and can be retried. Blocking every harness update on any agent cost
  // far more than that. The reservation below still refuses during a PortOS
  // self-update, a maintenance pause, or another harness action.
  if (CAN_SUPERVISE) {
    try { owner = maintenance.harnessActions.reserve({ runtime: row.id, action }); }
    catch (err) {
      softwareJob.release();
      if (actionInFlight === reservation) actionInFlight = null;
      send({ type: 'error', message: err?.code === 'MAINTENANCE_HELD'
        ? 'A PortOS update, maintenance pause, or another harness action is in progress. Wait for it to finish before retrying.'
        : 'Maintenance state is unavailable or changed. Review maintenance status and recovery before retrying.' });
      return safeEnd();
    }
  }
  if (reviewed) {
    const proof = await boundedRead(Promise.all([
      import('./harnessUpdateReference.js').then(({ matchesHarnessUpdateTicket }) => matchesHarnessUpdateTicket(row, reviewed)).catch(() => false),
      import('./runtimeUpdateReview.js').then(({ getRuntimeUpdateReviewSnapshot }) => getRuntimeUpdateReviewSnapshot()).catch(() => null),
    ]));
    const [matches, current] = proof || [];
    const currentRow = current?.items?.find(item => item.id === `harness:${row.id}` && !item.unverified);
    if (clientGone || !matches || !currentRow?.harnessUpdate?.updatable
      || currentRow.harnessUpdate.installedVersion !== expectedVersion
      || currentRow.harnessUpdate.candidateVersion !== reviewed.candidate
      || Boolean(currentRow.harnessUpdate.managedGrok) !== Boolean(reviewed.managedGrok)) {
      const released = await releaseOrRetry(null);
      softwareJob.release();
      if (actionInFlight === reservation) actionInFlight = null;
      if (!clientGone) send({ type: 'error', message: released
        ? !proof ? 'The harness review could not be checked in time. Refresh the update card before retrying.'
          : 'The harness review or executable changed. Refresh the update card before retrying.'
        : 'The harness action could not release its maintenance hold. Review maintenance status before continuing.' });
      return safeEnd();
    }
  }
  let littleSnitch = null;
  let previousGrokIdentity = null;
  if (action === 'update' && row.vendor === 'grok' && status.managedGrok && process.platform === 'darwin'
    && process.env.PORTOS_LITTLE_SNITCH_REVIEW === '1') {
    littleSnitch = await import('./grokLittleSnitchReview.js').catch(() => null);
    previousGrokIdentity = await littleSnitch?.snapshotManagedGrokForLittleSnitch().catch(() => null);
  }
  if (clientGone) {
    await releaseOrRetry(null);
    softwareJob.release();
    if (actionInFlight === reservation) actionInFlight = null;
    return safeEnd();
  }

  send({ type: 'stage', stage: action, message: `${copy.verb} ${status.label}.` });
  emit({ type: 'log', message: action === 'uninstall'
    ? 'Running npm uninstall for the verified global package.'
    : `Running ${describeRuntimeInstall(row.id, action)}.` });
  installLog.start();
  // `spawn` can throw synchronously (a rejected argv shape, an OS-level spawn
  // refusal). Two things must happen here that letting it bubble would not do:
  // release the reservation — or every later action answers "another install is
  // already running" until PortOS restarts — and report the failure as a
  // terminal SSE frame, since the headers are already flushed and the error
  // middleware can no longer send JSON to this response.
  try {
    child = CAN_SUPERVISE
      ? spawnHarnessActionSupervisor({ ownerId: owner.id, runtime: row.id, action, ...(reviewed ? { reviewed } : {}), ...(uninstallTarget ? { uninstallTarget } : {}) })
      : spawnRuntimeInstaller(row.id, { action, ...(uninstallTarget ? { uninstallTarget } : {}) });
  } catch (err) {
    await releaseOrRetry(null);
    softwareJob.release();
    finished = true;
    if (actionInFlight === reservation) actionInFlight = null;
    emit({ type: 'error', message: `${status.label} ${copy.noun} failed to start: ${startError(err)}` });
    return safeEnd();
  }
  actionInFlight = child;
  child.once('exit', () => { supervisorExited = true; });

  if (CAN_SUPERVISE) {
    let readySeen = false;
    let draining = false;
    const refuse = () => {
      if (!supervisorExited && child.exitCode == null && child.signalCode == null) stopRuntimeInstaller(child);
      if (!clientGone && !finished) {
        finished = true;
        emit({ type: 'error', message: 'The harness review or active work changed before launch. Refresh the update card before retrying.' });
        safeEnd();
      }
    };
    child.on('message', message => {
      void (async () => {
        if (message?.type === 'harness-action-draining' && message.ownerId === owner?.id && readySeen && !draining) {
          draining = true;
          let notified = false;
          while (!clientGone && !finished && !supervisorExited && child.connected && actionInFlight === child) {
            const alone = await isSupervisorOnly(child.pid);
            if (alone === true) {
              if (!clientGone && !finished && !supervisorExited && child.connected && actionInFlight === child)
                child.send({ type: 'harness-action-finish', ownerId: owner.id }, error => { if (error) refuse(); });
              return;
            }
            if (!notified) {
              notified = true;
              send({ type: 'log', message: alone === null
                ? 'Process inspection is unavailable. Cancel to terminate the supervised updater group, or wait for inspection to recover.'
                : 'Waiting for updater processes to stop. Cancel to terminate the supervised group.' });
            }
            await new Promise(resolve => { const timer = setTimeout(resolve, 1000); timer.unref?.(); });
          }
          return;
        }
        if (readySeen || message?.type !== 'harness-action-ready' || message.ownerId !== owner?.id) return refuse();
        readySeen = true;
        if (reviewed) {
          const [matches, current] = await Promise.all([
            import('./harnessUpdateReference.js').then(({ matchesHarnessUpdateTicket }) => matchesHarnessUpdateTicket(row, reviewed)).catch(() => false),
            import('./runtimeUpdateReview.js').then(({ getRuntimeUpdateReviewSnapshot }) => getRuntimeUpdateReviewSnapshot()).catch(() => null),
          ]);
          const item = current?.items?.find(entry => entry.id === `harness:${row.id}` && !entry.unverified);
          if (!matches || !item?.harnessUpdate?.updatable || item.harnessUpdate.installedVersion !== expectedVersion
            || item.harnessUpdate.candidateVersion !== reviewed.candidate
            || Boolean(item.harnessUpdate.managedGrok) !== Boolean(reviewed.managedGrok)) return refuse();
        }
        if (clientGone || finished || actionInFlight !== child || !owner || !child.connected) return refuse();
        child.send({ type: 'harness-action-go', ownerId: owner.id }, error => { if (error) refuse(); });
      })().catch(refuse);
    });
  }

  let lastVendorLine = '';
  const onLine = (line) => {
    let text = line.trimEnd();
    if (uninstallTarget) {
      const prefix = uninstallTarget.prefix;
      if (prefix.length > 3) {
        for (const spelling of new Set([prefix, prefix.replaceAll('\\', '/')])) {
          text = text.replace(new RegExp(escapeRegExp(spelling), 'gi'), '<npm-prefix>');
        }
      }
      text = redactPii(text);
    }
    if (!text) return;
    // A bare `\r` redraw shares one "line"; keep the newest segment that says something.
    lastVendorLine = stripAnsi(text).split('\r').findLast(part => /[\p{L}\p{N}]/u.test(part)) ?? lastVendorLine;
    emit({ type: 'log', message: text });
  };
  // npm runs with `--no-progress`, which suppresses its usual redraws. Keep the
  // default newline-only reader as a defensive second layer: a lifecycle child
  // (or a vendor script's own progress bar) that still writes bare carriage
  // returns cannot turn every redraw into a browser log frame and a full modal
  // re-render.
  const stdoutReader = createLineReader(onLine);
  const stderrReader = createLineReader(onLine);
  child.stdout.on('data', stdoutReader.push);
  child.stderr.on('data', stderrReader.push);
  child.on('error', (err) => {
    if (finished) return;
    finished = true;
    emit({ type: 'error', message: `${status.label} ${copy.noun} failed to start: ${startError(err)}` });
    safeEnd();
  });
  child.on('close', async (code) => {
    supervisorExited = true;
    let removedHarness = null;
    try {
      stdoutReader.flush();
      stderrReader.flush();
      if (CAN_SUPERVISE) await waitForGroup(child.pid, () => {
        if (!clientGone && !finished) send({ type: 'log', message: 'Waiting for the updater processes to finish before releasing PortOS work.' });
      });
      markSoftwareChanged();
      // Read the new ID before releasing the reservation, but keep review
      // storage off the updater's maintenance/stream completion path.
      const currentGrokIdentity = code === 0 && previousGrokIdentity
        ? await littleSnitch.snapshotManagedGrokForLittleSnitch().catch(() => null) : null;
      const released = await releaseOrRetry(child.pid);
      const publishGrokReview = (identity) => {
        void littleSnitch.publishGrokLittleSnitchReview(previousGrokIdentity, identity).catch(() => {
          console.warn('⚠️ Could not save the Grok Little Snitch review; firewall rules were not changed.');
        });
      };
      if (currentGrokIdentity) publishGrokReview(currentGrokIdentity);
      if (!released) {
        if (!clientGone && !finished) emit({ type: 'error', message: 'The harness action needs maintenance recovery before new work can resume.' });
        finished = true;
        return safeEnd();
      }
      if (actionInFlight === child) actionInFlight = null;
      if (finished || clientGone) return;
      finished = true;
      // The post-action PATH check is deliberately stronger than the exit code.
      // A successful write whose bin directory is absent from PM2's PATH would
      // otherwise recreate the same opaque agent-start failure — and for a
      // removal, "npm said ok" is not the same as "PortOS can no longer run it".
      //
      // `fresh` is load-bearing: the pre-action probe cached this runtime's
      // availability seconds ago, and re-reading it would report the state the
      // action just changed.
      const after = await getProviderRuntimeStatus(row.id, { fresh: true });
      if (action === 'uninstall' && code === 0 && after?.probeState === 'missing') removedHarness = row.id;
      const frame = terminalFrame({ action, code, status: after, copy, command: row.command, before: status.version,
        lastLine: redactVendorLine(lastVendorLine) });
      emit(frame);
      // A newer version despite a non-zero exit replaced the binary too.
      if (frame.warning && previousGrokIdentity) {
        const identity = await littleSnitch.snapshotManagedGrokForLittleSnitch().catch(() => null);
        if (identity) publishGrokReview(identity);
      }
      await recordSoftwareMaintenance({
        area: 'software',
        component: status.label,
        packages: [row.id],
        kind: `harness-${action}`,
        before: status.version || null,
        after: after?.version || null,
        error: frame.type === 'error' ? frame.message : null,
        note: frame.warning ? frame.message : null,
      });
      safeEnd();
    } catch (err) {
      // Child-process completion runs outside Express's request lifecycle.
      console.error(`❌ harness action: ${status.label} ${action} completion check failed: ${err.message}`);
      emit({ type: 'error', message: `${status.label} ${action} completion check failed: ${err.message}` });
      safeEnd();
    } finally {
      softwareJob.release();
      runtimeUpdateEvents.emit('changed', { removedHarness });
    }
  });
}

/**
 * The one terminal SSE frame an action ends on, decided from the exit code AND
 * the re-probed availability. `warning` marks an update that landed although
 * the vendor updater exited non-zero.
 */
function terminalFrame({ action, code, status, copy, command, before, lastLine }) {
  if (code !== 0) {
    const said = lastLine ? ` Last output: ${lastLine}` : '';
    // A package manager can install the new version and then fail a later step.
    if (action === 'update' && status.installed && compareHarnessVersions(status.version, before) === 1) {
      return { type: 'complete', warning: true,
        message: `${status.label} updated: ${before} → ${status.version}. The updater reported a problem at the end (exit code ${code}).${said}` };
    }
    return { type: 'error', message: `${status.label} ${copy.noun} exited with code ${code}.${said}` };
  }
  if (action === 'uninstall') {
    if (status.probeState === 'missing') return { type: 'complete', message: `${status.label} has been removed. Providers that used it will show as needing setup.` };
    return status.installed
      ? { type: 'error', message: `The uninstall finished, but PortOS can still run \`${command}\`. Check the remaining installation before removing it.` }
      : { type: 'error', message: `The npm uninstall finished, but PortOS could not verify whether \`${command}\` remains available. Refresh its status before retrying.` };
  }
  if (action === 'install' && status.method === 'native' && !status.unified) {
    return { type: 'error', message: 'The install finished, but PortOS could not verify Grok Unified is the selected CLI.' };
  }
  if (!status.installed) {
    return { type: 'error', message: `The ${copy.noun} finished, but PortOS still cannot run \`${command}\`. npm wrote it to a bin directory that is not on this machine's PATH — run \`npm prefix -g\` in a terminal, add that directory (plus \`/bin\` off Windows) to your PATH, then restart PortOS.` };
  }
  const version = status.version ? ` (${status.version})` : '';
  if (action !== 'update') {
    return { type: 'complete', message: `${status.label} is installed and available to PortOS${version}.` };
  }
  // Report what the version actually DID, never "up to date" from an exit code
  // alone. A vendor updater that exits 0 without touching the copy on PATH would
  // otherwise claim currency in the modal while the row behind it still shows
  // the Update-available badge against the published version — two contradictory
  // claims on one screen. A version we could not read on either side says so.
  if (!status.version || !before) {
    return { type: 'complete', message: `${status.label} updater finished. PortOS could not read a version to compare.` };
  }
  const channel = status.installChannel;
  const channelNote = channel
    ? ` Homebrew manages this copy (${channel.kind} \`${channel.name}\`), so a new release arrives only after Homebrew publishes it, which can lag npm.`
    : '';
  return status.version === before
    ? { type: 'complete', message: `${status.label} updater finished; PortOS still observes version ${before}.${channelNote}` }
    : { type: 'complete', message: `${status.label} updated: ${before} → ${status.version}.` };
}
