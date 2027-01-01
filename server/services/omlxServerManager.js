/** Loopback-only oMLX lifecycle; a pre-existing/external endpoint is never claimed. */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWrite } from '../lib/fileCore.js';
import { readJSONFile } from '../lib/jsonIo.js';
import { newLocalServerKey } from '../lib/localServerKeyToken.js';
import { clearLocalServerKey, publishLocalServerKey } from '../lib/localServerKeys.js';
import { createBundleDaemon } from '../lib/managedDaemon.js';
import { MANAGED_RUNTIME_APPS } from '../lib/managedRuntimeApps.js';
import { PORTS } from '../lib/ports.js';
import { isPortInUse } from '../lib/platform.js';
import { usesInstallSidecars, ISOLATED_SIDECARS_REASON } from '../lib/runtimeEnv.js';
import { ServerError } from '../lib/errorHandler.js';
import { listOmlxModels, writeOmlxModelSettings } from './omlxModelManager.js';
import { clearJlistCache, execPm2, getAppStatusStrict } from './pm2.js';
import {
  installPinnedOmlx, listOmlxReleaseDirectories, omlxData, omlxExecutable, omlxRelease,
  readInstalledOmlxVersion, removeOmlxReleases, OMLX_UNSUPPORTED_REASON, OMLX_VERSION,
} from './omlxManagedRuntime.js';

const HOST = '127.0.0.1';
const PORT = PORTS.OMLX;
const ENDPOINT = `http://${HOST}:${PORT}`;
const fail = (message, status = 409) => new ServerError(message, { status, code: 'OMLX_RUNTIME' });

function omlxLaunchArgs(version, state = omlxData()) {
  return ['-i', `HOME=${state}`, 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', 'PYTHONNOUSERSITE=1',
    'HF_HUB_DISABLE_IMPLICIT_TOKEN=1', omlxExecutable(version), 'serve',
    '--host', HOST, '--port', String(PORT), '--base-path', state,
    '--model-dir', join(state, 'models'), '--paged-ssd-cache-dir', join(state, 'paged-cache')];
}

/**
 * oMLX trusts every caller on this machine, and a web page open in a browser here is one. By default it answers any
 * origin, runs inference without a key and lets the first caller choose the key that manages it. PortOS sets all three
 * in the settings file of its own state folder before each start: no `*` origin, a key (generated unless the operator
 * set one) and inference that requires it. Returns that key, which PortOS's own calls then send.
 */
async function closeToWebPages(state) {
  const file = join(state, 'settings.json');
  const { server = {}, auth = {}, ...rest } = await readJSONFile(file, {}, { allowArray: false, strict: true });
  const origins = server.cors_origins ?? ['*'];
  const key = auth.api_key || newLocalServerKey();
  await atomicWrite(file, {
    ...rest,
    server: { ...server, cors_origins: origins.includes('*') ? [] : origins },
    auth: { ...auth, api_key: key, allow_unauthenticated_inference: false, skip_api_key_verification: false },
  }, { mode: 0o600 });
  return key;
}

const daemon = createBundleDaemon({
  appName: MANAGED_RUNTIME_APPS.omlx.app, port: PORT, sleep, timeoutMs: 90_000, pollMs: 750,
  busy: () => fail('Another oMLX operation is in progress.'),
  matchesLaunch: (processInfo, version) => Boolean(version && Array.isArray(processInfo.args)
    && processInfo.args.length === omlxLaunchArgs(version).length
    && omlxLaunchArgs(version).every((arg, i) => processInfo.args[i] === arg)),
  pm2Unavailable: () => fail('Could not verify PM2 process ownership.', 503),
  nameInUse: () => fail('The oMLX PM2 application belongs to another installation.'),
  portInUse: () => fail(`Port ${PORT} is in use. PortOS will not stop an external server.`),
  unsupportedStop: () => fail('No PortOS-owned oMLX process to stop.'),
  getAppStatusStrict, clearJlistCache, execPm2, isPortInUse,
});

export const getOmlxOperation = () => daemon.operation();

