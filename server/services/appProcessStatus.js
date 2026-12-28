import { managedRuntimeAppNames } from '../lib/managedRuntimeApps.js';
import { getAllApps } from './apps.js';
import { isDesktopType, usesAppLifecycle, usesAppPm2 } from './appProcessTypes.js';
import { readAppLifecycleStatus } from './appRuntime/lifecycleCommands.js';
import { deriveOverallStatus, readPm2HomeMaps } from './appRuntime/appPm2Status.js';

export async function getDesktopProcessNames() {
  const apps = await getAllApps();
  const names = new Set();
  for (const app of apps) {
    if (usesAppPm2(app) && isDesktopType(app.type)) {
      for (const name of app.pm2ProcessNames || []) names.add(name);
    }
    if (!usesAppLifecycle(app) && app.nativeLaunch?.processName) names.add(app.nativeLaunch.processName);
  }
  return names;
}

// PortOS-managed PM2 daemons: core ecosystem processes plus optional local
// inference and voice servers managed directly by PortOS services.
export const PORTOS_MANAGED_DAEMONS = new Set([
  'portos-server',
  'portos-cos',
  'portos-ui',
  'portos-autofixer',
  'portos-browser',
  'portos-whisper',
  ...managedRuntimeAppNames(),
]);

const findAppForProcess = (apps, processName) => apps.find(candidate =>
  (usesAppPm2(candidate) && candidate.pm2ProcessNames?.includes(processName))
  || (!usesAppLifecycle(candidate) && candidate.nativeLaunch?.processName === processName)
);

export async function resolvePm2HomeForProcess(processName) {
  const apps = await getAllApps();
  return findAppForProcess(apps, processName)?.pm2Home || null;
}

/**
 * Resolve a PM2 process name to `{ pm2Home }` only when it belongs to a
 * registered PortOS app or PortOS's own managed daemons; returns null otherwise.
 */
export async function resolveRegisteredProcess(processName) {
  if (PORTOS_MANAGED_DAEMONS.has(processName)) {
    return { pm2Home: null };
  }
  const apps = await getAllApps();
  const app = findAppForProcess(apps, processName);
  if (!app) return null;
  return { pm2Home: app.pm2Home || null };
}

export async function annotateExpectedExit(processes) {
  const desktopNames = await getDesktopProcessNames().catch(err => {
    console.error(`❌ Could not read the app registry for process supervision: ${err.message}`);
    return new Set();
  });
  return processes.map(p => ({ ...p, expectedExit: desktopNames.has(p?.name) }));
}

export async function getAppStatuses({ timeoutMs } = {}) {
  const apps = await getAllApps({ includeArchived: false });

  const { procMaps, failedHomes } = await readPm2HomeMaps(
    apps.filter(usesAppPm2),
    timeoutMs != null ? { timeoutMs } : undefined,
  );

  return Promise.all(apps.map(async app => {
    const managed = usesAppPm2(app);
    const base = { id: app.id, name: app.name, type: app.type, repoPath: app.repoPath };
    if (usesAppLifecycle(app)) {
      const overallStatus = await readAppLifecycleStatus(app);
      return { ...base, overallStatus, managed: true, degraded: overallStatus === 'unknown' };
    }
    if (!managed) {
      return { ...base, overallStatus: 'n/a', managed: false };
    }
    const home = app.pm2Home || null;
    if (failedHomes.has(home)) {
      return { ...base, overallStatus: 'unknown', managed: true, degraded: true };
    }
    const overallStatus = deriveOverallStatus(app, procMaps.get(home) || new Map(), false);
    return { ...base, overallStatus, managed: true };
  }));
}

export async function getAppStatusSummary({ timeoutMs } = {}) {
  const statuses = await getAppStatuses(timeoutMs != null ? { timeoutMs } : undefined);
  const managed = statuses.filter(s => s.managed);
  // Only a failed read is "unavailable": a process in a transient PM2 state
  // (launching, waiting restart) is `unknown` but not degraded.
  const unknown = managed.filter(s => s.degraded).length;

  return {
    total: managed.length,
    online: managed.filter(s => s.overallStatus === 'online').length,
    stopped: managed.filter(s => s.overallStatus === 'stopped').length,
    notStarted: managed.filter(s => s.overallStatus === 'not_started').length,
    error: managed.filter(s => s.overallStatus === 'error').length,
    unknown,
    degraded: unknown > 0,
    unmanaged: statuses.length - managed.length
  };
}
