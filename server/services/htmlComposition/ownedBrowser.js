import { existsSync } from 'node:fs';
import { mkdtemp, rm, access, constants } from 'node:fs/promises';
import { tmpdir, constants as osConstants } from 'node:os';
import { join } from 'node:path';
import { spawn } from '../../lib/childProcess.js';
import { safeChildProcessOptions, withoutServerSecretsEnv } from '../../lib/processEnv.js';
import { killWithEscalation } from '../../lib/killWithEscalation.js';
import { browserExecutablePath, DISPOSABLE_CHROME_KEYCHAIN_FLAG, testChromeRenderArgs } from '../../lib/browserConfig.js';
import { isVitestRunner } from '../../lib/runtimeEnv.js';
import { PREVIEW_HOST_RESOLVER_SOCKETS, previewIsolationPlan } from '../../lib/generatedPreviewSandbox.js';
import { createCdpPipeTransport } from './cdpPipe.js';
import { drainBrowserProcessGroup, observeBrowserProcessGroup, signalBrowserProcessGroup } from './browserProcessGroup.js';

// Chrome refuses to run as root with its sandbox on. Only a Vitest worker
// running as root (a root dev/CI container) drops it, matching the test-owned
// Chrome launches in testBrowserCleanup.js; production keeps the sandbox.
const sandboxArgs = () => (isVitestRunner() && process.getuid?.() === 0 ? ['--no-sandbox'] : []);

// Raw browser output can hold private paths, so a startup failure names a
// recognized cause instead of copying stderr.
const ROOT_SANDBOX_REFUSAL = /Running as root without --no-sandbox is not supported/;

// Production keeps 20s. A loaded CI runner can legitimately need longer, so a
// browser-backed test raises it with PORTOS_COMPOSITION_BROWSER_STARTUP_MS
// instead of every caller threading an option through its render stack.
const DEFAULT_STARTUP_MS = 20000;
function resolveStartupMs(env = process.env) {
  const configured = Number(env.PORTOS_COMPOSITION_BROWSER_STARTUP_MS);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_STARTUP_MS;
}

