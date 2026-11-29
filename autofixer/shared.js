// Shared PM2 and data access for the monitor and dashboard.
import { spawn } from 'child_process';
import { waitForChild, COMMAND_TIMEOUT_MS } from './childProcess.js';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { parsePm2JlistStdout } from '../server/lib/pm2Jlist.js';
import { PM2_BIN } from '../scripts/lib/pm2Resolve.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// The server workspace owns the only PM2 install; the repo root declares no
// dependencies, so resolving `pm2` from autofixer/ fails on a fresh install.
// Spawning its JS entry point also avoids pm2.cmd's visible CMD windows on Windows.
export { PM2_BIN };

/** Execute a PM2 CLI command via node (bypasses pm2.cmd) */
export async function execPm2(pm2Args, { timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  // A missing server install or a dangling worktree link leaves no entry point;
  // fail with one line instead of spawning node on a missing file.
  if (!existsSync(PM2_BIN)) {
    throw new Error(`PM2 binary not found — run "npm run install:all" in the repo root`);
  }
  const child = spawn(process.execPath, [PM2_BIN, ...pm2Args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const result = await waitForChild(child, { timeoutMs });
  if (result.timedOut) {
    throw Object.assign(new Error(`pm2 ${pm2Args.join(' ')} timed out after ${timeoutMs / 1000}s; CLI cleanup ${result.cleanupConfirmed ? 'confirmed' : 'unconfirmed'}, daemon outcome unknown`), {
      code: 'PM2_TIMEOUT', timedOut: true, cleanupConfirmed: result.cleanupConfirmed, outcome: 'unknown',
    });
  }
  if (result.error) throw result.error;
  if (result.code !== 0) throw new Error(result.stderr || `pm2 exited with code ${result.code}`);
  return { stdout: result.stdout, stderr: result.stderr };
}

/**
 * Strict PM2 process list: the one non-test reader both `server.js` and
 * `ui.js` share, so a failed read never masquerades as zero processes.
 *
 * `null` = the read FAILED (spawn/exit failure, or stdout with no real array
 * literal — see `parsePm2JlistStdout`); an array (incl. `[]`) = a successful
 * read. Callers must not collapse `null` into `[]`: the repair daemon skips
 * its cycle instead of reporting "no PM2 processes found", and the dashboard
 * API answers 503 instead of an empty list (issue #8164).
 *
 * @returns {Promise<Array|null>}
 */
export async function listProcessesStrict() {
  const { stdout } = await execPm2(['jlist']).catch(() => ({ stdout: '' }));
  return parsePm2JlistStdout(stdout);
}

// Paths. Resolved from THIS module's location (both consumers are siblings in
// `autofixer/`), so every process agrees on one `data/` directory.
export const DATA_DIR = join(__dirname, '../data');
export const APPS_FILE = join(DATA_DIR, 'apps.json');
export const AUTOFIXER_DIR = join(DATA_DIR, 'autofixer');
export const INDEX_FILE = join(AUTOFIXER_DIR, 'index.json');

export async function loadApps() {
  try {
    const parsed = JSON.parse(await readFile(APPS_FILE, 'utf8'));
    return Object.entries(parsed.apps || {}).map(([id, app]) => ({ id, ...app }));
  } catch (error) {
    // A not-yet-created registry remains a valid empty installation.
    if (error.code === 'ENOENT') return [];
    // File paths, parser excerpts and read errors may contain private data.
    throw Object.assign(new Error('App registry unavailable'), { code: 'APPS_UNAVAILABLE' });
  }
}
