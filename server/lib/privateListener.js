/** Verify the socket belongs to the selected PM2 process tree, not another app
 * occupying its recorded port.
 *
 * Missing platform evidence is not verification. */
import { promisify } from 'node:util';
import { execFile } from './childProcess.js';
import { snapshotMaintenanceProcesses } from './processSnapshot.js';
import { withoutServerSecretsEnv } from './serverSecretEnv.js';

const run = promisify(execFile);

export function parsePrivateListeners(output, port, platform) {
  if (platform === 'win32') {
    return output.split(/\r?\n/).map(line => line.trim().split(/\s+/))
      .filter(parts => parts[0] === 'TCP' && parts[3] === 'LISTENING' && parts[1].endsWith(':' + port))
      .map(parts => ({ host: parts[1].slice(0, -String(port).length - 1), pid: Number(parts[4]) }));
  }
  let pid = null;
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
    if (line.startsWith('n') && line.endsWith(':' + port)) rows.push({ host: line.slice(1, -String(port).length - 1), pid });
  }
  return rows;
}

export function matchesPrivateListener(rows, processes, rootPid, host) {
  if (!Number.isSafeInteger(rootPid) || rootPid < 1 || !processes.some(p => p.pid === rootPid)) return false;
  const descendants = new Set([rootPid]);
  for (let i = 0; i < processes.length; i++) {
    const size = descendants.size;
    for (const p of processes) if (descendants.has(p.ppid)) descendants.add(p.pid);
    if (descendants.size === size) break;
  }
  // Do not certify a wildcard, public address, or unrelated listener on the
  // claimed port. Loopback can coexist with the exact private listener.
  return rows.some(row => row.host === host) && rows.every(row =>
    descendants.has(row.pid) && [host, '127.0.0.1', '[::1]'].includes(row.host));
}

export async function verifyPrivateListener({ host, port, pid }, {
  platform = process.platform, command = run, snapshot = snapshotMaintenanceProcesses,
} = {}) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return false;
  const args = platform === 'win32'
    ? ['netstat.exe', ['-ano', '-p', 'tcp']]
    : ['lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-Fpn']];
  try {
    const [{ stdout }, processes] = await Promise.all([
      command(...args, { timeout: 4000, maxBuffer: 1024 * 1024, env: withoutServerSecretsEnv() }),
      snapshot(),
    ]);
    return matchesPrivateListener(parsePrivateListeners(stdout, port, platform), processes, pid, host);
  } catch { return false; }
}
