/** Parse and read native host-wide file-table pressure without enumerating open files. */
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { execFile } from './childProcess.js';

const exec = promisify(execFile);
export const FILE_DESCRIPTOR_THRESHOLDS = Object.freeze({ warn: 75, critical: 90 });
const MAX_COUNTER = 18446744073709551615n;

function counter(raw) {
  if (typeof raw !== 'string' || !/^\d{1,20}$/.test(raw)) throw new Error('Invalid file-table counter');
  const value = BigInt(raw);
  if (value > MAX_COUNTER) throw new Error('Invalid file-table counter');
  return value;
}

function pressure(used, limit) {
  if (limit <= 0n || used < 0n) throw new Error('Invalid file-table capacity');
  const { warn, critical } = FILE_DESCRIPTOR_THRESHOLDS;
  const severity = used * 100n >= limit * BigInt(critical) ? 'critical'
    : used * 100n >= limit * BigInt(warn) ? 'warning' : 'normal';
  // The kernel may expose LONG_MAX as the Linux limit, above JS integer
  // precision. Preserve exact decimal counters on the wire; ratio display is
  // approximate, but comparisons above use the exact counters.
  return { status: 'ok', used: used.toString(), limit: limit.toString(), usagePercent: Number(used) / Number(limit) * 100, severity, reason: null };
}

/** kern.num_files counts allocated fileglob objects; kern.maxfiles is the system limit. */
export function parseDarwinFileTable(text) {
  const fields = text.trim().split(/\s+/);
  if (fields.length !== 2) throw new Error('Invalid sysctl file-table output');
  return pressure(counter(fields[0]), counter(fields[1]));
}

/** file-nr is allocated handles, allocated-but-unused handles (zero on modern kernels), and max handles. */
export function parseLinuxFileTable(text) {
  const fields = text.trim().split(/\s+/);
  if (fields.length !== 3) throw new Error('Invalid Linux file-table output');
  const [allocated, unused, limit] = fields.map(counter);
  if (unused > allocated) throw new Error('Invalid Linux unused file-table count');
  return pressure(allocated - unused, limit);
}

export function unavailableFileTable(reason = 'read-failed') {
  return {
    status: reason === 'unsupported' ? 'unsupported' : 'unavailable',
    used: null, limit: null, usagePercent: null,
    severity: reason === 'system-file-table-exhausted' ? 'critical' : reason === 'process-file-limit-exhausted' ? 'warning' : 'unknown',
    reason,
  };
}

export async function readFileDescriptorPressure({ platform = process.platform, run = exec, read = readFile } = {}) {
  try {
    if (platform === 'darwin') {
      const { stdout } = await run('/usr/sbin/sysctl', ['-n', 'kern.num_files', 'kern.maxfiles'], {
        timeout: 1500, killSignal: 'SIGKILL', maxBuffer: 1024,
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
      });
      return parseDarwinFileTable(stdout);
    }
    if (platform === 'linux') {
      return parseLinuxFileTable(await read('/proc/sys/fs/file-nr', { encoding: 'utf8', signal: AbortSignal.timeout(1500) }));
    }
    return unavailableFileTable('unsupported');
  } catch (error) {
    // ENFILE is the kernel-wide table, EMFILE is this process's own limit.
    // They are not interchangeable, and neither is a measured 0% usage.
    return unavailableFileTable(error?.code === 'ENFILE' ? 'system-file-table-exhausted'
      : error?.code === 'EMFILE' ? 'process-file-limit-exhausted' : 'read-failed');
  }
}

export function fileDescriptorPressureMessage(sample) {
  if (!sample || !['warning', 'critical'].includes(sample.severity)) return null;
  if (sample.reason === 'system-file-table-exhausted') return 'The host file table reported exhaustion (ENFILE). New files and connections may fail. Inspect the recent descriptor counts.';
  if (sample.reason === 'process-file-limit-exhausted') return 'The PortOS process reported its own file-descriptor limit (EMFILE); host-wide pressure is unknown. Inspect the recent descriptor counts.';
  return `Host file table pressure is ${sample.severity === 'critical' ? 'critical' : 'elevated'}. Review descriptor counts before starting more work.`;
}
