/** Prepare Chrome's profile and own the browser process and CDP launch lifecycle. */
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { browserExecutablePath, deriveMacAppBundleFromChromePath } from '../server/lib/browserConfig.js';
import { withoutServerSecretsEnv } from '../server/lib/serverSecretEnv.js';

const LAUNCH_POLL_MS = 500;
const LAUNCH_POLLS = 20;

const PREFS_MISSING = Symbol('prefs-missing');
const PREFS_UNREADABLE = Symbol('prefs-unreadable');

// System error messages can include paths, spawn arguments, or JSON excerpts.
const SYSTEM_ERROR_CODES = new Set(Array.from(getSystemErrorMap().values(), ([code]) => code));

export function systemErrorCode(err) {
  return SYSTEM_ERROR_CODES.has(err?.code) ? err.code : 'UNKNOWN';
}

const DEFAULT_MAC_CHROME_APP = '/Applications/Google Chrome.app';

function getMacAppBundle(config, chromePath) {
  if (typeof config?.macAppBundle === 'string' && config.macAppBundle.trim()) {
    return config.macAppBundle;
  }
  const derived = deriveMacAppBundleFromChromePath(chromePath);
  if (derived) return derived;
  return DEFAULT_MAC_CHROME_APP;
}

// CDP Browser.setDownloadBehavior replaces Chrome's native download delegate,
// making Open/Show in Finder no-ops (verified on Chrome 151). Set the unprotected
// profile prefs instead, before Chrome starts: it overwrites them on exit.
export async function applyDownloadDirPreference(profileDir, downloadDir) {
  const prefsPath = join(profileDir, 'Default', 'Preferences');
  const raw = await tryReadJson(prefsPath);
  // A profile that has never launched has no Preferences file yet; Chrome
  // merges our partial object with its defaults on first run. Do not treat a
  // corrupt or unreadable existing file as an empty profile: rewriting it
  // would discard unrelated Chrome settings. Let Chrome repair it on launch
  // while preserving the user's original bytes.
  if (raw === PREFS_UNREADABLE) return false;
  const prefs = raw === PREFS_MISSING ? {} : raw;
  if (prefs.download?.default_directory === downloadDir
    && prefs.savefile?.default_directory === downloadDir) {
    return false;
  }
  prefs.download = { ...asObject(prefs.download), default_directory: downloadDir };
  prefs.savefile = { ...asObject(prefs.savefile), default_directory: downloadDir };
  // `prompt_for_download: false` keeps downloads non-interactive, matching the
  // previous behavior of the CDP `allow` behavior.
  prefs.download.prompt_for_download = false;
  await ensureDirectory(dirname(prefsPath));
  await writeFile(prefsPath, JSON.stringify(prefs));
  return true;
}

async function isDirectory(path) {
  const info = await stat(path).catch(() => null);
  return Boolean(info?.isDirectory());
}

/**
 * Create `dir` and any missing parents one level at a time. Node's
 * `mkdir({ recursive: true })` on Windows walks the `\\?\` namespaced form,
 * so a missing or unreachable drive is reported as `mkdir '\\?'` instead of
 * the folder the user configured; this walk names the real path and leaves
 * existing folders untouched.
 */
export async function ensureDirectory(dir, mkdirImpl = mkdir) {
  const target = resolve(dir);
  if (await isDirectory(target)) return;
  const parent = dirname(target);
  if (parent === target) throw Object.assign(new Error(`${target} does not exist (drive not found or not connected)`), { code: 'ENOENT' });
  await ensureDirectory(parent, mkdirImpl);
  try {
    await mkdirImpl(target);
  } catch (err) {
    if (err?.code === 'EEXIST' && await isDirectory(target)) return;
    throw err;
  }
}

// Arrays and `null` are typeof 'object' but are not safe spread/assign targets
// for a key-value pref branch, so both are rejected alongside primitives.
function asObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value;
}

async function tryReadJson(path) {
  const raw = await readFile(path, 'utf-8').catch(err => {
    if (err.code === 'ENOENT') return PREFS_MISSING;
    console.error(`⚠️ Unable to read Chrome Preferences, preserving file (${systemErrorCode(err)})`);
    return PREFS_UNREADABLE;
  });
  if (raw === PREFS_MISSING || raw === PREFS_UNREADABLE) return raw;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      console.error('⚠️ Chrome Preferences root is not an object, preserving file');
      return PREFS_UNREADABLE;
    }
    return value;
  } catch {
    console.error('⚠️ Corrupt Chrome Preferences, preserving file');
    return PREFS_UNREADABLE;
  }
}

