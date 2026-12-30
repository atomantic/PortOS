/**
 * PortOS browser process: launches and supervises the CDP Chrome instance.
 *
 * Storage: `ephemeral-file` — `data/browser-profile/` is a machine-local
 * cache/cookie profile, never federated, and a non-overridable backup exclude.
 */
import { probeCdpVersion } from './cdpProbe.js';
import { spawn } from '../server/lib/childProcess.js';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { platform, homedir } from 'node:os';
import { applyDownloadDirPreference, createChromeLauncher, ensureDirectory, systemErrorCode } from './chromeLaunch.js';
import { createBrowserHealthServer } from './healthServer.js';
import { isDirectlyInvoked } from '../scripts/lib/directInvocation.js';

export { ensureDirectory } from './chromeLaunch.js';

const PROJECT_ROOT = resolve(import.meta.dirname, '..');
const CONFIG_FILE = resolve(PROJECT_ROOT, 'data', 'browser-config.json');
const DEFAULT_PROFILE_DIR = resolve(PROJECT_ROOT, 'data', 'browser-profile');
const DEFAULT_DOWNLOAD_DIR = join(homedir(), 'Downloads');

const CDP_PORT = parseInt(process.env.CDP_PORT || '5556', 10);
const HEALTH_PORT = parseInt(process.env.PORT || '5557', 10);
const CDP_HOST = process.env.CDP_HOST || '127.0.0.1';

// Two misses at the initial interval ignore a one-off CDP blip. Further launch
// failures wait 2s, 4s, … capped at 60s, and a CDP answer resets that wait.
const BACKOFF_INITIAL_MS = 2000;
const BACKOFF_MAX_MS = 60_000;
const MISSES_BEFORE_RELAUNCH = 2;
// LaunchServices can reopen a headed Chrome while macOS is still closing
// applications for logout/reboot. Give the session time to end before the
// first replacement, without slowing initial launch or headless recovery.
const MAC_HEADED_RELAUNCH_GRACE_MS = 30_000;
async function loadConfig() {
  const raw = await readFile(CONFIG_FILE, 'utf-8').catch(() => null);
  if (!raw) return {};
  // Corrupt user-editable config must not put the browser child in a restart loop.
  try {
    return JSON.parse(raw);
  } catch {
    console.error('⚠️ Corrupt browser-config.json, using defaults');
    return {};
  }
}

const probeConfiguredCdp = () => probeCdpVersion(`http://${CDP_HOST}:${CDP_PORT}/json/version`);

/**
 * PM2 fork mode runs `node ProcessContainerFork.js`, which then imports this
 * file. `argv[1]` is that container; the script PM2 was asked to run is
 * `pm_exec_path`. Vitest's argv is not this file and does not set that
 * variable, so importing the module under test does not bind a port.
 */
export function shouldStartSupervisor(moduleUrl, env = process.env, invokedPath = process.argv[1]) {
  if (isDirectlyInvoked(moduleUrl, invokedPath)) return true;
  const pmExec = env?.pm_exec_path;
  return typeof pmExec === 'string' && pmExec.length > 0 && isDirectlyInvoked(moduleUrl, pmExec);
}

function supervisorDependencies(options) {
  return {
    checkCdp: options.checkCdp || probeConfiguredCdp,
    spawn: options.spawn || spawn,
    mkdir: options.mkdir || mkdir,
    ensureDirectory: options.ensureDirectory || ensureDirectory,
    sleep: options.sleep || ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); })),
    loadConfig: options.loadConfig || loadConfig,
    platform: options.platform || platform(),
    WebSocket: options.WebSocket || globalThis.WebSocket,
    applyDownloadDirPreference: options.applyDownloadDirPreference || applyDownloadDirPreference,
    exitProcess: options.exitProcess,
    healthPort: options.healthPort ?? HEALTH_PORT,
    bindSignals: options.bindSignals === true,
  };
}

/**
 * Supervise one managed Chrome. `options.checkCdp` / `options.spawn` (and the
 * other overrides) exist so tests can run the loop without a real browser.
 * The health server is listening before the first launch, so a rejection is
 * reported at /health instead of killing the process.
 */
