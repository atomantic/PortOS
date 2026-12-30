import { readFile, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { canonicalStringify } from '../lib/objects.js';
import { assertPeerExecutionCapability } from '../lib/maintenanceExclusive.js';
import { basename, join } from 'node:path';
import { PATHS, atomicWrite, readJSONFile } from '../lib/fileUtils.js';
import { NODE_INTERPRETER_ENV_KEY, resolvePinnedNodeInterpreter, restoreNodePin, withNodeBinOnPath } from '../lib/nodeInterpreterPin.js';
import { spawnDetached, isDetachedRunning } from '../lib/detachedSpawn.js';
import { maintenance } from '../lib/maintenanceAdmission.js';
import { maintenanceRefusalMessage, processAbsent, reconcileReusedLaunch } from '../lib/maintenanceDeferredUpdate.js';
import { isSettledProcessState } from '../lib/processSettledState.js';
import { isProbeablePid } from '../lib/processLiveness.js';
import { escapeRegExp } from '../lib/textUtils.js';
import { getCurrentVersion, recordUpdateResult } from './updateChecker.js';
import { isUpdateControlTracked, trackUpdateControl, withUpdateControlLock } from './updateControlActivity.js';

const UPDATE_SH = join(PATHS.root, 'update.sh');
const UPDATE_PS1 = join(PATHS.root, 'update.ps1');
// Holds a Node.js update's `nodePinRestore` in its control directory, for a takeover by a process that did not launch it.
const NODE_PIN_RECORD = 'node-pin-restore.json';

// Workspaces update.sh / update.ps1 know how to clean-reinstall — the env
// passthrough is allowlisted to these so nothing arbitrary reaches the scripts.
const CLEANABLE_WORKSPACES = new Set(['.', 'client', 'server']);
// The launches this process still observes, by ticket. A takeover sets `replacement`, its own outcome.
const launches = new Map();
const isSuperseded = ticket => Boolean(launches.get(ticket)?.replacement);
// A takeover owns the outcome; the replaced launch records and reports nothing. Its caller can wait for `replacement`.
const supersededResult = ticket => ({ success: false, superseded: true, interrupted: true, replacement: launches.get(ticket).replacement });

function verifyPeerUpdateCapability(peerExecution, digest) {
  return assertPeerExecutionCapability(peerExecution.capability, { action: 'portos.update' }, digest);
}

function buildUpdateChildEnv({ pinnedNode, forceCleanWorkspaces, acknowledgePersistentMindImageBackup, applyPm2Privacy, peerOperation, peerTarget, localHead, releaseTag, targetCommit }) {
  // For a reconcile (issue #1779), a bare `git pull` left stale node_modules
  // even though HEAD already advanced — so the scripts' commit-diff dependency
  // detection finds nothing to reinstall. Pass the workspaces whose deps are
  // actually stale (per installState's receipt check) so update.sh/update.ps1
  // force a from-scratch reinstall of exactly those, regardless of the diff.
  const cleanList = Array.isArray(forceCleanWorkspaces)
    ? forceCleanWorkspaces.filter(w => CLEANABLE_WORKSPACES.has(w))
    : [];
  // The script's bare `node`/`npm` must be the pinned runtime pm2 will launch:
  // its npm install and native rebuilds target whichever Node runs them.
  // Exporting the pin also tells pm2-daemon-refresh.js to move the daemon onto
  // it when the daemon still runs an older Node.
  const childEnv = withNodeBinOnPath({ ...process.env }, pinnedNode);
  if (pinnedNode) childEnv[NODE_INTERPRETER_ENV_KEY] = pinnedNode;
  if (applyPm2Privacy && !peerOperation) childEnv.PORTOS_UPDATE_APPLY_PM2_PRIVACY = '1';
  else delete childEnv.PORTOS_UPDATE_APPLY_PM2_PRIVACY;
  // Never inherit peer-only pinning from an operator's ambient environment.
  if (acknowledgePersistentMindImageBackup) childEnv.PORTOS_UPDATE_IMAGE_BACKUP_ACKNOWLEDGED = '1';
  else delete childEnv.PORTOS_UPDATE_IMAGE_BACKUP_ACKNOWLEDGED;
  delete childEnv.PORTOS_DEFERRED_UPDATE_ID;
  delete childEnv.PORTOS_UPDATE_INTERRUPT;
  delete childEnv.PORTOS_UPDATE_STOP_FIRST;
  delete childEnv.PORTOS_UPDATE_LOCAL_HEAD;
  if (localHead && !peerOperation) childEnv.PORTOS_UPDATE_LOCAL_HEAD = localHead;
  delete childEnv.PORTOS_UPDATE_RELEASE_TAG;
  if (releaseTag && !peerOperation) childEnv.PORTOS_UPDATE_RELEASE_TAG = releaseTag;
  delete childEnv.PORTOS_UPDATE_TARGET_COMMIT;
  if (targetCommit && !peerOperation) childEnv.PORTOS_UPDATE_TARGET_COMMIT = targetCommit;
  delete childEnv.PORTOS_UPDATE_NODE_RESTORE;
  delete childEnv.PORTOS_DEFERRED_UPDATE_LAUNCH_ID;
  delete childEnv.PORTOS_PEER_UPDATE_OPERATION_ID;
  delete childEnv.PORTOS_PEER_UPDATE_TARGET_SHA;
  delete childEnv.PORTOS_PEER_UPDATE_EXPECTED_SHA;
  if (peerOperation) {
    childEnv.PORTOS_PEER_UPDATE_OPERATION_ID = peerOperation.operationId;
    childEnv.PORTOS_PEER_UPDATE_TARGET_SHA = peerTarget.targetSha;
    childEnv.PORTOS_PEER_UPDATE_EXPECTED_SHA = peerTarget.headSha;
  }
  if (cleanList.length) {
    childEnv.PORTOS_FORCE_CLEAN_WORKSPACES = cleanList.join(',');
  } else {
    delete childEnv.PORTOS_FORCE_CLEAN_WORKSPACES;
  }
  return childEnv;
}

/**
 * What a launch goes back to when it fails. The Node pinned by a launch it replaced was never installed for,
 * so that launch's own previous runtime is the one to restore.
 */
function inheritNodePin(own, inherited) {
  if (!own || !inherited) return own ?? inherited;
  // Someone set another pin in between; that one is what this launch replaced.
  if (own.saved !== inherited.pinned) return own;
  return { ...inherited, pinned: own.pinned, launchAgent: inherited.launchAgent ?? own.launchAgent };
}

/** The `nodePinRestore` of the update that owns a control directory; null when it has none that can be read. */
async function readNodePinRecord(controlDir) {
  const record = await readJSONFile(join(controlDir, NODE_PIN_RECORD), null, { allowArray: false });
  return typeof record?.pinned === 'string' ? record : null;
}

/**
 * Launch the PortOS update script.
 *
 * The script is launched via spawnDetached so it leaves this process's tree and
 * SURVIVES pm2's TreeKill. A plain `spawn(..., { detached: true })` does NOT
 * survive: pm2 walks PPID (`ps -e -o pid=,ppid=`), not the process group, so
 * when update.sh reaches its `pm2-stop` step (deleting the PM2 server app)
 * the script itself — still a PPID-child of portos-server — was tree-killed with
 * the server, leaving every app stopped with nothing alive to run the final
 * `pm2 start` (the reconcile/update "shuts down but never comes back" failure).
 * See the rationale in `server/lib/detachedSpawn.js`.
 *
 * Windows escapes the same way for the same reason (pm2 kills there with
 * `taskkill /T`, which walks the identical tree), and CANNOT use a plain
 * `detached: true`: on Windows that flag means DETACHED_PROCESS, which denies
 * the child a console — powershell then exits 0 within ~100ms without running a
 * single line of update.ps1, and this function used to report that as a
 * successful update to the target release (#6169). spawnDetached's Windows
 * supervisor handles that internally, so no option is needed here.
 *
 * The scripts pull origin/main, install `releaseTag` or `targetCommit`, or
 * reconcile a pinned local checkout, and write the resulting version to `data/update-complete.json`.
 * The `tag` parameter only labels the log and the initial API response;
 * the true post-update version is determined by the script from package.json.
 *
 * @param {string} tag - The version this run is logged and reported under
 * @param {function} emit - Callback (step, status, message) for progress
 * @param {object} [options]
 * @param {string[]} [options.forceCleanWorkspaces] - workspaces to reinstall from scratch
 * @param {string} [options.releaseTag] - install the commit this tag names on origin instead of origin/main
 * @param {string} [options.targetCommit] - install exactly this commit of origin/main instead of its tip
 * @param {object} [options.nodePinRestore] - a Node.js update's previous runtime (`scripts/lib/nodePinRestore.js`)
 * @param {(record: object) => void} [options.onNodePinInherited] - receives the record that replaces `nodePinRestore`
 *   when this launch takes over a waiting Node.js update, also if it then fails to start
 * @returns {Promise<{started: false, result: object} | {started: true, completion: Promise<object>}>}
 *   Refusal returns its recorded result; spawn failures reject. A successful
 *   launch returns separately from completion, which may outlive this server.
 *   A completion with `superseded: true` carries `replacement`, the outcome of the launch that took over.
 */
export const launchUpdate = (tag, emit, options = {}) => withUpdateControlLock(async () => {
  const outcome = Promise.withResolvers();
  outcome.promise.catch(() => {}); // the caller handles it; only a replaced launch reads this copy
  try {
    const launch = await launchUpdateLocked(tag, emit, options, outcome.promise);
    outcome.resolve(launch.started ? launch.completion : launch.result);
    return launch;
  } catch (error) {
    outcome.reject(error);
    throw error;
  }
});

async function launchUpdateLocked(tag, report, { forceCleanWorkspaces, peerExecution, acknowledgePersistentMindImageBackup = false,
  automatic = false, acknowledgeInterruption = false, applyPm2Privacy = false,
  expectedRefusalId, localHead, releaseTag, targetCommit, nodePinRestore, onNodePinInherited,
  admission = maintenance, supervisorAbsent = processAbsent, monitorIntervalMs = 5000,
  supervisorSnapshot = async () => (await import('./maintenanceProcessInventory.js')).snapshotMaintenanceProcesses() } = {}, finalOutcome) {
  let ticket = null;
  const emit = (...args) => { if (!isSuperseded(ticket)) report(...args); };
  const targetVersion = tag.replace(/^v/, '');

  emit('starting', 'running', `Starting update (target: ${tag})...`);

  // The receiver supplies frozen evidence. The environment takes its verified
  // revisions now, while capability ownership must still be current after the process check.
  const peer = resolvePeerUpdate(peerExecution);
  const resolveLaunch = () => {
    const pinnedNode = resolvePinnedNodeInterpreter();
    return {
      command: resolveUpdateCommand({ peerExecution, pinnedNode, automatic, acknowledgeInterruption }),
      childEnv: buildUpdateChildEnv({ pinnedNode, forceCleanWorkspaces, acknowledgePersistentMindImageBackup, applyPm2Privacy,
        peerOperation: peer?.operation, peerTarget: peer?.target, localHead, releaseTag, targetCommit }),
    };
  };
  let { command, childEnv } = resolveLaunch();

  // spawnDetached launches the script outside this process's tree (POSIX
  // double-fork, Windows supervisor) so it survives the pm2 TreeKill its own
  // `pm2 delete`/`pm2 start` steps trigger. The returned handle is
  // ChildProcess-like (stdout/stderr 'data', 'close', 'error'), streamed by
  // tailing the control dir's log files — so the STEP: progress parsing below
  // works unchanged. The control dir is reused across updates (spawnDetached
  // keeps the files as the post-mortem record of the launch).
  const legacyControlDir = peer
    ? join(PATHS.data, 'peer-execution', peer.operation.operationId)
    : join(PATHS.data, 'update-detached');

  const slot = await reserveLaunchSlot({ admission, peerExecution, peer, legacyControlDir, command, targetVersion,
    automatic, expectedRefusalId, supervisorSnapshot, finalOutcome });
  if (slot.refusal) return refuseStart(emit, slot.refusal);
  ticket = slot.ticket;
  let inherited = slot.replaced?.nodePinRestore;
  if (slot.unobservedDir) {
    const record = await readNodePinRecord(slot.unobservedDir);
    if (nodePinRestore) inherited = record;
    else if (record) {
      // The process that launched the replaced update gives its Node switch up, or is gone and never puts the pin
      // back. Undo the switch before the script starts, so it builds for the Node that `.env` names.
      await restoreNodePin(record);
      ({ command, childEnv } = resolveLaunch());
    }
  }
  const { cmd, args } = command;
  const pinRestore = inheritNodePin(nodePinRestore, inherited);
  if (pinRestore && pinRestore !== nodePinRestore) onNodePinInherited?.(pinRestore);
  if (pinRestore && !peer) childEnv.PORTOS_UPDATE_NODE_RESTORE = JSON.stringify(pinRestore);
  const takenOver = Promise.withResolvers();
  if (ticket) {
    childEnv.PORTOS_DEFERRED_UPDATE_LAUNCH_ID = ticket;
    launches.set(ticket, { nodePinRestore: pinRestore, takenOver, replacement: null });
    const forget = () => launches.delete(ticket);
    finalOutcome.then(forget, forget);
  }
  const cancelLaunch = () => admission.deferredUpdate.cancelLaunch(ticket);
  const controlDir = ticket ? join(legacyControlDir, ticket) : legacyControlDir;
  const { child, untrackControl } = await spawnUpdate({ cmd, args, env: childEnv, controlDir, ticket, cancelLaunch, pinRestore });
  const observedAt = Date.now();
  if (ticket && isProbeablePid(child.pid)) {
    const childPid = child.pid;
    const bindLaunch = () => admission.deferredUpdate.bindLaunch(ticket, childPid);
    try { bindLaunch(); }
    catch { scheduleJournalRetry(bindLaunch); }
  }

  const monitor = { admission, ticket, child, emit, targetVersion, observedAt, expectedExecutable: cmd,
    absent: supervisorAbsent, snapshot: supervisorSnapshot, intervalMs: monitorIntervalMs, untrackControl, takenOver: takenOver.promise };
  let launchCanceled = false;
  if (ticket && !isProbeablePid(child.pid)) {
    const outcome = settleUnstartedLaunch(child, cancelLaunch);
    launchCanceled = outcome.state === 'canceled';
    if (outcome.state === 'unknown') return { started: false, result: { success: false, uncertain: true,
      failedStep: 'starting', errorMessage: 'Update outcome is unavailable' } };
    // The supervisor won the claim before the launcher timed out. The
    // launcher's error is not a completed-update result; observe the claimed
    // journal operation until its own supervisor settles it.
    if (outcome.state === 'finished') {
      const result = await waitForClaimedUpdate(admission, ticket, outcome.result, targetVersion, emit);
      if (!result.success) return { started: false, result };
      return { started: true, completion: Promise.resolve(result), supervisorPid: null, completed: true };
    }
    if (outcome.state === 'claimed') {
      child.pid = outcome.ownerPid;
      const completion = watchSupervisor({ ...monitor, completion: new Promise(() => {}), beginFinalization: () => true });
      return { started: true, completion, supervisorPid: outcome.ownerPid };
    }
  }

  const finalization = createFinalizationGate();
  const completion = createCompletionPromise({ admission, ticket, child, emit, targetVersion, cancelLaunch, launchCanceled, finalization });
  // spawnDetached may return a handle without a PID and report the failed
  // launch on the next tick. Do not hand a nonexistent supervisor to callers.
  if (ticket && !isProbeablePid(child.pid)) return { started: false, result: await completion };
  const observed = ticket ? watchSupervisor({ ...monitor, completion, beginFinalization: finalization.claim }) : completion;
  return { started: true, completion: observed, supervisorPid: child.pid };
}

async function reserveLaunchSlot({ admission, peerExecution, peer, legacyControlDir, command: { cmd, args, scriptCommand }, targetVersion,
  automatic, expectedRefusalId, supervisorSnapshot, finalOutcome }) {
  let ticket;
  // Refuse to reuse the control dir while a prior update script is still
  // running (survival path: the old script outlives the server restart it
  // triggers, and its supervisor's late `exit` write into a truncated control
  // dir would prematurely close the new handle with the OLD script's status).
  // A still-running script also means a second update is wrong regardless.
  const previousRunning = await isDetachedRunning(legacyControlDir, { executable: cmd, args })
    || (!peerExecution && await isDetachedRunning(legacyControlDir, scriptCommand));
  const previous = admission.deferredUpdate.operation();
  const waiting = previous?.phase === 'waiting' && !previous.childPid && !previous.holdId;
  const alreadyObserved = previous && isUpdateControlTracked(join(legacyControlDir, previous.id));
  if ((previousRunning && !waiting) || (alreadyObserved && (!waiting || automatic))) {
    const errorMessage = 'A previous update script is still running — wait for it to finish before starting another update';
    await recordFailedUpdate({ version: targetVersion, log: errorMessage });
    return { refusal: errorMessage };
  }

  if (peerExecution) verifyPeerUpdateCapability(peerExecution, peer.digest);
  if (!peerExecution && expectedRefusalId === undefined) await reconcileReusedLaunch(admission, supervisorSnapshot);
  try { ticket = peerExecution ? null : admission.deferredUpdate.reserveLaunch({ recoverWaiting: true,
    ...(expectedRefusalId !== undefined ? { expectedRefusalId } : {}) }); }
  catch (error) {
    if (error.code !== 'MAINTENANCE_STALE') throw error;
    return { refusal: 'A previous update is still running — wait for it to finish before starting another update' };
  }
  const replaced = waiting ? launches.get(previous.id) : undefined;
  if (replaced) {
    replaced.replacement = finalOutcome;
    replaced.takenOver.resolve();
  }
  // Another process launched it, so only its control directory tells whether it switched Node.
  const unobservedDir = ticket && waiting && !replaced ? join(legacyControlDir, previous.id) : null;
  return { ticket, replaced, unobservedDir };
}

function resolveUpdateCommand({ peerExecution, pinnedNode, automatic, acknowledgeInterruption }) {
  const isWindows = process.platform === 'win32';
  const scriptCommand = isWindows
    ? { executable: 'powershell', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', UPDATE_PS1] }
    : { executable: 'bash', args: [UPDATE_SH] };
  if (peerExecution) return { cmd: scriptCommand.executable, args: scriptCommand.args, scriptCommand };
  let flags = [];
  if (automatic) flags = ['--automatic'];
  else if (acknowledgeInterruption) flags = ['--interrupt'];
  return { cmd: pinnedNode || process.execPath, args: [join(PATHS.root, 'scripts', 'deferred-update.mjs'), ...flags], scriptCommand };
}

function resolvePeerUpdate(peerExecution) {
  if (!peerExecution) return null;
  const digest = createHash('sha256').update(canonicalStringify(peerExecution.evidence)).digest('hex');
  const operation = verifyPeerUpdateCapability(peerExecution, digest);
  const target = peerExecution.evidence.target;
  if (!/^[a-f0-9]{40}$/.test(target.targetSha) || !/^[a-f0-9]{40}$/.test(target.headSha))
    throw new Error('Invalid peer update revision.');
  return { digest, operation, target };
}

function refuseStart(emit, errorMessage) {
  emit('starting', 'error', errorMessage);
  return { started: false, result: { success: false, failedStep: 'starting', errorMessage } };
}

async function spawnUpdate({ cmd, args, env, controlDir, ticket, cancelLaunch, pinRestore }) {
  const untrackControl = trackUpdateControl(controlDir);
  let child;
  try {
    if (ticket && pinRestore) await atomicWrite(join(controlDir, NODE_PIN_RECORD), pinRestore);
    child = await spawnDetached(cmd, args, {
      cwd: PATHS.root,
      env,
      controlDir,
      ...(ticket ? { onLaunchTimeout: cancelLaunch } : {}),
      // The default 250ms cadence is calibrated for trainer/render output; this
      // job emits one human-paced `STEP:` line per multi-second stage, so a
      // quarter of the syscalls buys the same perceived progress.
      pollMs: 1000
    });
  } catch (error) {
    untrackControl();
    if (ticket) {
      try { cancelLaunch(); }
      catch { scheduleJournalRetry(cancelLaunch); }
    }
    throw error;
  }
  // spawnDetached can report a deferred error on the next tick even when a
  // later journal lookup fails. Always install a listener before that lookup.
  child.on('error', () => {});
  child.once('error', untrackControl);
  child.once('close', untrackControl);
  return { child, untrackControl };
}

function settleUnstartedLaunch(child, cancelLaunch) {
  try {
    if (child.launchTimeoutError) throw child.launchTimeoutError;
    return child.launchTimeoutResult ?? cancelLaunch();
  }
  catch (error) {
    scheduleJournalRetry(cancelLaunch);
    throw Object.assign(new Error(`Update launch status is uncertain: ${error.message}`), { code: 'UPDATE_LAUNCH_UNCERTAIN' });
  }
}

// One-shot ownership of the completion result, shared by the child events and the supervisor watch.
function createFinalizationGate() {
  let claimed = false;
  return {
    isClaimed: () => claimed,
    claim: () => {
      if (claimed) return false;
      claimed = true;
      return true;
    }
  };
}

function createCompletionPromise({ admission, ticket, child, emit, targetVersion, cancelLaunch, launchCanceled, finalization }) {
  return new Promise((resolve) => {
    let lastStep = 'starting';
    // Whether the script ever reported a step. A run that exits 0 without one
    // never executed the script — the scripts emit `git-pull:running` before
    // touching anything — so it must not be recorded as a completed update.
    let sawStep = false;

    const settleClaimedTicket = async () => {
      if (!ticket) return false;
      if (isSuperseded(ticket)) {
        finalization.claim();
        resolve(supersededResult(ticket));
        return true;
      }
      // A canceled ticket can never be claimed, so there is nothing to look up.
      if (launchCanceled) return false;
      let outcome;
      try { outcome = cancelLaunch(); }
      catch (error) {
        scheduleJournalRetry(cancelLaunch);
        resolve({ success: false, uncertain: true, failedStep: 'starting', errorMessage: `Update launch status is uncertain: ${error.message}` });
        return true;
      }
      if (outcome.state !== 'claimed' && outcome.state !== 'finished') return false;
      if (!finalization.claim()) return true;
      try { resolve(await waitForClaimedUpdate(admission, ticket, outcome.state === 'finished' ? outcome.result : null, targetVersion, emit)); }
      catch (error) { resolve({ success: false, uncertain: true, failedStep: 'starting', errorMessage: `Update status is uncertain: ${error.message}` }); }
      return true;
    };

    // True only for the first event that must record the outcome itself.
    const ownsOutcome = async () => {
      if (finalization.isClaimed()) return false;
      if (await settleClaimedTicket()) return false;
      return finalization.claim();
    };

    const fail = async (failedStep, log, errorMessage) => {
      await recordFailedUpdate({ version: targetVersion, log });
      reportUpdateOutcome(emit, failedStep, 'error', errorMessage);
      resolve({ success: false, failedStep, errorMessage });
    };

    attachUpdateLineStreams(child, (name, status, message) => {
      // Close the synthetic starting step once script output proves it ran.
      if (!sawStep) {
        sawStep = true;
        reportUpdateOutcome(emit, 'starting', 'done', 'Update script running');
      }
      lastStep = name;
      reportUpdateOutcome(emit, name, status, message);
    });

    child.on('close', async (code, signal) => {
      if (!await ownsOutcome()) return;
      // Exit 0 alone is not proof the update ran. A launch that never executed
      // the script exits 0 with no output at all, and stamping the triggering
      // tag onto that is how a Windows install reported "v2.57.0 — Success"
      // while still sitting on the old version (#6169). Both scripts emit
      // `git-pull:running` before they touch anything, so no step at all means
      // no update — the same absent-vs-empty distinction the LLM-merge rule in
      // AGENTS.md draws, applied to progress output.
      if (code === 0 && sawStep) {
        resolve(await recordCompletedUpdate({ targetVersion, emit }));
        return;
      }
      const errorMessage = code === 0
        ? 'Update script exited 0 without reporting any progress — it never ran'
        : `Update failed at step "${lastStep}" (${signal ? `killed by ${signal}` : `exit code ${code}`})`;
      await fail(lastStep, errorMessage, errorMessage);
    });

    child.on('error', async (err) => {
      if (!await ownsOutcome()) return;
      await fail('starting', err.message, `Failed to start update: ${err.message}`);
    });

    // Nothing to unref: spawnDetached's handle is a plain EventEmitter tailing
    // the control dir, and its launcher already unref'd the process it spawned.
  });
}

function attachUpdateLineStreams(child, onStep) {
  for (const name of ['stdout', 'stderr']) {
    const stream = child[name];
    if (!stream) continue;
    // The detached child can still write after the parent's pipe closes.
    stream.on('error', error => { if (error.code !== 'EPIPE') console.error(`⚠️ update: ${name} stream error: ${error.message}`); });
    let buffer = '';
    stream.on('data', data => {
      buffer += data.toString();
      let newlineIdx;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx).replace(/\r$/, '');
        buffer = buffer.slice(newlineIdx + 1);
        const match = line.match(/STEP:([^:]+):([^:]+):(.+)/);
        if (!match) continue;
        const [, step, status, message] = match;
        onStep(step, status, message);
      }
    });
  }
}

