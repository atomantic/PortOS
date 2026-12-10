import { managedRuntimeAppNames } from '../lib/managedRuntimeApps.js';
import { getAllApps } from './apps.js';
import { isDesktopType, usesAppLifecycle, usesAppPm2 } from './appProcessTypes.js';
import { readAppLifecycleStatus } from './appRuntime/lifecycleCommands.js';
import { listProcessesStrict } from './pm2.js';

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

export async function getAppStatuses() {
  const apps = await getAllApps({ includeArchived: false });

  const homeGroups = new Map();
  for (const app of apps) {
    if (!usesAppPm2(app)) continue;
    const home = app.pm2Home || null;
    if (!homeGroups.has(home)) homeGroups.set(home, true);
  }

  const procMaps = new Map();
  const failedHomes = new Set();
  for (const home of homeGroups.keys()) {
    const procs = await listProcessesStrict(home);
    if (procs === null) {
      failedHomes.add(home);
      procMaps.set(home, new Map());
    } else {
      procMaps.set(home, new Map(procs.map(p => [p.name, p])));
    }
  }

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
    const procMap = procMaps.get(home) || new Map();
    const names = app.pm2ProcessNames || [];
    let overallStatus = 'not_started';
    if (names.length > 0) {
      const statuses = names.map(n => procMap.get(n)?.status || 'not_found');
      if (statuses.some(s => s === 'online')) overallStatus = 'online';
      else if (statuses.some(s => s === 'stopped')) overallStatus = 'stopped';
      else overallStatus = 'not_started';
    }
    return { ...base, overallStatus, managed: true };
  }));
}

export async function getAppStatusSummary() {
  const statuses = await getAppStatuses();
  const managed = statuses.filter(s => s.managed);
  const unknown = managed.filter(s => s.overallStatus === 'unknown').length;

  return {
    total: managed.length,
    online: managed.filter(s => s.overallStatus === 'online').length,
    stopped: managed.filter(s => s.overallStatus === 'stopped').length,
    notStarted: managed.filter(s => s.overallStatus === 'not_started').length,
    unknown,
    degraded: unknown > 0,
    unmanaged: statuses.length - managed.length
  };
}
