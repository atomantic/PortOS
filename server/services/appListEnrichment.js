/**
 * App-list PM2 status enrichment.
 *
 * Owns the orchestration that turns the raw `apps.json` records into the
 * PM2-status-enriched list the `GET /api/apps` route responds with: one PM2
 * read per unique `pm2Home`, absent-vs-empty (`unknown` vs `not_started`)
 * status classification, ecosystem-config process backfill, and port
 * derivation. The route just fetches the apps and responds — this module is
 * the single home for the enrichment logic.
 *
 * The port derivation helpers (`deriveAppPorts`, and `deriveUiPort` re-exported
 * from `lib/ecosystemProcessPorts.js`) live here too, with `computeOverallStatus`
 * re-exported from `appRuntime/appPm2Status.js`, and are re-exported from
 * `routes/apps/shared.js` so the detail (`GET /:id`) and lifecycle routes keep
 * a single shared implementation without importing a service from a route.
 */

import { readAppLifecycleStatus } from './appRuntime/lifecycleCommands.js';
import { usesAppLifecycle, usesAppPm2 } from './appProcessTypes.js';
import { parseEcosystemFromPath } from './streamingDetect.js';
import { computeOverallStatus, readPm2HomeMaps, deriveProcessStatuses } from './appRuntime/appPm2Status.js';
import { hasDeployScript } from './appDeployer.js';
import { checkScripts } from './xcodeScripts.js';
import { pathExists } from '../lib/fileUtils.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { attributeProcessPorts, deriveUiPort } from '../lib/ecosystemProcessPorts.js';

// The served-by-API derivation itself lives in the pure lib leaf beside the
// port-attribution rules (its two halves are one decision); re-exported here so
// routes/apps/shared.js and every existing deep import keep resolving it.
export { deriveUiPort, computeOverallStatus };

/**
 * Derive uiPort/apiPort/devUiPort from an app's process list when not
 * explicitly set on the app record. Shared by the list and detail endpoints so
 * the two never diverge. Returns the resolved trio (uiPort passed through
 * deriveUiPort for the served-by-API case).
 */
export function deriveAppPorts(app, processes) {
  let { uiPort, apiPort, devUiPort } = app;
  const procs = processes || [];
  // Attribute each label to a process that belongs to THIS app (#7357) — the
  // same rule the write-back path uses, so a displayed port and a rewritten port
  // can never disagree about whose it is. A sibling surface's `ports.ui` (e.g.
  // `portos-autofixer-ui` in PortOS's own config) is not the app's UI port.
  const { ports } = attributeProcessPorts(procs, app);
  if (!uiPort) uiPort = ports.ui;
  if (!apiPort) apiPort = ports.api;
  if (!devUiPort) devUiPort = ports.devUi;
  uiPort = deriveUiPort(uiPort, apiPort, devUiPort);
  return { uiPort, apiPort, devUiPort };
}

// Interactive list endpoints bound PM2 status reads so a hung daemon degrades
// to `unknown` within seconds instead of stalling the page for 15s.
export const INTERACTIVE_PM2_READ_TIMEOUT_MS = 3_500;
const APP_ENRICHMENT_CONCURRENCY = 16;

async function readAppScripts(app, includeScripts) {
  if (!includeScripts) return {};
  const [deployScript, xcodeScripts] = await Promise.all([
    hasDeployScript(app),
    checkScripts(app),
  ]);
  return { hasDeployScript: deployScript, xcodeScripts };
}

async function resolveAppProcesses(app) {
  if (app.processes && app.processes.length > 0) return app.processes;
  if (!(await pathExists(app.repoPath))) return app.processes;
  const parsed = await parseEcosystemFromPath(app.repoPath).catch(() => ({ processes: [] }));
  return parsed.processes;
}