// Chrome helpers (crashpad, GPU) can still be writing into the profile for a
// moment after the browser's close event, so a recursive rm may lose the race
// with ENOTEMPTY/EBUSY. Retry until the directory is really gone, so a resolved
// close always means the profile no longer exists.
const TRANSIENT_RM = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM', 'EMFILE']);
async function removeProfile(profile, attempts = 20, delayMs = 50) {
  for (let attempt = 1; ; attempt++) {
    try { return await rm(profile, { recursive: true, force: true }); }
    catch (error) {
      if (attempt >= attempts || !TRANSIENT_RM.has(error?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

// Chromium on macOS creates $TMPDIR/com.google.Chrome.*/SingletonSocket and only
// symlinks it from the user-data-dir. Deleting the profile leaves that directory
// in the host temp forever. A 4-character prefix keeps
// <tmpdir>/pcb-XXXXXX/com.google.Chrome.XXXXXX/SingletonSocket under macOS's
// 104-byte sockaddr_un limit, the same budget as Vitest's pvt- root.
const OWNED_TEMP_KEYS = ['TMPDIR', 'TMP', 'TEMP', 'MAC_CHROMIUM_TMPDIR'];

function applyOwnedTemp(env, browserTemp) {
  if (!browserTemp) return env;
  const owned = { ...env };
  for (const key of OWNED_TEMP_KEYS) owned[key] = browserTemp;
  return owned;
}

// Vitest already points TMPDIR at a pvt- root via PORTOS_TEST_TEMP_ROOT.
// Nesting pcb- under it exceeds the socket-path limit, so those launches keep
// the inherited temp variables.
async function allocateOwnedBrowserTemp() {
  if (process.env.PORTOS_TEST_TEMP_ROOT) return null;
  return mkdtemp(join(tmpdir(), 'pcb-'));
}

// The preview browser must not inherit API tokens or the database password.
// HOME and PATH stay so Chrome can start; the seatbelt or network namespace
// still denies IP egress. An owned temp root replaces the inherited temp
// variables so the jail cannot write com.google.Chrome.* into the host temp.
function previewBrowserEnv(browserTemp) {
  const env = { USER: 'portos-preview' };
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'MAC_CHROMIUM_TMPDIR', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return applyOwnedTemp(env, browserTemp);
}

/** The host facts `previewIsolationPlan` needs; a capability check reads them without launching. */
export async function readPreviewIsolationSupport() {
  const executable = async (path) => access(path, constants.X_OK).then(() => true, () => false);
  return {
    platform: process.platform,
    seatbeltAvailable: process.platform === 'darwin' && await executable('/usr/bin/sandbox-exec'),
    bubblewrapAvailable: process.platform === 'linux' && await executable('/usr/bin/bwrap'),
    hostResolverSockets: PREVIEW_HOST_RESOLVER_SOCKETS.filter((path) => existsSync(path)),
  };
}

function isolationUnavailable(reason) {
  const error = new Error(reason || 'Generated preview isolation is unavailable on this host');
  error.code = 'PREVIEW_ISOLATION_UNAVAILABLE';
  error.status = 503;
  return error;
}

// Only this child/profile belong to the render. Never discover processes by
// name, attach to a user profile, or restart the managed browsing service.
// Owned browsers use CDP pipes, avoiding a separate loopback handshake after
// Chrome reports its endpoint. Generated previews pass `'required'` so even
// loopback IP can be denied. `'off'` exists for the egress negative control.
export async function launchCompositionBrowser({
  signal, startupMs = resolveStartupMs(), shutdownMs = 5000, isolation = 'legacy', support, onCleanupFailure,
} = {}) {
  signal?.throwIfAborted();
  const ownsProcessGroup = process.platform !== 'win32';
  const { loadConfig } = await import('../browserService.js');
  const executable = browserExecutablePath(await loadConfig());
  signal?.throwIfAborted();
  if (isolation === 'required' || isolation === 'os') {
    const facts = support || await readPreviewIsolationSupport();
    const probe = previewIsolationPlan({ ...facts, executable, profileDir: '/tmp/portos-preview', isolation });
    if (!probe.supported) throw isolationUnavailable(probe.reason);
  } else if (isolation !== 'legacy' && isolation !== 'off') {
    throw isolationUnavailable('Unknown preview isolation mode');
  }
  const browserTemp = await allocateOwnedBrowserTemp();
  let profile;
  try {
    profile = await mkdtemp(join(tmpdir(), 'portos-composition-browser-'));
  } catch (error) {
    // Profile allocation failed before close() exists. Drop the temp root now
    // or this launch leaks the directory it was created to contain.
    if (browserTemp) await removeProfile(browserTemp);
    throw error;
  }
  let proc;
  let transport;
  let startupPipeError;
  let rejectStartupPipe;
  // Own pipe errors across the startup-to-CDP handoff. The CDP client also
  // subscribes, so this listener must not consume or replace its error path.
  const onPipeError = error => { startupPipeError ??= error; rejectStartupPipe?.(error); };
  let exited = false;
  let closed = false;
  let spawned = false;
  let closing;
  let profileCleanup;
  // Fixed-size observations from this retained child only. Observation
  // timestamps are monotonic milliseconds since ownership began.
  const observedSince = performance.now();
  const observed = { spawnMs: null, exitMs: null, closeMs: null, termMs: null, killMs: null };
  const observedMs = () => Math.round(performance.now() - observedSince);
  const groupTermination = { term: 'not-attempted', kill: 'not-attempted', error: 'none', failedSignal: 'none', failedPhase: 'none' };
  const groupObservations = { signal: 'not-requested', deadline: 'not-requested' };
  const observationBudgetMs = Math.min(500, Math.max(1, Math.floor(shutdownMs / 4)));
  const signalGraceMs = Math.min(1000, shutdownMs / 2);
  const sampleGroup = slot => {
    if (!ownsProcessGroup || !proc?.pid || groupObservations[slot] !== 'not-requested') return;
    const startMs = observedMs();
    groupObservations[slot] = 'pending';
    // Never await a diagnostic at the shutdown boundary or allow its eventual
    // result to replace the original close verdict. At most two bounded reads.
    observeBrowserProcessGroup(proc.pid, observationBudgetMs)
      .then(facts => { groupObservations[slot] = `startMs:${startMs}|endMs:${observedMs()}|${facts}`; })
      .catch(() => { groupObservations[slot] = 'unavailable'; });
  };
  const termination = { term: 'not-attempted', kill: 'not-attempted', error: 'none' };
  // Never interpolate arbitrary child properties: only allowlisted status values.
  const childStatus = () => ({
    exitCode: proc?.exitCode == null ? 'none' : Number.isSafeInteger(proc.exitCode) ? proc.exitCode : 'other',
    signalCode: proc?.signalCode == null ? 'none'
      : typeof proc.signalCode === 'string' && Object.hasOwn(osConstants.signals, proc.signalCode) ? proc.signalCode : 'other',
  });
  // Read by the CDP client when a command fails, before close() changes them.
  const lifecycleFacts = () => ({ childSpawned: spawned, childExited: exited, childClosed: closed, ...childStatus() });
  const safeSignalError = error => ['EPERM', 'ESRCH', 'EINVAL', 'ENOSYS'].includes(error?.code) ? error.code : 'other';
  const cleanupStep = (phase, work) => work.catch(error => {
    const groupFailure = phase === 'group-drain'
      ? ['GROUP_IDENTITY_UNAVAILABLE', 'GROUP_IDENTITY_CHANGED', 'GROUP_OBSERVATION_FAILED', 'GROUP_DRAIN_DEADLINE']
        .find(code => code === error?.code)
      : undefined;
    const detail = phase === 'group-drain' ? `, groupSignalError=${groupTermination.error}` : '';
    console.error(`❌ Composition browser profile cleanup failed (${groupFailure ?? safeSignalError(error)}, phase=${phase}${detail})`);
    throw error;
  });
  const cleanupProfile = () => {
    if (!profileCleanup) {
      profileCleanup = (async () => {
        let failed = false;
        try {
          if (ownsProcessGroup && proc?.pid && closed) {
            // Group probes and escalation get a full budget after observed close.
            const deadline = performance.now() + shutdownMs;
            await cleanupStep('group-drain', drainBrowserProcessGroup(proc.pid, deadline, signalGraceMs, groupTermination));
          }
          await cleanupStep('profile-removal', removeProfile(profile));
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          if (browserTemp) {
            const removal = cleanupStep('temp-removal', removeProfile(browserTemp));
            // The scratch temp root is disposable. Preserve any earlier failure
            // as the close verdict after recording a separate removal failure.
            await (failed ? removal.catch(() => {}) : removal);
          }
        }
      })();
    }
    return profileCleanup;
  };
  let closeResolve;
  const childClosed = new Promise(resolve => { closeResolve = resolve; });
  const onExit = () => {
    exited = true;
    observed.exitMs ??= observedMs();
    // Chrome helpers may retain inherited stderr after the browser exits.
    // Release our pipe without signaling unrelated or discovered processes.
    proc?.stderr?.destroy();
    proc?.stdio?.[3]?.destroy();
    proc?.stdio?.[4]?.destroy();
  };
  const onClose = () => {
    closed = true;
    observed.closeMs ??= observedMs();
    proc?.removeListener('error', onError);
    // A deadline can reject close() before the OS reports exit. Retain ownership
    // until the eventual close event and remove only this child's profile then.
    cleanupProfile().catch(() => {}); // Each cleanup step records its own failure.
    closeResolve();
  };
  // Child 'error' may also be emitted by kill(). Keep a listener until close.
  const onError = error => {
    termination.error = safeSignalError(error);
    if (!spawned && !proc?.pid) { onExit(); onClose(); }
  };
  const signalChild = (name) => {
    // sandbox-exec / bwrap wait on Chrome. Signal the group, then the wrapper,
    // so a helper cannot keep the profile open after close.
    if (ownsProcessGroup && proc?.pid) {
      signalBrowserProcessGroup(proc.pid, name, groupTermination, 'shutdown');
      if (groupTermination.error !== 'none') sampleGroup('signal');
    }
    return proc.kill(name);
  };
  const close = () => closing ??= (async () => {
    signal?.removeEventListener('abort', abort);
    let escalation;
    let deadline;
    let regraced = false;
    let observationTimer;
    try {
      transport?.terminate();
      transport?.removeListener('error', onPipeError);
      if (proc && !closed) {
        const terminationStarted = performance.now();
        const closeStartedMs = observedMs();
        const tracked = {
          get exitCode() { return proc.exitCode; },
          get signalCode() { return proc.signalCode; },
          kill(name) {
            const key = name === 'SIGTERM' ? 'term' : 'kill';
            observed[`${key}Ms`] ??= observedMs();
            termination[key] = 'attempted';
            try {
              const accepted = signalChild(name);
              termination[key] = accepted ? 'accepted' : 'refused';
              return accepted;
            } catch (error) {
              termination.error = safeSignalError(error);
              termination[key] = 'threw';
              throw error;
            }
          },
        };
        if (!exited) escalation = killWithEscalation(tracked, {
          label: 'Composition browser', delayMs: signalGraceMs,
          stillRunning: () => !exited,
        });
        if (ownsProcessGroup) {
          observationTimer = setTimeout(() => {
            if (!closed) sampleGroup('deadline');
          }, Math.max(0, shutdownMs - observationBudgetMs));
          observationTimer.unref?.();
        }
        await Promise.race([childClosed, new Promise((_, reject) => {
          const expire = () => {
            // A late timer means the event loop stalled, and it runs ahead of
            // any child events that arrived meanwhile: let those land first.
            if (!regraced && performance.now() - terminationStarted > shutdownMs + 1) {
              regraced = true;
              deadline = setTimeout(expire, Math.min(100, shutdownMs));
              return;
            }
            // Never interpolate arbitrary child properties, errors or output.
            // Public status and observed events are separate evidence: accepted
            // signals alone do not establish that the child has exited.
            const { exitCode, signalCode } = childStatus();
            const facts = {
              exit: exited, stdioClosed: Boolean(proc.stderr?.destroyed),
              term: termination.term, kill: termination.kill, signalError: termination.error,
              groupTerm: groupTermination.term, groupKill: groupTermination.kill, groupSignalError: groupTermination.error,
              groupFailedSignal: groupTermination.failedSignal, groupFailedPhase: groupTermination.failedPhase,
              groupSignalObservation: groupObservations.signal, groupDeadlineObservation: groupObservations.deadline,
              elapsedMs: Math.round(performance.now() - terminationStarted),
              spawned, closed, exitCode, signalCode,
              exitListener: proc.listeners('exit').includes(onExit),
              closeListener: proc.listeners('close').includes(onClose),
              errorListener: proc.listeners('error').includes(onError),
              ...observed, closeStartedMs, timeoutMs: observedMs(),
            };
            reject(new Error(`Composition browser cleanup exceeded its deadline (${Object.entries(facts).map(([key, value]) => `${key}=${value ?? 'unobserved'}`).join(', ')})`));
          };
          deadline = setTimeout(expire, shutdownMs);
        })]);
      }
    } finally {
      clearTimeout(escalation);
      clearTimeout(deadline);
      clearTimeout(observationTimer);
      // Wait for the process and our pipe to close before removing its profile.
      if (!proc || closed) {
        await cleanupProfile();
      }
    }
  })();
  const abort = () => { close().catch(() => {}); };
  try {
    signal?.throwIfAborted();
    const facts = isolation !== 'legacy' ? (support || await readPreviewIsolationSupport()) : null;
    // Chrome cannot stack its process sandbox inside Seatbelt or bubblewrap:
    // sandbox_init fails with EPERM and the renderer, network, and GPU
    // processes crash. The outer jail is the egress boundary, so only those
    // launches pass --no-sandbox. Legacy renders keep Chrome's sandbox.
    const jailed = isolation === 'required' || isolation === 'os';
    const plan = isolation !== 'legacy' ? previewIsolationPlan({
      ...facts, executable, profileDir: profile, dropSandbox: sandboxArgs().length > 0 || jailed,
      extraChromeArgs: testChromeRenderArgs(facts?.platform), isolation,
    }) : null;
    if ((isolation === 'required' || isolation === 'os') && !plan.supported) throw isolationUnavailable(plan.reason);
    const command = plan ? plan.command : executable;
    const args = plan ? plan.args : [
      '--headless=new', DISPOSABLE_CHROME_KEYCHAIN_FLAG, ...sandboxArgs(), ...testChromeRenderArgs(), '--remote-debugging-pipe',
      `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
      '--mute-audio', '--disable-background-networking', '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', 'about:blank',
    ];
    proc = spawn(command, args, plan
      ? { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: previewBrowserEnv(browserTemp), detached: true }
      : safeChildProcessOptions({
        stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
        detached: ownsProcessGroup,
        ...(browserTemp ? { env: applyOwnedTemp(withoutServerSecretsEnv(), browserTemp) } : {}),
      }));
    proc.once('spawn', () => { spawned = true; observed.spawnMs = observedMs(); });
    proc.once('exit', onExit);
    proc.once('close', onClose);
    proc.on('error', onError);
    transport = createCdpPipeTransport(proc);
    transport.on('error', onPipeError);
    await new Promise((resolve, reject) => {
      let tail = '';
      let sawOutput = false;
      let startupGroup = 'not-requested';
      // Sample the retained group just before the deadline, without holding up
      // startup or cleanup for diagnostics. A snapshot describes state, not cause.
      const sampleTimer = setTimeout(() => {
        if (!ownsProcessGroup || !proc.pid || exited) return;
        startupGroup = 'pending';
        observeBrowserProcessGroup(proc.pid, 500)
          .then(facts => { startupGroup = facts; })
          .catch(() => { startupGroup = 'unavailable'; });
      }, Math.max(0, startupMs - 1000));
      sampleTimer.unref?.();
      // Elapsed time and the last phase reached tell a slow runner from a hang
      // without copying browser output; the error text survives CI quiet mode.
      const startupPhase = () => !spawned ? 'before-spawn'
        : !sawOutput ? 'spawned-no-output'
          : 'awaiting-handshake';
      const timer = setTimeout(() => finish(new Error(
        `Composition browser startup exceeded its deadline (elapsedMs=${observedMs()}, deadlineMs=${startupMs}, phase=${startupPhase()}, spawnMs=${observed.spawnMs ?? 'none'}, group=${startupGroup})`,
      )), startupMs);
      const finish = (error, value) => {
        rejectStartupPipe = null;
        clearTimeout(timer);
        clearTimeout(sampleTimer);
        proc.stderr?.removeListener('data', onData);
        transport?.removeListener('message', onHandshake);
        transport?.removeListener('close', onPipeClose);
        proc.removeListener('error', fail);
        proc.removeListener('exit', stopped);
        signal?.removeEventListener('abort', canceled);
        error ? reject(error) : resolve(value);
      };
      const fail = error => finish(new Error(`Composition browser failed to start (${error.code || 'spawn error'})`));
      const stopped = () => {
        const status = proc.signalCode ? `signal ${proc.signalCode}` : `code ${proc.exitCode ?? 'unknown'}`;
        const cause = ROOT_SANDBOX_REFUSAL.test(tail) ? ': Chrome refuses to run as root with its sandbox enabled' : '';
        finish(new Error(`Composition browser exited during startup (${status})${cause}`));
      };
      const canceled = () => finish(signal.reason ?? new Error('Render canceled'));
      const onPipeClose = () => finish(new Error('Composition browser failed to start (pipe closed)'));
      const onData = bytes => {
        sawOutput = true;
        tail = (tail + bytes.toString()).slice(-8192);
      };
      const onHandshake = (bytes) => {
        let message;
        try { message = JSON.parse(bytes.toString()); } catch { return; }
        if (message.id !== 0) return;
        if (message.error) finish(new Error('Composition browser did not answer its startup handshake'));
        else finish(null, message.result || {});
      };
      proc.stderr?.on('data', onData);
      proc.once('error', fail);
      proc.once('exit', stopped);
      signal?.addEventListener('abort', canceled, { once: true });
      rejectStartupPipe = () => finish(new Error('Composition browser failed to start (pipe)'));
      transport.on('message', onHandshake);
      transport.once('close', onPipeClose);
      transport.send(JSON.stringify({ id: 0, method: 'Browser.getVersion' }), (error) => {
        if (error) finish(new Error('Composition browser failed to start (pipe)'));
      });
      if (signal?.aborted) canceled();
      else if (exited) stopped();
      else if (transport.readyState !== 1) onPipeClose();
    });
    // Drain subsequent diagnostics without retaining private output or letting
    // Chrome block on a full stderr pipe during a song-length capture.
    proc.stderr?.resume();
    signal?.addEventListener('abort', abort, { once: true });
    signal?.throwIfAborted();
    if (startupPipeError) throw new Error('Composition browser failed to start (pipe)');
    return { transport, close, lifecycleFacts, ...(plan ? { mechanism: plan.mechanism } : {}) };
  } catch (error) {
    try { await close(); } catch (cleanupError) { onCleanupFailure?.(cleanupError); throw cleanupError; }
    throw error;
  }
}
