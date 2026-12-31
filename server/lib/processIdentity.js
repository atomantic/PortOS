/**
 * Process liveness and start-time probes used to tell a live owner from a recycled PID.
 *
 * `processStartedAt(pid)` / `processStartedAtAsync(pid)` return the OS-reported start time in
 * epoch ms, or `null` when it cannot be established (probe failure is never evidence of death).
 * For a valid PID, `processLiveness(pid)` returns `'dead'` only when the OS proves absence.
 * Permission and other probe failures remain live.
 */
import { promisify } from 'node:util';
import { isPidConfirmedDead, isProbeablePid } from './processLiveness.js';
import { execFile, execFileSync } from './childProcess.js';
import { withoutServerSecretsEnv } from './serverSecretEnv.js';

const PROBE_TIMEOUT_MS = 5000;
const execFileAsync = promisify(execFile);

function parseStartOutput(out) {
  const raw = out && typeof out === 'object' && 'stdout' in out ? out.stdout : out;
  if (raw == null) return null;
  const ms = Date.parse(String(raw).trim());
  return Number.isFinite(ms) ? ms : null;
}

export function processLiveness(pid, { kill = process.kill } = {}) {
  return !isProbeablePid(pid) || isPidConfirmedDead(pid, { kill }) ? 'dead' : 'alive';
}

export function processStartedAt(pid, { platform = process.platform, run = (...args) => execFileSync(...args) } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (platform === 'win32') {
      const out = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
      { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
      return parseStartOutput(out);
    }
    // `lstart` is fixed-format under LC_ALL=C and has one-second resolution; both the
    // recorded and the probed value come from this same source so they compare exactly.
    const out = run('ps', ['-o', 'lstart=', '-p', String(pid)],
      { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, env: { ...withoutServerSecretsEnv(), LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] });
    return parseStartOutput(out);
  } catch { return null; }
}

export async function processStartedAtAsync(pid, { platform = process.platform, run = (...args) => execFileAsync(...args) } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (platform === 'win32') {
      const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
      { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
      return parseStartOutput(out);
    }
    const out = await run('ps', ['-o', 'lstart=', '-p', String(pid)],
      { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, env: { ...withoutServerSecretsEnv(), LC_ALL: 'C' } });
    return parseStartOutput(out);
  } catch { return null; }
}
