/**
 * The one file restore that waits for PortOS to start, and the result of the last one (#25782).
 *
 * The backup route writes the request after its checks. `services/backup/bootRestore.js` runs it before
 * any store loads its file, writes the result and removes the request.
 *
 * Storage: `file-primary` (`data/backup-restore/`) — machine-local, owner-only, never federated, never
 * backed up and never restored: a request copied from another machine or an older snapshot would replace
 * this install's files without the user asking.
 */
import { lstat, readFile, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from '../schema/index.js';
import { atomicWrite, PATHS } from '../fileUtils.js';
import { processLiveness, processStartedAt } from '../processIdentity.js';
import { isSafeSnapshotSource, isSafeSubdirFilter } from '../sharedSchemas.js';

const REQUEST_FILE = 'request.json';
const RESULT_FILE = 'result.json';
const filePath = name => join(PATHS.data, 'backup-restore', name);

const requestSchema = z.object({
  version: z.literal(1),
  id: z.string().uuid(),
  requestedAt: z.string().datetime(),
  destPath: z.string().min(1).refine(isAbsolute),
  snapshotId: z.string().min(1).max(255),
  source: z.string().refine(isSafeSnapshotSource).nullable(),
  subdirFilter: z.string().refine(isSafeSubdirFilter).nullable(),
  adoptIdentity: z.boolean(),
  // The manifest the user's checks ran against, null for a snapshot without one.
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  // Starts that began this restore. A start that is killed never lowers it.
  attempts: z.number().int().nonnegative(),
  // The PortOS process that saved this: the one that staged it, then each start that copies.
  pid: z.number().int().positive(),
  processStartedAt: z.number().nullable(),
}).strict();

const resultSchema = z.object({
  version: z.literal(1),
  id: z.string().uuid(),
  outcome: z.enum(['completed', 'failed']),
  finishedAt: z.string().datetime(),
}).passthrough();

async function readRecord(name, schema) {
  const path = filePath(name);
  const info = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isFile()) throw new Error(`${name} is not a regular file`);
  return schema.parse(JSON.parse(await readFile(path, 'utf8')));
}

const writeRecord = (name, record) => atomicWrite(filePath(name), record, { mode: 0o600, dirMode: 0o700 });

/** The waiting request, or null. Throws when a request exists but cannot be read or trusted. */
export const readRestoreRequest = () => readRecord(REQUEST_FILE, requestSchema);
export const writeRestoreRequest = request => writeRecord(REQUEST_FILE, requestSchema.parse({
  ...request, pid: process.pid, processStartedAt: processStartedAt(process.pid),
}));

/** Whether the process that saved the request still runs. A start time that cannot be read proves nothing. */
export const requestOwnerRuns = ({ pid, processStartedAt: startedAt }) => pid !== process.pid && startedAt !== null
  && processLiveness(pid) === 'alive' && processStartedAt(pid) === startedAt;
export const removeRestoreRequest = () => rm(filePath(REQUEST_FILE), { recursive: true, force: true });

export const hasRestoreRequest = () => lstat(filePath(REQUEST_FILE)).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

// A full disk is one reason a restore fails, and then the result cannot be saved
// either. The process that ran the restore also serves the Backup page.
let unsavedResult = null;

export async function writeRestoreResult(result) {
  unsavedResult = result;
  await writeRecord(RESULT_FILE, result);
  unsavedResult = null;
}

/** The result of the last restore until the user dismisses it, or null. */
export const readRestoreResult = async () => unsavedResult ?? readRecord(RESULT_FILE, resultSchema).catch(() => null);

export async function removeRestoreResult() {
  unsavedResult = null;
  await rm(filePath(RESULT_FILE), { recursive: true, force: true });
}
