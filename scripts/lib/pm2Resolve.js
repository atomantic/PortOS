/** Resolves the server-owned PM2 CLI and API for top-level scripts, before or after install. */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { PM2_PRIVACY_KEYS } from '../../server/lib/pm2Privacy.js';
export { PM2_PRIVACY_KEYS } from '../../server/lib/pm2Privacy.js';

const serverRequire = createRequire(new URL('../../server/package.json', import.meta.url));
const PM2_DIR_PATH = 'server/node_modules/pm2';
export const PM2_BIN_PATH = `${PM2_DIR_PATH}/bin/pm2`;
export const PM2_BIN = fileURLToPath(new URL(`../../${PM2_BIN_PATH}`, import.meta.url));
export const PM2_DIR = fileURLToPath(new URL(`../../${PM2_DIR_PATH}`, import.meta.url));

// PM2's daemon otherwise calls version.pm2.io daily without verifying TLS, and a
// machine's first CLI command sends an install beacon. Every script that drives
// PM2 imports this module, so the daemon it starts inherits both. A value the
// user exported wins.
for (const key of PM2_PRIVACY_KEYS) process.env[key] ??= 'true';

export async function importPm2() {
  return serverRequire('./node_modules/pm2');
}
