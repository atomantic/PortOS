/**
 * The PortOS release version this server process booted with.
 *
 * Read once, when this module is first evaluated (`server/index.js` imports it
 * statically), so a later `git pull` cannot change it: a restart watch treats a
 * new value as proof of a restart. `updateChecker.getCurrentVersion` is the
 * on-disk counterpart, for release comparison. An unreadable `package.json`
 * reads as '0.0.0', the same sentinel that function uses.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PATHS } from './paths.js';

function readBootVersion() {
  try {
    const { version } = JSON.parse(readFileSync(join(PATHS.root, 'package.json'), 'utf8'));
    return typeof version === 'string' && version ? version : '0.0.0';
  } catch (err) {
    console.error(`❌ Running version unreadable at boot: ${err.message}`);
    return '0.0.0';
  }
}

const runningVersion = readBootVersion();

export const getRunningVersion = () => runningVersion;
