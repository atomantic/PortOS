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

function descendantPids(processes, rootPid) {
  if (!Number.isSafeInteger(rootPid) || rootPid < 1 || !processes.some(p => p.pid === rootPid)) return new Set();
  const descendants = new Set([rootPid]);
  for (let i = 0; i < processes.length; i++) {
    const size = descendants.size;
    for (const p of processes) if (descendants.has(p.ppid)) descendants.add(p.pid);
    if (descendants.size === size) break;
  }
  return descendants;
}

export function matchesPrivateListener(rows, processes, rootPid, host) {
  const descendants = descendantPids(processes, rootPid);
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


function parseOwnedSockets(output, platform) {
  const socket = (endpoint, pid) => {
    const match = /^(.*):(\d+)$/.exec(endpoint);
    return match ? { host: match[1], port: Number(match[2]), pid } : null;
  };
  if (platform === 'win32') return output.split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(parts => parts[0] === 'TCP' && parts[3] === 'LISTENING')
    .map(parts => socket(parts[1], Number(parts[4]))).filter(Boolean);
  let pid = null;
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
    if (line.startsWith('n')) {
      const row = socket(line.slice(1), pid);
      if (row) rows.push(row);
    }
  }
  return rows;
}

/** Validate every TCP listener belonging to the private runtime process tree.
 * Extra loopback-only listeners are permitted; any other exposed bind is not. */
export async function inspectOwnedPrivateListeners({ host, port, pid }, {
  platform = process.platform, command = run, snapshot = snapshotMaintenanceProcesses,
} = {}) {
  try {
    const tree = descendantPids(await snapshot(), pid);
    if (!tree.size || tree.size > 1024) return 'unavailable';
    const args = platform === 'win32'
      ? ['netstat.exe', ['-ano', '-p', 'tcp']]
      : ['lsof', ['-nP', '-a', '-p', [...tree].join(','), '-iTCP', '-sTCP:LISTEN', '-Fpn']];
    let output;
    try { ({ stdout: output } = await command(...args, { timeout: 4000, maxBuffer: 1024 * 1024, env: withoutServerSecretsEnv() })); }
    catch (error) {
      if (platform !== 'win32' && error.code === 1 && !String(error.stdout || '').trim() && !String(error.stderr || '').trim()) return 'pending';
      return 'unavailable';
    }
    const rows = parseOwnedSockets(output, platform).filter(row => tree.has(row.pid));
    if (rows.some(row => !['127.0.0.1', '[::1]'].includes(row.host) && (row.host !== host || row.port !== port))) return 'unsafe';
    return rows.some(row => row.host === host && row.port === port) ? 'ready' : 'pending';
  } catch { return 'unavailable'; }
}

/** Check that the former private address/port is no longer listening before
 * clearing its durable revoked policy. Unknown inventory is not cleanup. */
export async function privateListenerAbsent({ host, port }, { platform = process.platform, command = run } = {}) {
  if (!host || !Number.isSafeInteger(port) || port < 1 || port > 65535) return false;
  const args = platform === 'win32'
    ? ['netstat.exe', ['-ano', '-p', 'tcp']]
    : ['lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-Fpn']];
  try {
    const { stdout } = await command(...args, { timeout: 4000, maxBuffer: 1024 * 1024, env: withoutServerSecretsEnv() });
    const rows = parsePrivateListeners(stdout, port, platform);
    if (platform !== 'win32' && String(stdout || '').trim() && !rows.length) return false;
    return !rows.some(row => !['127.0.0.1', '[::1]'].includes(row.host));
  } catch (error) {
    return platform !== 'win32' && error.code === 1 && !String(error.stdout || '').trim() && !String(error.stderr || '').trim();
  }
}