export async function probeOmlxEndpoint(pid, request = fetch) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  const health = await request(`${ENDPOINT}/health`, {
    signal: AbortSignal.timeout(1200), redirect: 'error',
  }).then((response) => response.ok ? response.json() : null).catch(() => null);
  return health?.status === 'healthy' && health.pid === pid;
}
export async function getOmlxRuntimeStatus({ includeLogs = false } = {}) {
  if (!usesInstallSidecars()) return { supported: false, state: 'unavailable', reason: ISOLATED_SIDECARS_REASON };
  if (!await omlxRelease()) return { supported: false, state: 'unsupported', reason: OMLX_UNSUPPORTED_REASON };
  const version = await readInstalledOmlxVersion();
  const status = await daemon.read(version);
  const managed = status.owned && status.active;
  const online = managed && await probeOmlxEndpoint(status.app.pid);
  // An HTTP error or a non-oMLX listener still occupies this port.
  const occupied = !managed && await daemon.hasListener();
  const nameAvailable = status.owned || status.app?.status === 'not_found';
  const operation = daemon.operation();
  // An owned PM2 entry that is not active has exited; PortOS Stop deletes the
  // entry, so errored/stopped here means a crash, not a user stop.
  const crashed = status.owned && !managed && ['errored', 'stopped'].includes(status.app?.status);
  const state = !status.app ? 'unknown' : managed ? (online ? 'running' : 'starting')
    : occupied ? 'external' : crashed ? 'error' : version ? 'stopped' : 'missing';
  return {
    supported: true, installed: version != null, version, targetVersion: OMLX_VERSION,
    updateAvailable: version != null && version !== OMLX_VERSION,
    canUninstall: Boolean(!operation && nameAvailable && !occupied && (version || (await listOmlxReleaseDirectories()).length)),
    canInstall: nameAvailable, canStart: nameAvailable,
    managed, installing: operation === 'install',
    operation, endpoint: `${ENDPOINT}/v1`, models: await listOmlxModels(),
    state, recentLogs: includeLogs ? await daemon.recentLogs(status) : [],
    ...(state === 'error' ? { reason: 'oMLX exited unexpectedly. Check the recent logs, then use Start to retry or Install to repair.' } : {}),
  };
}

function perform(operation, run) {
  if (!usesInstallSidecars()) throw fail(ISOLATED_SIDECARS_REASON, 503);
  return daemon.withOperation(operation, async () => {
    const release = await omlxRelease();
    if (!release) throw fail(OMLX_UNSUPPORTED_REASON, 400);
    return run(release);
  });
}

export function installOmlxRuntime({ onProgress, signal } = {}) {
  return perform('install', async (release) => {
    const version = await readInstalledOmlxVersion();
    const status = await daemon.requireStatus(version);
    daemon.assertNameAvailable(status);
    if (status.active) throw fail('Stop the managed oMLX server before upgrading.');
    if (status.owned) await daemon.remove(status);
    return { version: await installPinnedOmlx({ release, onProgress, signal }) };
  });
}

export function startOmlxServer() {
  return perform('start', async () => {
    const version = await readInstalledOmlxVersion();
    if (!version) throw fail('Install oMLX first.');
    const status = await daemon.requireStatus(version);
    daemon.assertNameAvailable(status);
    if (!status.active) {
      await daemon.assertPortFree();
      if (status.owned) await daemon.remove(status);
      const state = omlxData();
      await mkdir(join(state, 'models'), { recursive: true, mode: 0o700 });
      await mkdir(join(state, 'paged-cache'), { recursive: true, mode: 0o700 });
      await writeOmlxModelSettings();
      await publishLocalServerKey('omlx', await closeToWebPages(state));
      await daemon.launch(omlxLaunchArgs(version), { killTimeoutMs: 15_000, force: true });
    }
    await daemon.waitUntilReady({
      identity: version, probe: ({ app }) => probeOmlxEndpoint(app.pid),
      exited: () => fail('oMLX exited before its API was ready.', 502),
      timedOut: () => fail('oMLX did not answer its readiness check.', 504),
    });
    return { endpoint: `${ENDPOINT}/v1`, online: true };
  });
}

/** Run `work` while no managed oMLX process can have model files open. */
export function withStoppedOmlx(work) {
  return perform('change-model', async () => {
    const status = await daemon.requireStatus(await readInstalledOmlxVersion());
    if (status.owned && status.active) throw fail('Stop oMLX before changing its model files.');
    return work();
  });
}

export function stopOmlxServer() {
  return perform('stop', async () => {
    const status = await daemon.requireStatus(await readInstalledOmlxVersion());
    await daemon.remove(status);
    await clearLocalServerKey('omlx');
    return { success: true };
  });
}

export function uninstallOmlxRuntime({ onProgress } = {}) {
  return perform('uninstall', async () => {
    const status = await daemon.requireStatus(await readInstalledOmlxVersion());
    daemon.assertNameAvailable(status);
    if (status.owned) {
      onProgress?.('Stopping the managed oMLX server.');
      await daemon.remove(status);
    }
    await daemon.assertPortFree();
    await clearLocalServerKey('omlx');
    onProgress?.('Removing managed app bundles.');
    await removeOmlxReleases();
    return { success: true, message: 'oMLX uninstalled. Model files were kept.' };
  });
}