export function createChromeLauncher(deps, {
  cdpHost, cdpPort, defaultProfileDir, defaultDownloadDir,
  isShuttingDown, ensureKeepAlive, detachKeepAlive,
}) {
  let chromeProcess = null;
  let headlessMode = false;
  let spawnError = null;

  const usesLaunchServices = () => deps.platform === 'darwin' && !headlessMode;

  function signalChrome() {
    if (chromeProcess && !chromeProcess.killed) chromeProcess.kill('SIGTERM');
  }

  // Chrome falls back to its own download folder, so an unavailable configured
  // one (an unplugged or unmapped drive) must not keep the browser down.
  async function prepareDownloadDir(downloadDir, downloadSource) {
    try {
      await deps.ensureDirectory(downloadDir, deps.mkdir);
      return true;
    } catch (err) {
      console.log(`⚠️ Chrome download folder setup failed (download=${downloadSource}, code=${systemErrorCode(err)}), keeping Chrome's download folder`);
      return false;
    }
  }

  async function launchBrowser() {
    if (isShuttingDown()) return;
    const config = await deps.loadConfig();
    if (isShuttingDown()) return;
    const downloadDir = config.downloadDir || defaultDownloadDir;
    const downloadSource = config.downloadDir ? 'configured' : 'default';
    headlessMode = config.headless === true;
    spawnError = null;

    // Reuse existing Chrome if CDP is already reachable (e.g. after PM2 restart)
    if (await deps.checkCdp()) {
      if (isShuttingDown()) return;
      console.log(`♻️ Existing Chrome CDP found at ${cdpHost}:${cdpPort}, reusing`);
      await prepareDownloadDir(downloadDir, downloadSource);
      // Chrome owns Preferences while it runs and rewrites the file from memory
      // on exit, so a running instance keeps whatever download dir it launched
      // with; the pref is applied on the next launch.
      await ensureKeepAlive();
      return;
    }

    if (isShuttingDown()) return;
    const profileDir = config.userDataDir || defaultProfileDir;
    const profileSource = config.userDataDir ? 'configured' : 'default';
    const launchSettings = `headless=${headlessMode}, profile=${profileSource}, download=${downloadSource}`;
    const chromePath = browserExecutablePath(config);
    const macAppBundle = getMacAppBundle(config, chromePath);

    const profileFailure = await prepareProfile({ profileDir, downloadDir, downloadSource, launchSettings });
    if (profileFailure) return profileFailure;
    if (isShuttingDown()) return;

    const args = [
      `--remote-debugging-port=${cdpPort}`,
      `--remote-debugging-address=${cdpHost}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-ipc-flooding-protection'
    ];

    if (headlessMode) args.push('--headless=new');

    console.log(`🌐 Launching Chrome (${launchSettings}) CDP on ${cdpHost}:${cdpPort}`);

    if (!await spawnChrome(chromePath, macAppBundle, args)) return;
    await waitForCdp();
  }

  async function prepareProfile({ profileDir, downloadDir, downloadSource, launchSettings }) {
    try {
      await deps.ensureDirectory(profileDir, deps.mkdir);
      if (isShuttingDown()) return;
      const downloadDirReady = await prepareDownloadDir(downloadDir, downloadSource);
      if (isShuttingDown()) return;

      // Chrome is not running yet, so Preferences is ours to write.
      if (downloadDirReady && await deps.applyDownloadDirPreference(profileDir, downloadDir)) {
        console.log(`📥 Chrome download preference set (download=${downloadSource})`);
      }
    } catch (err) {
      return `Chrome profile setup failed (${launchSettings}, code=${systemErrorCode(err)})`;
    }
  }

  async function spawnChrome(chromePath, macAppBundle, args) {
    // PM2 runs the Node processes in UTC. Chrome, also through `open`, would inherit that zone for every page.
    const { TZ: _processZone, ...env } = withoutServerSecretsEnv();
    // macOS headed mode: launch via LaunchServices (`open -na`) so Chrome owns
    // its own TCC identity. As a direct subprocess of node/PM2, Chrome inherits
    // PM2's responsibility for AppleEvents + LaunchServices calls — every shell
    // handoff from the download UI ("Show in Finder", "Open file", chrome://
    // downloads row click) silently no-ops because PM2 isn't granted Automation
    // / Files-and-Folders access. `open -na` makes launchd the responsible
    // launcher, so tccd resolves Chrome's requests against the user's existing
    // Chrome.app grants. Trade-off: `open` returns immediately, so we lose the
    // direct PID — shutdown uses CDP `Browser.close` instead of SIGTERM.
    // Headless mode skips this (no UI to click) and non-darwin platforms don't
    // have the TCC-responsibility problem at all.
    let child;
    if (usesLaunchServices()) {
      // `open` has usually already exited, so there is no Chrome PID to signal.
      // When CDP still answers, close that instance before `open -na` starts
      // another. A hung Chrome that no longer answers CDP cannot be reaped
      // from here; the next attempt is the recovery.
      await closeBrowserViaCdp().catch(() => {});
      if (isShuttingDown() || (chromeProcess && !chromeProcess.killed)) return;
      child = deps.spawn('/usr/bin/open', ['-na', macAppBundle, '--args', ...args], { stdio: 'ignore', env });
      child.on('exit', (code, signal) => {
        // `open` returns ~immediately once Chrome is handed off to launchd; a
        // zero exit is not Chrome's death. Chrome-exit detection happens via the
        // liveness keep-alive WS close event instead. A non-zero exit or a signal
        // means `open` refused the app path, so this launch attempt failed.
        // A late exit from an older `open` child must not touch a newer launch,
        // and nothing is reported while shutting down.
        const current = chromeProcess === child;
        if (current) chromeProcess = null;
        if (code === 0 || !current || isShuttingDown()) return;
        const how = code === null ? `signal ${signal ?? 'unknown'}` : `code ${code}`;
        // Only the exit code or signal is named: `open`'s output and the app
        // path are local paths and stay out of the log and /health.
        spawnError = `Chrome could not be opened (open exited with ${how}). Check the app path in Browser Config.`;
        console.error(`❌ ${spawnError}`);
      });
      // `error` means /usr/bin/open itself could not be started (it is always
      // installed on macOS, so this is rare). A bad app path is reported by the
      // exit handler above. With no listener, this becomes an uncaughtException
      // and a PM2 restart-loop, so log and null out so the supervise loop relaunches.
      child.on('error', (err) => {
        spawnError = `Failed to spawn Chrome via open (code=${systemErrorCode(err)})`;
        console.error(`❌ ${spawnError}`);
        if (chromeProcess === child) chromeProcess = null;
      });
    } else {
      // A launch that never reached CDP, or a hung Chrome, is still our child.
      // Spawn the replacement only after signaling that one, or shutdown can
      // reap only the newest PID and the profile stays locked.
      if (chromeProcess && !chromeProcess.killed) {
        try { signalChrome(); } catch { /* already gone */ }
        chromeProcess = null;
      }
      child = deps.spawn(chromePath, args, { stdio: 'ignore', env });
      child.on('exit', (code) => {
        console.log(`⚠️ Chrome exited with code ${code}`);
        if (chromeProcess === child) chromeProcess = null;
        detachKeepAlive({ intentional: false });
      });
      // A bad chromePath (user-editable via the Browser settings UI) emits
      // 'error'; with no listener that becomes an uncaughtException → PM2
      // restart-loop. Log and null out so the supervise loop relaunches.
      child.on('error', (err) => {
        spawnError = `Failed to spawn Chrome (code=${systemErrorCode(err)})`;
        console.error(`❌ ${spawnError}`);
        if (chromeProcess === child) chromeProcess = null;
        detachKeepAlive({ intentional: false });
      });
    }
    chromeProcess = child;
    return true;
  }

  async function waitForCdp() {
    // Listeners are on before the first wait: a failed spawn emits 'error'
    // on next tick, and an unhandled error would take the process down.
    for (let i = 0; i < LAUNCH_POLLS; i++) {
      if (isShuttingDown()) return;
      await deps.sleep(LAUNCH_POLL_MS);
      if (isShuttingDown()) return;
      if (await deps.checkCdp()) {
        console.log(`✅ Chrome launched, CDP available at ws://${cdpHost}:${cdpPort}`);
        await ensureKeepAlive();
        return;
      }
      // A failed spawn will not start Chrome, so the rest of the window is wasted.
      // CDP still wins above; the caller reports spawnError as the reason.
      if (spawnError) return;
    }

    console.error('❌ Chrome launched but CDP not reachable after 10s');
  }

  async function closeBrowserViaCdp() {
    const WebSocketImpl = deps.WebSocket;
    if (typeof WebSocketImpl !== 'function') return;
    const version = await deps.checkCdp();
    const wsUrl = version?.webSocketDebuggerUrl;
    if (!wsUrl) return;
    await new Promise((resolveClose) => {
      const ws = new WebSocketImpl(wsUrl);
      let settled = false;
      let teardown;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safety);
        clearTimeout(teardown);
        try { ws.close(); } catch { /* already closed */ }
        resolveClose();
      };
      const safety = setTimeout(done, 2000);
      ws.addEventListener('open', () => {
        if (settled) return;
        try { ws.send(JSON.stringify({ id: 999, method: 'Browser.close' })); } catch { /* socket already gone */ }
        // Give Chrome a moment to tear down before we exit the supervisor
        teardown = setTimeout(done, 500);
      });
      ws.addEventListener('error', done);
    });
  }

  async function stop() {
    // LaunchServices does not give us Chrome's PID.
    if (usesLaunchServices()) await closeBrowserViaCdp().catch(() => {});
    else signalChrome();
  }

  return {
    launch: launchBrowser,
    stop,
    get headless() { return headlessMode; },
    get spawnError() { return spawnError; },
    clearSpawnError() { spawnError = null; },
  };
}