function isSupervisorProcessGone(observed, observedAt, expectedExecutable) {
  if (!Number.isFinite(observed?.startedAt)) return false;
  if (observed.startedAt > observedAt || isSettledProcessState(String(observed.state ?? ''))) return true;
  return namesOtherProgram(observed.command, expectedExecutable);
}

function namesOtherProgram(rawCommand, expectedExecutable) {
  const raw = String(rawCommand ?? '').trim();
  // ps prints only `(node)` (BSD) or `[node]` (procps) while a process's arguments are
  // unreadable, as during a slow exec. That names no other program.
  const command = /^(?:\([^()]*\)|\[[^[\]]*\])$/.test(raw) ? '' : raw;
  const node = /(?:^|[\s"'/\\])node(?:js|\.exe)?(?=$|[\s"'])/i.test(command);
  const expected = join(PATHS.root, 'scripts', 'deferred-update.mjs').replaceAll('\\', '/');
  const escaped = escapeRegExp(expected);
  const exact = new RegExp(`(?:^|[\\s"'=])${escaped}(?=$|[\\s"'])`, process.platform === 'win32' ? 'i' : '')
    .test(command.replaceAll('\\', '/'));
  const first = /^(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
  const executable = basename((first?.[1] ?? first?.[2] ?? first?.[3] ?? '').replaceAll('\\', '/')).toLowerCase();
  const expectedName = basename(expectedExecutable.replaceAll('\\', '/')).toLowerCase();
  const bothNode = /^node(?:js|\.exe)?$/.test(executable) && /^node(?:js|\.exe)?$/.test(expectedName);
  const differentExecutable = executable && expectedName && executable !== expectedName && !bothNode;
  return Boolean(command && !exact && (differentExecutable || (/\s/.test(command)
    && (!node || /(?:^|\s)(?:-e|--eval|\S+\.(?:m?js|cjs))(?=$|\s)/i.test(command)))));
}

function watchSupervisor({ admission, ticket, child, completion, emit, targetVersion, observedAt, expectedExecutable, absent, snapshot, intervalMs, beginFinalization, untrackControl, takenOver }) {
  return new Promise((resolve, reject) => {
    let timer, done = false;
    const finish = result => { if (!done) { done = true; clearTimeout(timer); resolve(result); } };
    const finishSuperseded = async () => {
      if (done || !beginFinalization()) return;
      const result = supersededResult(ticket);
      try { await child.stopTailing?.(); }
      catch (error) { console.warn(`⚠️ Could not stop superseded update log tailing: ${error.message}`); }
      untrackControl();
      finish(result);
    };
    // At once, not at the next poll: a caller may have a Node pin to restore before another update starts.
    takenOver.then(finishSuperseded);
    completion.then(finish, error => { if (!done) { done = true; clearTimeout(timer); reject(error); } });
    const poll = async () => {
      if (done || isSuperseded(ticket)) return;
      try {
        const pending = admission.deferredUpdate.launch();
        let gone = absent(child.pid);
        if (!gone) {
          const rows = await snapshot().catch(() => []);
          const observed = rows.find(row => row.pid === child.pid);
          gone = isSupervisorProcessGone(observed, observedAt, expectedExecutable);
        }
        if (done || isSuperseded(ticket)) return;
        if (gone) {
          const absentOwner = pid => pid === child.pid ? true : absent(pid);
          const state = admission.deferredUpdate.reconcile({ absent: absentOwner });
          if (admission.deferredUpdate.launch()?.id !== ticket && state.operation?.id !== ticket) {
            if (!beginFinalization()) return;
            try { await child.stopTailing?.(); }
            catch (error) { console.warn(`⚠️ Could not stop update log tailing: ${error.message}`); }
            untrackControl();
            if (state.result?.id === ticket) {
              finish(await waitForClaimedUpdate(admission, ticket, state.result, targetVersion, emit));
            } else {
              const knownUnclaimed = pending?.id === ticket;
              const errorMessage = knownUnclaimed ? 'Update supervisor exited before starting the update' : 'Update outcome is unavailable';
              if (knownUnclaimed) await recordFailedUpdate({ version: targetVersion, log: errorMessage });
              reportUpdateOutcome(emit, 'starting', 'error', errorMessage);
              finish({ success: false, ...(knownUnclaimed ? {} : { uncertain: true }), failedStep: 'starting', errorMessage });
            }
            return;
          }
        }
      } catch { /* Retry transient process or journal failures. */ }
      if (!done) { timer = setTimeout(poll, intervalMs); timer.unref?.(); }
    };
    timer = setTimeout(poll, intervalMs);
    timer.unref?.();
  });
}

function scheduleJournalRetry(action) {
  const timer = setTimeout(() => {
    try { action(); }
    catch { scheduleJournalRetry(action); }
  }, 5000);
  timer.unref?.();
}

async function recordFailedUpdate({ version, log, completedAt = new Date().toISOString() }) {
  await recordUpdateResult({ version, success: false, completedAt, log })
    .catch(e => console.error(`❌ Failed to record update result: ${e.message}`));
}

async function recordCompletedUpdate({ targetVersion, fallbackCompletedAt, emit, ticket }) {
  const markerPath = join(PATHS.data, 'update-complete.json');
  let marker;
  try { marker = JSON.parse(await readFile(markerPath, 'utf8')); }
  catch { /* Boot may have consumed the marker already. */ }
  // The installed version is authoritative when the marker is missing (#6169).
  const version = marker?.version || await getCurrentVersion().catch(() => targetVersion);
  const completedAt = marker?.completedAt || (fallbackCompletedAt ?? new Date().toISOString());
  const recorded = await recordUpdateResult({ version, success: true, completedAt, log: '' }).then(
    () => true,
    error => {
      console.error(`❌ Failed to record update result: ${error.message}`);
      return false;
    }
  );
  if (isSuperseded(ticket)) return supersededResult(ticket);
  // Keep the marker for boot-time recovery until the result has been persisted.
  if (recorded) await unlink(markerPath).catch(() => {});
  reportUpdateOutcome(emit, 'complete', 'done', 'Update complete — restarting');
  return { success: true, version };
}

function reportUpdateOutcome(emit, step, status, message) {
  try { emit(step, status, message); }
  catch (error) { console.error(`❌ Could not report update outcome: ${error.message}`); }
}

async function waitForClaimedUpdate(admission, id, existingResult, targetVersion, emit) {
  if (isSuperseded(id)) return supersededResult(id);
  let result = existingResult;
  while (!result) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    if (isSuperseded(id)) return supersededResult(id);
    let state;
    try { state = admission.deferredUpdate.reconcile(); }
    catch (error) {
      if (['MAINTENANCE_STALE', 'MAINTENANCE_UNAVAILABLE'].includes(error.code)) continue;
      throw error;
    }
    if (state.operation?.id === id) continue;
    if (state.result?.id === id) result = state.result;
    else return { success: false, uncertain: true, failedStep: 'starting', errorMessage: 'Update outcome is unavailable' };
  }
  if (result.success) {
    if (isSuperseded(id)) return supersededResult(id);
    return recordCompletedUpdate({ targetVersion, fallbackCompletedAt: result.completedAt, emit, ticket: id });
  }

  let errorCode;
  let refusalMessage;
  try {
    const refusal = JSON.parse(await readFile(join(admission.directory, `update-refusal-${id}.json`), 'utf8'));
    if (refusal.id === id) {
      if (refusal.code === 'UPDATE_INTERRUPTION_REQUIRED') {
        refusalMessage = 'Updating restarts PortOS and Chrome. Active work may fail or lose unsaved progress. Save your work, then explicitly continue the update.';
      } else if (refusal.code === 'MAINTENANCE_HELD') {
        refusalMessage = maintenanceRefusalMessage(refusal.blocker);
      }
      if (refusalMessage) errorCode = refusal.code;
    }
  } catch { /* Older scripts have no typed refusal metadata. */ }
  const errorMessage = refusalMessage ?? 'The update did not finish successfully';
  if (isSuperseded(id)) return supersededResult(id);
  await recordFailedUpdate({ version: targetVersion, completedAt: result.completedAt, log: errorMessage });
  if (isSuperseded(id)) return supersededResult(id);
  reportUpdateOutcome(emit, 'starting', 'error', errorMessage);
  return { success: false, failedStep: 'starting', errorMessage, ...(errorCode ? { errorCode } : {}) };
}
