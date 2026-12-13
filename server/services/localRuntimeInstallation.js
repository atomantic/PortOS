/** Offline installation checks shared by provider readiness and one-click setup. */

import { LOCAL_RUNTIMES } from '../lib/localProviderRuntime.js';
import { resolveMtplxBinary } from '../lib/mtplxRuntime.js';
import { findCommandOnPath } from '../lib/processEnv.js';
import { isAppInstalled as isLmStudioAppInstalled, resolveLmsBinary } from './lmStudioManager.js';

const detectors = {
  mtplx: ({ findCommand }) => findCommand('mtplx', resolveMtplxBinary),
  slotstream: ({ findCommand }) => findCommand('slotstream', async () => (await import('./slotstreamServerManager.js')).resolveSlotstreamBinary()),
  splash: async ({ strict }) => (await import('./splashManagedRuntime.js')).readInstalledSplashVersion({ strict }),
  mkserve: async () => (await import('./mkserveRuntimeInstall.js')).readMkserveInstall(),
  omlx: async () => (await import('./omlxManagedRuntime.js')).readInstalledOmlxVersion(),
};

/** Returns the source of the install evidence, or null if none was found. */
export async function detectRuntimeInstallation(kind, {
  strict = false,
  findCommand = (command, resolve = () => findCommandOnPath(command)) => resolve(),
  isAppInstalled = isLmStudioAppInstalled,
} = {}) {
  if (Object.hasOwn(detectors, kind)) {
    // An unrelated CLI on PATH cannot start the fixed Splash, mkserve, or oMLX bundles.
    return await detectors[kind]({ findCommand, strict }) ? 'managed' : null;
  }
  const command = LOCAL_RUNTIMES[kind]?.command;
  if (kind === 'lmstudio') {
    if (findCommand(command, resolveLmsBinary)) return 'path';
    return isAppInstalled() ? 'app' : null;
  }
  if (kind === 'llama') {
    // Also checks WinGet's portable locations, matching llamaServerLifecycle.js.
    const { resolveLlamaServerBinary } = await import('./llamaServerInstall.js');
    return findCommand(command, resolveLlamaServerBinary) ? 'path' : null;
  }
  if (command && findCommand(command)) return 'path';
  return null;
}
