import { isNonPm2App } from './constants';

/**
 * Tells which `processes:changed` frames change the status a page shows, so that
 * CPU, memory and uptime samples cause no read. One per page: it remembers the
 * last status of each app.
 *
 * Returns `(frame, apps) => boolean`. `apps` null means they are not loaded yet.
 */
export function createAppStatusFrameFilter() {
  const signatures = new Map();
  return (frame, apps) => {
    if (!Array.isArray(frame?.appIds) || !frame.appIds.length) return false;
    const { processes } = frame;
    if (processes !== null && !Array.isArray(processes)) return false;
    const appIds = new Set(frame.appIds);
    const byName = new Map(processes?.map(process => [process.name, process]));
    // A transition can land during the initial read, before we know the
    // configured names. Still deduplicate telemetry-only frames in that window.
    const candidates = apps ?? frame.appIds.map(id => ({ id, pm2ProcessNames: [...byName.keys()].sort() }));
    let changed = false;
    for (const app of candidates) {
      if (app.archived || app.lifecycle || isNonPm2App(app) || !appIds.has(app.id)) continue;
      // Match the status inputs used by /api/apps. Telemetry and processes
      // outside this app's PM2 home or configured names cannot change the page.
      const signature = JSON.stringify(processes === null ? null : (app.pm2ProcessNames ?? []).map(name => {
        const process = byName.get(name);
        return [process?.status, process?.restartEvidence?.kind === 'errored'];
      }));
      if (signatures.get(app.id) === signature) continue;
      signatures.set(app.id, signature);
      changed = true;
    }
    return changed;
  };
}
