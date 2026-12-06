/** A caller-side hold remains if a recovery child is lost or its receipt is ambiguous. */
import { lstat, mkdir, open, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';

const PORTOS_HOLD = '.portos-managed-recovery';
const WORLDS_LEASE = '.world-root-lease';

const exists = async path => lstat(path).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

export async function hasEidoverseRecoveryHold(root) {
  return await exists(join(root, PORTOS_HOLD)) || await exists(join(root, WORLDS_LEASE));
}

export function eidoverseRecoveryHeld(message = 'Eidoverse recovery is still running or did not verify completion. Leave the save and recovery markers in place and use Resolve with agent before starting Worlds.') {
  return new ServerError(message, {
    status: 409, code: 'EIDOVERSE_WORLD_UPGRADE_REQUIRED',
  });
}

async function syncRoot(root) {
  const dir = await open(root, 'r');
  try { await dir.sync(); }
  finally { await dir.close(); }
}

export async function holdEidoverseRecovery(root) {
  const marker = join(root, PORTOS_HOLD);
  await mkdir(marker, { mode: 0o700 });
  await syncRoot(root);
  return async () => {
    if (await exists(join(root, WORLDS_LEASE))) throw eidoverseRecoveryHeld();
    await rmdir(marker);
    await syncRoot(root);
  };
}
