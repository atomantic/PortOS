// Probe configured notes and backup folders and cache only their type and access status.

import { opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { awaitWithAbort, withAbortTimeout } from '../lib/abortTimeout.js';
import { BACKUP_SNAPSHOTS_DIR } from '../lib/backupConfig.js';
import { folderAccessEvents } from '../lib/fullDiskAccess.js';
import { getVaults } from './obsidian.js';
import { noteReadinessChanged } from './readinessSignal.js';
import { getSettingsWithStatus } from './settings.js';

const PROBE_TIMEOUT_MS = 2_000;
const CACHE_TTL_MS = 5 * 60_000;
let cached = [];
let expiresAt = 0;
let inFlight;
let queuedRefresh;

async function openAndClose(path) {
  const directory = await opendir(path);
  await directory.close();
  return 'ok';
}

async function probeFolder(path) {
  try {
    // opendir has no AbortSignal. The operation still closes the handle if
    // opening finishes after the caller's wait expires.
    return await withAbortTimeout(PROBE_TIMEOUT_MS, signal => awaitWithAbort(openAndClose(path), signal));
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing';
    if (error?.code === 'EPERM' || error?.code === 'EACCES') return 'denied';
    return 'unknown';
  }
}

async function probeVaults() {
  const vaults = await getVaults();
  return Promise.all(vaults.map(async ({ path }) => ({ type: 'vault', status: await probeFolder(path) })));
}

async function probeBackup() {
  const { settings, corrupt } = await getSettingsWithStatus();
  if (corrupt) return [{ type: 'backup', status: 'unknown' }];
  const destPath = settings?.backup?.destPath;
  return destPath ? [{ type: 'backup', status: await probeFolder(join(destPath, BACKUP_SNAPSHOTS_DIR)) }] : [];
}

function probeConfiguredFolders() {
  inFlight = Promise.all([
    probeVaults().catch(() => [{ type: 'vault', status: 'unknown' }]),
    probeBackup().catch(() => [{ type: 'backup', status: 'unknown' }]),
  ]).then(results => {
    cached = results.flat();
    expiresAt = Date.now() + CACHE_TTL_MS;
    return cached;
  }).finally(() => { inFlight = undefined; });
  return inFlight;
}

export async function getFolderAccessHealth() {
  return queuedRefresh ?? inFlight ?? (Date.now() < expiresAt ? cached : probeConfiguredFolders());
}

function probeAndNotify() {
  return probeConfiguredFolders().then(results => {
    noteReadinessChanged('health');
    return results;
  });
}

export function refreshFolderAccessHealth() {
  if (queuedRefresh) return queuedRefresh;
  if (!inFlight) return probeAndNotify();

  // The active probe may already have sampled the affected folder. Coalesce
  // forced requests until the follow-up actually starts.
  queuedRefresh = inFlight.then(() => {
    queuedRefresh = undefined;
    return probeAndNotify();
  });
  return queuedRefresh;
}

folderAccessEvents.on('denied', () => { void refreshFolderAccessHealth(); });
