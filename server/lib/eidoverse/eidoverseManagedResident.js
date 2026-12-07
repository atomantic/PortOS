/** Server-only managed credential; never put this in servable data, exports, or spawned process env. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { PATHS } from '../paths.js';

export const MANAGED_RESIDENT_BASENAME = '.portos-eidoverse-resident.json';
export const MANAGED_RESIDENT_REGISTRY = '.portos-resident.json';
export const MANAGED_RESIDENT_PATH = join(PATHS.installRoot, MANAGED_RESIDENT_BASENAME);
export const MANAGED_RESIDENT_PREFIX = 'portos-resident-1.';
export const digestResidentValue = (value) => createHash('sha256').update(value).digest('hex');
/** The Eidoverse account a managed resident id proves (the runtime's portos-resident.ts). Not a secret. */
export const managedResidentAccount = (id) => `agent:token:portos-resident/${id}`;

export function readPrivateResidentRecord(path) {
  let fd;
  try {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.size > 1024) throw new Error('Unexpected resident file');
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino
      || stat.size > 1024 || (process.platform !== 'win32' && ((stat.mode & 0o077) || stat.uid !== process.getuid?.()))) {
      throw new Error('Unexpected resident file');
    }
    const bytes = Buffer.alloc(1025);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    if (length !== stat.size) throw new Error('Unexpected resident length');
    return JSON.parse(bytes.toString('utf8', 0, length));
  } catch (error) {
    if (fd === undefined && error.code === 'ENOENT') return null;
    // JSON errors can quote bytes. Never retain or log their original messages.
    throw new Error('Could not safely read the private resident record');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function validManagedResident(record) {
  return record?.v === 1 && typeof record.world === 'string' && /^[a-z0-9_-]{1,64}$/.test(record.world)
    && typeof record.name === 'string' && /^[a-z][a-z0-9 _-]{0,31}$/i.test(record.name)
    && typeof record.id === 'string' && /^[a-f0-9]{32}$/.test(record.id)
    && typeof record.token === 'string' && /^portos-resident-1\.[a-f0-9]{64}$/.test(record.token);
}