async function enrichAppStaticMetadata(app) {
  if (usesAppLifecycle(app)) {
    const scriptFields = await readAppScripts(app, true);
    return {
      ...app,
      ...deriveAppPorts(app, []),
      ...scriptFields,
    };
  }
  if (!usesAppPm2(app)) {
    const scriptFields = await readAppScripts(app, true);
    return {
      ...app,
      pm2Status: {},
      overallStatus: 'n/a',
      ...scriptFields,
    };
  }

  const [processes, scriptFields] = await Promise.all([
    resolveAppProcesses(app),
    readAppScripts(app, true),
  ]);
  const { uiPort, apiPort, devUiPort } = deriveAppPorts(app, processes);

  return {
    ...app,
    processes,
    uiPort,
    devUiPort,
    apiPort,
    ...scriptFields,
  };
}

/**
 * Enrich a list of app records with static metadata (backfilled processes,
 * derived ports, deploy/Xcode script flags) without waiting on live PM2 or
 * lifecycle RPC calls. Non-PM2 apps still receive `overallStatus: 'n/a'`;
 * PM2 and lifecycle apps omit `overallStatus` so the client can render cards
 * immediately and hydrate live status via `GET /api/apps/status`.
 */
export async function enrichAppsMetadata(apps) {
  return mapWithConcurrency(apps, APP_ENRICHMENT_CONCURRENCY, enrichAppStaticMetadata);
}

/**
 * Enrich a list of app records with live PM2 status, backfilled processes, and
 * derived ports. Reads PM2 once per unique `pm2Home`.
 *
 * `listProcessesStrict` returns `null` on a failed read (vs `[]` for a
 * successful read with no processes) — those homes are tracked so their apps
 * report `unknown` (status unavailable) + `degraded: true` instead of
 * `not_started` (confidently not running). See `getAppStatuses()` in
 * `appProcessStatus.js` for the same absent-vs-empty distinction.
 *
 * @param {Array<object>} apps - raw app records (e.g. from `getAllApps()`)
 * @param {{ timeoutMs?: number, includeScripts?: boolean }} [options] - optional PM2 read timeout budget and script-probe toggle
 * @returns {Promise<Array<object>>} PM2-status-enriched app records
 */
export async function enrichAppsWithPm2Status(apps, { timeoutMs, includeScripts = true } = {}) {
  const { procMaps: pm2Maps, failedHomes } = await readPm2HomeMaps(apps.filter(usesAppPm2), { timeoutMs });

  return mapWithConcurrency(apps, APP_ENRICHMENT_CONCURRENCY, async (app) => {
    if (usesAppLifecycle(app)) {
      const [overallStatus, scriptFields] = await Promise.all([
        readAppLifecycleStatus(app),
        readAppScripts(app, includeScripts),
      ]);
      return {
        ...app, ...deriveAppPorts(app, []), pm2Status: {}, overallStatus,
        degraded: overallStatus === 'unknown', ...scriptFields,
      };
    }
    // Non-PM2 apps skip PM2 enrichment entirely.
    if (!usesAppPm2(app)) {
      const scriptFields = await readAppScripts(app, includeScripts);
      return { ...app, pm2Status: {}, overallStatus: 'n/a', ...scriptFields };
    }

    const pm2Home = app.pm2Home || null;
    const pm2Map = pm2Maps.get(pm2Home) || new Map();
    const homeFailed = failedHomes.has(pm2Home);

    const statuses = deriveProcessStatuses(app, pm2Map, homeFailed);
    // A failed PM2 home short-circuits to `unknown` with a `degraded` flag
    // rather than collapsing to `not_started`.
    const overallStatus = computeOverallStatus(Object.values(statuses), homeFailed);

    // Auto-populate processes from ecosystem config if not already set.
    const [processes, scriptFields] = await Promise.all([
      resolveAppProcesses(app),
      readAppScripts(app, includeScripts),
    ]);

    // Auto-derive uiPort/apiPort/devUiPort from processes when not explicitly set.
    const { uiPort, apiPort, devUiPort } = deriveAppPorts(app, processes);

    return {
      ...app,
      processes,
      uiPort,
      devUiPort,
      apiPort,
      pm2Status: statuses,
      overallStatus,
      degraded: homeFailed,
      ...scriptFields,
    };
  });
}
