/**
 * Video Gen — BYOV runtime status and streamed installation.
 *
 * Routes supply the SSE transport callbacks; this service owns runtime
 * validation, single-flight installation, process lifecycle, and post-install
 * readiness checks.
 */

import { streamSetupScriptInstall } from '../../lib/setupScript/streamSetupScriptInstall.js';
import { ServerError } from '../../lib/errorHandler.js';
import {
  BYOV_RUNTIME_INFO,
  checkByovRuntimeReadiness,
  invalidateByovLoraCapabilityCache,
  invalidateByovReadyCache,
  invalidateRuntimeFingerprintCache,
  isByovRuntimeInstalled,
} from './runtimes.js';

// In-flight singleton per runtime. A rapid double-click of the install button
// must not race two setup scripts against the same checkout and venv.
const runtimeInstallInFlight = new Map();

export async function getVideoRuntimeStatus(runtime) {
  const info = BYOV_RUNTIME_INFO[runtime];
  if (!info) {
    throw new ServerError(
      `Unknown runtime: ${runtime}. Expected one of: ${Object.keys(BYOV_RUNTIME_INFO).join(', ')}`,
      { status: 400, code: 'UNKNOWN_BYOV_RUNTIME' },
    );
  }

  const binaryPresent = await isByovRuntimeInstalled(info.id);
  // Source-only runtimes execute checkout code during the import probe, so an
  // outdated or dirty checkout must be rejected before anything imports it.
  const { current, packagesReady } = binaryPresent
    ? await checkByovRuntimeReadiness(info.id)
    : { current: false, packagesReady: false };
  return {
    runtime: info.id,
    label: info.label,
    installed: binaryPresent && packagesReady && current,
    binaryPresent,
    packagesReady,
    current,
    upgradeAvailable: binaryPresent && !current,
    venvPath: info.venvPython,
    repoDir: info.repoDir,
    repoUrl: info.repoUrl,
    installSourceLabel: info.installSourceLabel,
    installEnvVar: info.installEnvVar,
  };
}

/**
 * Stream one runtime installation through caller-owned transport callbacks.
 *
 * @param {object} options
 * @param {string} options.runtime
 * @param {(event: object) => void} options.send
 * @param {() => void} options.safeEnd
 * @param {(handler: () => void) => void} options.onDisconnect
 * @param {() => boolean} options.isResponseEnded
 */
export async function streamVideoRuntimeInstall({
  runtime,
  send,
  safeEnd,
  onDisconnect,
  isResponseEnded,
}) {
  const info = BYOV_RUNTIME_INFO[runtime];
  if (!info) {
    send({ type: 'error', message: `Unknown runtime: ${runtime}` });
    return safeEnd();
  }

  let installFailure;
  return streamSetupScriptInstall({
    inFlight: runtimeInstallInFlight,
    runtime: info.id,
    label: info.label,
    target: info.venvPython,
    env: {
      [info.installEnvVar]: '1',
      ...(info.pinEnvVar && info.expectedRevision ? { [info.pinEnvVar]: info.expectedRevision } : {}),
    },
    startingMessage: `▸ Starting ${info.label} install via ${info.installEnvVar}=1 bash scripts/setup-image-video.sh`,
    send,
    safeEnd,
    onDisconnect,
    isResponseEnded,
    preflight: async (isActive) => {
      const installed = await isByovRuntimeInstalled(info.id);
      const ready = installed && (await checkByovRuntimeReadiness(info.id, isActive)).packagesReady;
      if (!isActive()) return;
      if (ready) return { installedAt: info.venvPython };

      // Setup can change both packages and the pinned checkout.
      invalidateByovReadyCache(info.id);
      invalidateByovLoraCapabilityCache(info.id);
      invalidateRuntimeFingerprintCache(info.id);
    },
    eventForLine: (message) => {
      if (message.startsWith(`📦 Syncing ${info.label} wheels from `)) {
        return { type: 'stage', stage: 'dependencies', message };
      }
      if (message.startsWith(`📦 Building pinned ${info.label} source `)) {
        return { type: 'stage', stage: 'build', message };
      }
      // Hold the actionable summary for nonzero exit instead of ending the stream
      // while the installer is still running.
      if (message.startsWith(`❌ ${info.label} dependency sync failed (exit `)) {
        installFailure = message.slice('❌ '.length);
      }
      return { type: 'log', message };
    },
    verify: async (code, isActive) => {
      // Status reads during setup may have cached a mid-install verdict.
      invalidateByovReadyCache(info.id);
      if (!isActive()) return;
      const binaryPresent = await isByovRuntimeInstalled(info.id);
      if (!isActive()) return;
      const { current, packagesReady } = binaryPresent
        ? await checkByovRuntimeReadiness(info.id, isActive)
        : { current: false, packagesReady: false };
      if (code !== 0) return { type: 'error', message: installFailure || `Installer exited with code ${code}.` };
      if (binaryPresent && packagesReady && current) {
        return { type: 'complete', message: `${info.label} ready: ${info.venvPython}` };
      }
      if (!binaryPresent) {
        return { type: 'error', message: 'Installer exited 0 but the runtime is still missing. Review the log above, then use Repair in this panel.' };
      }
      return { type: 'error', message: !current
        ? 'Installer exited 0 but the runtime is still out of date. Review the setup log above, then use Repair in this panel.'
        : `Installer exited 0 but the runtime can't import its core packages. Review the package errors above, then use Repair in this panel.` };
    },
  });
}
