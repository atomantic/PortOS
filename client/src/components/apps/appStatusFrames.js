import { isNonPm2App } from './constants';

// The status inputs of /api/apps, from its answer (`app.pm2Status`) or from a frame.
const statusKey = (app, failed, statusOf) => JSON.stringify(failed ? null : (app.pm2ProcessNames ?? []).map(name => {
  const process = statusOf(name);
  return [process?.status ?? 'not_found', process?.restartEvidence?.kind === 'errored'];
}));

/**
 * Tells which `processes:changed` frames change the status a page shows, so that
 * CPU, memory and uptime samples cause no read. One per page: it remembers the
 * last frame of each app and what the page showed then.
 *
 * Returns `(frame, apps) => boolean`. `apps` null means they are not loaded yet.
 */
export function createAppStatusFrameFilter() {
  const seen = new Map();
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
      const live = statusKey(app, processes === null, name => byName.get(name));
      const shown = app.pm2Status ? statusKey(app, app.degraded, name => app.pm2Status[name]) : null;
      const last = seen.get(app.id);
      seen.set(app.id, { live, shown });
      // The first frame after a read mostly repeats it. A read can also catch a process halfway through a restart that no frame reported, so a new answer that differs from the frame is read again, once.
      const news = shown === null || last?.shown === shown ? last?.live !== live : live !== shown;
      if (news) changed = true;
    }
    return changed;
  };
}
