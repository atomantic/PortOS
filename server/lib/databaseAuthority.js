/**
 * `createDatabaseAuthority(dataDir?)` durably records which backend a verified cutover released
 * admission to and which it retired.
 *
 * `assertDatabasePoolAuthority(pool)` refuses a process whose pool still names the retired source
 * (enforced at boot and on every pooled operation).
 */

import { lstatSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { lstat, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from './schema/index.js';
import { PATHS } from './paths.js';
import { assertNotRealDataWrite } from './testDataIsolation.js';
import { syncDirectorySync, writeDurableExclusiveSync } from './fileDurability.js';

// Same shape as the maintenance journal's endpoint identity (kept local so the
// journal can depend on this module without a cycle).
const endpointSchema = z.object({
  mode: z.enum(['native', 'docker']),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  database: z.string().min(1).max(63),
  user: z.string().min(1).max(63),
}).strict();

const authoritySchema = z.object({
  version: z.literal(1),
  operationId: z.string().uuid(),
  releasedAt: z.string().datetime(),
  source: endpointSchema,
  target: endpointSchema,
}).strict();

const normalizedHost = host => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(String(host).toLowerCase())
  ? 'loopback' : String(host).toLowerCase();
const sameEndpoint = (pool, endpoint) => normalizedHost(pool.host) === normalizedHost(endpoint.host)
  && Number(pool.port) === endpoint.port && pool.database === endpoint.database && pool.user === endpoint.user;

const staleBackendError = () => Object.assign(
  new Error('This process is connected to the database backend a completed cutover retired. Restart it with the saved configuration; see docs/STORAGE.md#moving-between-docker-and-native.'),
  { status: 503, code: 'DATABASE_RETIRED_BACKEND' },
);
const unreadableError = () => Object.assign(
  new Error('The database authority record is unreadable. Inspect data/database-authority.json; see docs/STORAGE.md#cutover-recovery.'),
  { status: 503, code: 'DATABASE_MAINTENANCE' },
);

const STAT_NO_THROW = Object.freeze({ throwIfNoEntry: false });

/**
 * The backend a verified cutover released admission to, and the one it
 * retired. After release the retired source still holds a complete (now
 * stale) copy, so a process whose pool still names it — a PM2 app restarted
 * with a cached environment, a shell with an old PGPORT — must never write
 * there. Absent means no cutover has completed on this install.
 */
export function createDatabaseAuthority(dataDir = PATHS.data) {
  const recordPath = join(dataDir, 'database-authority.json');
  let cache = { key: null, value: null };

  const read = () => {
    let stat;
    try {
      stat = statSync(recordPath, STAT_NO_THROW);
      if (!stat) {
        // statSync(..., { throwIfNoEntry: false }) returns undefined on ENOTDIR as
        // well as ENOENT; confirm absence with lstatSync (which throws ENOTDIR for
        // non-directory parents) and re-stat throwing if an entry (e.g. symlink) exists.
        if (!lstatSync(recordPath, STAT_NO_THROW)) return null;
        stat = statSync(recordPath);
      }
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw unreadableError();
    }
    // Re-parse only when the file changes; the check runs on every pooled query.
    const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (cache.key === key) return cache.value;
    let value;
    try {
      if (!lstatSync(recordPath).isFile()) throw unreadableError();
      value = authoritySchema.parse(JSON.parse(readFileSync(recordPath, 'utf8')));
    } catch {
      throw unreadableError();
    }
    cache = { key, value };
    return value;
  };

  const readAsync = async () => {
    let fileStat;
    try { fileStat = await stat(recordPath); } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw unreadableError();
    }
    // Re-parse only when the file changes; the check runs on every pooled query.
    const key = `${fileStat.ino}:${fileStat.size}:${fileStat.mtimeMs}`;
    if (cache.key === key) return cache.value;
    let value;
    try {
      if (!(await lstat(recordPath)).isFile()) throw unreadableError();
      value = authoritySchema.parse(JSON.parse(await readFile(recordPath, 'utf8')));
    } catch {
      throw unreadableError();
    }
    cache = { key, value };
    return value;
  };

  // Durable replace: a later cutover (e.g. back again) supersedes the record.
  const record = ({ operationId, source, target }) => {
    assertNotRealDataWrite(recordPath, 'database authority record');
    const value = authoritySchema.parse({ version: 1, operationId, releasedAt: new Date().toISOString(), source, target });
    const existing = read();
    if (existing?.operationId === operationId) return existing;
    mkdirSync(dataDir, { recursive: true });
    const pending = join(dataDir, `database-authority-${randomUUID()}.pending`);
    writeDurableExclusiveSync(pending, value);
    renameSync(pending, recordPath);
    syncDirectorySync(dataDir);
    return read();
  };

  // A pool naming the retired source (and not the released target) is stale.
  const assertPool = (pool) => {
    const authority = read();
    if (authority && sameEndpoint(pool, authority.source) && !sameEndpoint(pool, authority.target)) throw staleBackendError();
    return authority;
  };

  const assertPoolAsync = async (pool) => {
    const authority = await readAsync();
    if (authority && sameEndpoint(pool, authority.source) && !sameEndpoint(pool, authority.target)) throw staleBackendError();
    return authority;
  };

  return { read, readAsync, record, assertPool, assertPoolAsync, sameEndpoint };
}

const authority = createDatabaseAuthority();
export const assertDatabasePoolAuthority = authority.assertPool;
export const assertDatabasePoolAuthorityAsync = authority.assertPoolAsync;