export function createBrowserSupervisor(options = {}) {
  const deps = supervisorDependencies(options);

  let downloadWs = null;
  let shuttingDown = false;
  let relaunching = false;
  let attempt = 0;
  let lastError = null;
  let sawFailure = false;
  let consecutiveMisses = 0;
  let delayMs = BACKOFF_INITIAL_MS;
  let pendingRecoveryLog = false;
  let wakeSupervise = null;
  let shutdownPromise = null;

  function detachKeepAlive({ intentional }) {
    const ws = downloadWs;
    if (!ws) return;
    downloadWs = null;
    if (intentional) ws.intentionalClose = true;
    try { ws.close(); } catch { /* already closed */ }
  }

  // A CDP WebSocket held open for the lifetime of this process, used purely to
  // detect Chrome exiting (the 'close' event). On macOS we launch Chrome via
  // `open` and never hold its PID, so this socket is our only liveness signal.
  // It deliberately sends no commands — see applyDownloadDirPreference in chromeLaunch.js for
  // why `Browser.setDownloadBehavior` must not be used here.
  async function openLivenessKeepAlive() {
    const WebSocketImpl = deps.WebSocket;
    if (typeof WebSocketImpl !== 'function') {
      console.log('⚠️ WebSocket not available — Chrome exit detection disabled (requires Node.js 21+)');
      return;
    }

    if (downloadWs) detachKeepAlive({ intentional: true });

    const version = await deps.checkCdp();
    const wsUrl = version?.webSocketDebuggerUrl;
    if (!wsUrl) {
      console.log('⚠️ CDP unreachable — cannot open keep-alive');
      return;
    }

    const ws = new WebSocketImpl(wsUrl);
    downloadWs = ws;

    ws.addEventListener('close', () => {
      if (downloadWs === ws) downloadWs = null;
      if (shuttingDown || ws.intentionalClose) return;
      console.log('⚠️ Keep-alive WS closed — will reconnect');
      // A close during the post-failure wait must not skip the backoff.
      if (!relaunching) wakeSupervise?.();
    });

    ws.addEventListener('error', (event) => {
      if (shuttingDown) return;
      const message = event?.error?.message || event?.message || event?.error?.code || 'connection lost';
      console.warn(`⚠️ Keep-alive WS reset: ${message} — will reconnect`);
    });
  }

  async function ensureKeepAlive() {
    if (downloadWs || shuttingDown) return;
    try {
      await openLivenessKeepAlive();
    } catch (err) {
      console.error(`❌ Keep-alive open failed: ${err.message}`);
    }
  }

  const chrome = createChromeLauncher(deps, {
    cdpHost: CDP_HOST,
    cdpPort: CDP_PORT,
    defaultProfileDir: DEFAULT_PROFILE_DIR,
    defaultDownloadDir: DEFAULT_DOWNLOAD_DIR,
    isShuttingDown: () => shuttingDown,
    ensureKeepAlive,
    detachKeepAlive,
  });

  const { healthServer, listenHealth, closeHealth } = createBrowserHealthServer({
    checkCdp: () => deps.checkCdp(),
    getStatus: () => ({ relaunching, attempt, lastError, headless: chrome.headless }),
    cdpHost: CDP_HOST,
    cdpPort: CDP_PORT,
    healthPort: deps.healthPort,
  });

  function noteRecovered() {
    if (sawFailure || pendingRecoveryLog) console.log('✅ Chrome CDP recovered');
    pendingRecoveryLog = false;
    sawFailure = false;
    lastError = null;
    relaunching = false;
    attempt = 0;
    consecutiveMisses = 0;
    delayMs = BACKOFF_INITIAL_MS;
    chrome.clearSpawnError();
  }

  function takeFailureWait() {
    const wait = delayMs;
    delayMs = Math.min(delayMs * 2, BACKOFF_MAX_MS);
    return wait;
  }

  async function probeUp() {
    try {
      return Boolean(await deps.checkCdp());
    } catch (err) {
      lastError = `CDP check failed (code=${systemErrorCode(err)})`;
      console.error(`❌ CDP check failed: ${err.message}`);
      return false;
    }
  }

  async function attemptLaunch({ relaunch }) {
    if (shuttingDown) return false;
    relaunching = true;
    attempt += 1;
    if (relaunch) {
      pendingRecoveryLog = true;
      console.log(`🔁 Relaunching Chrome (attempt ${attempt})`);
    }
    let failure;
    try {
      failure = await chrome.launch();
    } catch (err) {
      failure = `Chrome launch failed (headless=${chrome.headless}, code=${systemErrorCode(err)})`;
    }
    if (failure) {
      sawFailure = true;
      lastError = failure;
      console.error(`❌ ${failure}`);
      return false;
    }
    if (shuttingDown) return false;
    if (await probeUp()) {
      noteRecovered();
      return true;
    }
    sawFailure = true;
    lastError = chrome.spawnError || 'Chrome launched but CDP not reachable after 10s';
    return false;
  }

  function superviseDelay(ms) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (wakeSupervise === finish) wakeSupervise = null;
        resolve();
      };
      wakeSupervise = finish;
      Promise.resolve()
        .then(() => deps.sleep(ms))
        .then(finish, (err) => {
          lastError = `Browser supervise wait failed (code=${systemErrorCode(err)})`;
          sawFailure = true;
          relaunching = true;
          console.error(`❌ Browser supervise wait failed: ${err?.message || 'sleep failed'}`);
          finish();
        });
    });
  }

  // Replaces the old reconnect-only poll: Chrome exiting (or a launch throw)
  // stays inside this loop until CDP answers or the process is stopped.
  async function superviseLoop() {
    relaunching = true;
    let booting = true;
    while (!shuttingDown) {
      let wait = delayMs;
      try {
        if (booting) {
          booting = false;
          const ok = await attemptLaunch({ relaunch: false });
          if (shuttingDown) break;
          wait = ok ? delayMs : takeFailureWait();
        } else {
          const up = await probeUp();
          if (shuttingDown) break;
          if (up) {
            noteRecovered();
            await ensureKeepAlive();
            wait = delayMs;
          } else {
            detachKeepAlive({ intentional: true });
            consecutiveMisses += 1;
            if (relaunching || consecutiveMisses >= MISSES_BEFORE_RELAUNCH) {
              const ok = await attemptLaunch({ relaunch: true });
              if (shuttingDown) break;
              wait = ok ? delayMs : takeFailureWait();
            } else {
              wait = deps.platform === 'darwin' && !chrome.headless
                ? MAC_HEADED_RELAUNCH_GRACE_MS : delayMs;
            }
          }
        }
      } catch (err) {
        sawFailure = true;
        relaunching = true;
        lastError = `Browser supervise loop error (code=${systemErrorCode(err)})`;
        console.error(`❌ Browser supervise loop error: ${err.message}`);
        wait = takeFailureWait();
      }
      if (shuttingDown) break;
      await superviseDelay(wait);
    }
  }

  function onSignal() {
    shutdown().catch((err) => {
      console.error(`❌ Browser shutdown failed: ${err.message}`);
    });
  }

  if (deps.bindSignals) {
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  }

  async function doShutdown() {
    shuttingDown = true;
    if (deps.bindSignals) {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    }
    wakeSupervise?.();
    console.log('🛑 Shutting down browser...');
    await chrome.stop();
    detachKeepAlive({ intentional: true });
    await closeHealth();
    if (deps.exitProcess) deps.exitProcess(0);
  }

  function shutdown() {
    if (!shutdownPromise) shutdownPromise = doShutdown();
    return shutdownPromise;
  }

  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  async function main() {
    try {
      await listenHealth();
      resolveReady();
    } catch (err) {
      rejectReady(err);
      throw err;
    }
    await superviseLoop();
  }

  return { main, shutdown, ready, healthServer };
}

if (shouldStartSupervisor(import.meta.url)) {
  const supervisor = createBrowserSupervisor({
    exitProcess: (code) => process.exit(code),
    bindSignals: true,
  });
  // listenHealth is the only rejection main() lets out. The supervise loop
  // retries launch failures itself. A taken health port has no loop to retry
  // inside, and PM2's IPC channel would keep the caught error alive as a
  // silent online process. Exit non-zero so PM2 restarts.
  supervisor.main().catch((err) => {
    console.error(`❌ Browser supervisor failed: ${err.message}`);
    process.exit(1);
  });
}
