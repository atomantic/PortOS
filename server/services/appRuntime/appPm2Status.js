/**
 * Single derivation of a PM2-managed app's overall status.
 *
 * The Apps list (`appListEnrichment.js`), the detail route (`routes/apps/crud.js`)
 * and the dashboard counts (`appProcessStatus.js`) all classify an app from the
 * same per-process PM2 statuses. They share this module so a new process state
 * (e.g. `errored`) cannot be handled in one surface and missed in another.
 */

import { listProcessesStrict } from '../pm2.js';

/**
 * Overall status from per-process PM2 statuses. A degraded (failed-read) home
 * short-circuits to `unknown` rather than collapsing to a confident
 * `not_started`. An `errored` process makes the app `error` unless a sibling
 * is still online. An empty status set (an
 * app with no PM2 process names) satisfies the vacuous `every(...)` and
 * resolves to `not_started`, NOT `unknown`.
 */
export function computeOverallStatus(statusValues, degraded) {
  if (degraded) return 'unknown';
  // PM2 can overwrite a terminal `errored` with `waiting restart` when a restart
  // delay is set; `restartEvidence` (pm2.js) still records the crash.
  // A still-online sibling keeps the app `online` so Stop/Restart stay offered:
  // `error` routes to Start, which relaunches from the ecosystem and would
  // delete the process that is still serving.
  if (statusValues.some(s => s.status === 'online')) return 'online';
  if (statusValues.some(s => s.status === 'errored' || s.restartEvidence?.kind === 'errored')) return 'error';
  if (statusValues.some(s => s.status === 'stopped')) return 'stopped';
  if (statusValues.every(s => s.status === 'not_found')) return 'not_started';
  return 'unknown';
}

/**
 * Read PM2 once per unique `pm2Home` among the given apps. `listProcessesStrict`
 * returns `null` on a failed read (vs `[]` for a successful read with no
 * processes): those homes land in `failedHomes` and get an empty map, so callers
 * report `unknown` + `degraded` instead of a confident `not_started`.
 *
 * @param {Array<object>} pm2Apps - apps that use PM2 (callers filter)
 * @param {{ timeoutMs?: number }} [options] - optional read budget per PM2 home
 * @returns {Promise<{ procMaps: Map<string|null, Map<string, object>>, failedHomes: Set<string|null> }>}
 */
export async function readPm2HomeMaps(pm2Apps, { timeoutMs } = {}) {
  const homes = [...new Set(pm2Apps.map(app => app.pm2Home || null))];
  const procMaps = new Map();
  const failedHomes = new Set();
  const readOptions = timeoutMs != null ? { timeoutMs } : null;
  const results = await Promise.all(homes.map(async (home) => [
    home,
    readOptions ? await listProcessesStrict(home, readOptions) : await listProcessesStrict(home),
  ]));
  for (const [home, processes] of results) {
    if (processes === null) {
      failedHomes.add(home);
      procMaps.set(home, new Map());
    } else {
      procMaps.set(home, new Map(processes.map(p => [p.name, p])));
    }
  }
  return { procMaps, failedHomes };
}

/**
 * Per-process status record for each of the app's PM2 process names. A failed
 * read leaves a status genuinely unknown: do not claim `not_found`, which the UI
 * reads as "registered but never launched".
 */
export function deriveProcessStatuses(app, procMap, homeFailed) {
  const statuses = {};
  for (const name of app.pm2ProcessNames || []) {
    statuses[name] = procMap.get(name)
      ?? { name, status: homeFailed ? 'unknown' : 'not_found', pm2_env: null };
  }
  return statuses;
}

/** The one overall-status derivation for a PM2-managed app. */
export function deriveOverallStatus(app, procMap, homeFailed) {
  return computeOverallStatus(Object.values(deriveProcessStatuses(app, procMap, homeFailed)), homeFailed);
}
