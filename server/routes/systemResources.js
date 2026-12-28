/**
 * System Resources — explicit storage report, Spotlight indexing check and AI-assisted cleanup triage.
 *
 * The report and Spotlight check are POSTs because they perform bounded, potentially slow
 * disk or index scans. Nothing runs at boot or merely because a dashboard widget polls.
 */

import { diskReclaimSchema, duplicatePairsSchema, emptyBodySchema, spaceRecoverySchema, systemResourceTriageSchema, timeMachineExclusionsSchema, timeMachineInclusionSchema } from '../lib/systemResourcesValidation.js';
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { onClientDisconnect } from '../lib/sseDownload.js';
import { stopRun } from '../services/runner.js';
import { getSystemResourceReport, getTrackedModelInventory, triageSystemResources } from '../services/systemResources.js';
import { rectifyModelDuplicates } from '../services/modelDeduplication.js';
import { freeDiskReclaimCategory, listDiskReclaim } from '../services/spaceRecovery/diskReclaim.js';
import { peekSpaceRecovery, recoverSpace, refreshSpacePlan } from '../services/spaceRecovery/spaceRecovery.js';
import { loadConfig } from '../services/cos/cosState.js';
import { getActiveApps } from '../services/apps.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PATHS } from '../lib/paths.js';
import { checkSpotlightIndexing, harnessStateDirs } from '../lib/spotlightIndexing.js';
import { addTimeMachineExclusions, checkTimeMachineExclusions, includeInTimeMachine } from '../lib/backup/timeMachineQuickExclusions.js';
import { PROVIDER_HARNESSES } from '../lib/provider/providerHarnesses.js';

const router = Router();

router.post('/duplicates/rectify', asyncHandler(async (req, res) => {
  const { pairs, mode } = validateRequest(duplicatePairsSchema, req.body);
  res.json(await rectifyModelDuplicates(pairs, { mode }));
}));

// GET, unlike everything else here, because it performs NO scan: it reads the
// model manifest PortOS maintains at install/uninstall time. That is the whole
// point — Models → Status can show the downloaded-model inventory on arrival,
// and a scan (POST /report) becomes the explicit "re-check the disk" action.
router.get('/models/manifest', asyncHandler(async (_req, res) => {
  res.json(await getTrackedModelInventory());
}));

// The last health check's result. Reading it starts no scan.
router.get('/recovery', asyncHandler(async (_req, res) => {
  res.json(peekSpaceRecovery());
}));

router.post('/recovery/scan', asyncHandler(async (req, res) => {
  validateRequest(emptyBodySchema, req.body || {});
  await refreshSpacePlan();
  res.json(peekSpaceRecovery());
}));

router.post('/recovery', asyncHandler(async (req, res) => {
  const { ids } = validateRequest(spaceRecoverySchema, req.body);
  res.json(await recoverSpace(ids, { config: await loadConfig() }));
}));

// Bounded scans of caches and PortOS scratch data, so only when the user opens Free up space.
router.post('/reclaim/scan', asyncHandler(async (req, res) => {
  validateRequest(emptyBodySchema, req.body || {});
  res.json(await listDiskReclaim());
}));

router.post('/reclaim', asyncHandler(async (req, res) => {
  const { id } = validateRequest(diskReclaimSchema, req.body);
  res.json(await freeDiskReclaimCategory(id));
}));

router.post('/report', asyncHandler(async (req, res) => {
  validateRequest(emptyBodySchema, req.body || {});
  res.json(await getSystemResourceReport({ force: true }));
}));

// POST for the same reason as /report: it runs one mdfind query per folder, on request only.
router.post('/spotlight', asyncHandler(async (req, res) => {
  validateRequest(emptyBodySchema, req.body || {});
  const apps = await getActiveApps();
  const dirs = [
    { path: PATHS.root, label: 'PortOS' },
    { path: PATHS.data, label: 'PortOS data' },
    ...apps.filter((app) => app.repoPath).map((app) => ({ path: app.repoPath, label: app.name || app.id })),
    { path: join(homedir(), '.portos'), label: 'PortOS runtimes', kind: 'tool' },
    ...harnessStateDirs(PROVIDER_HARNESSES),
  ];
  res.json(await checkSpotlightIndexing({ dirs }));
}));

router.post('/time-machine/check', asyncHandler(async (req, res) => {
  validateRequest(emptyBodySchema, req.body || {});
  res.json(await checkTimeMachineExclusions({ installRoot: PATHS.installRoot }));
}));

router.post('/time-machine/exclusions', asyncHandler(async (req, res) => {
  const { ids } = validateRequest(timeMachineExclusionsSchema, req.body);
  res.json(await addTimeMachineExclusions(ids, { installRoot: PATHS.installRoot }));
}));

router.post('/time-machine/inclusions', asyncHandler(async (req, res) => {
  const { id } = validateRequest(timeMachineInclusionSchema, req.body);
  res.json(await includeInTimeMachine(id, { installRoot: PATHS.installRoot }));
}));

router.post('/triage', asyncHandler(async (req, res) => {
  const input = validateRequest(systemResourceTriageSchema, req.body || {});
  const activeRunIds = new Set();
  let clientGone = false;
  const stop = (runId) => stopRun(runId).catch((err) => {
    console.error(`❌ Failed to stop disconnected system-resource triage run ${runId}: ${err.message}`);
  });
  onClientDisconnect(req, res, () => {
    clientGone = true;
    for (const runId of activeRunIds) stop(runId);
  });
  const result = await triageSystemResources({
    ...input,
    onRunCreated: (runId) => {
      activeRunIds.add(runId);
      if (clientGone) stop(runId);
    },
    onRunSettled: (runId) => activeRunIds.delete(runId),
  }).catch((err) => {
    if (clientGone) return null;
    throw err;
  });
  if (!clientGone && result && !res.writableEnded && !res.destroyed) res.json(result);
}));

export default router;

export { systemResourceTriageSchema } from "../lib/systemResourcesValidation.js";
