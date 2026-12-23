/**
 * The key each local model server PortOS launched is running with, one owner-only file per server.
 *
 * A file exists from the moment PortOS launches a keyed server until PortOS stops it, so a missing file
 * means "send nothing": a server still running under an older launch line, or one the user started.
 * The files sit under `data/cache/`, which backups exclude and peer sync never reads.
 */

import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from './fileCore.js';
import { PATHS } from './paths.js';

const keyFile = (server) => join(PATHS.data, 'cache', 'local-server-keys', server);

export const publishLocalServerKey = (server, key) => atomicWrite(keyFile(server), key, { mode: 0o600, dirMode: 0o700 });

export const clearLocalServerKey = (server) => rm(keyFile(server), { force: true });

/** `''` when PortOS holds no key for `server`. Synchronous because spawn environments are composed synchronously. */
export function readLocalServerKey(server) {
  try {
    return readFileSync(keyFile(server), 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') console.log(`⚠️ Could not read the ${server} server key (${error.code})`);
    return '';
  }
}
