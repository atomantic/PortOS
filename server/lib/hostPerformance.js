/**
 * Read the host signals that mean real slowdown: kernel memory pressure and the 15-minute load per core.
 *
 * Memory occupancy and short CPU bursts are ordinary work, so neither is read here. A signal the
 * platform cannot supply is `null`, never "normal".
 */

import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { runCliBounded } from './runCliBounded.js';

// 15 minutes with this many runnable tasks per core means everything on the host is waiting.
export const OVERLOAD_PER_CORE = 4;
// Share of the last 5 minutes in which every Linux task was stalled on memory.
const LINUX_CRITICAL_STALL_PERCENT = 10;
const MAC_PRESSURE = { 1: 'normal', 2: 'warning', 4: 'critical' };

async function macMemoryPressure() {
  const { code, stdout } = await runCliBounded('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeoutMs: 5_000 });
  return code === 0 ? MAC_PRESSURE[stdout.trim()] ?? null : null;
}

async function linuxMemoryPressure() {
  const text = await readFile('/proc/pressure/memory', 'utf8').catch(() => '');
  const stalled = Number(text.match(/^full .*\bavg300=([\d.]+)/m)?.[1] ?? NaN);
  if (!Number.isFinite(stalled)) return null;
  return stalled >= LINUX_CRITICAL_STALL_PERCENT ? 'critical' : 'normal';
}

export async function readHostPerformance({ platform = process.platform } = {}) {
  const cores = os.availableParallelism();
  return {
    // Windows always reports a load average of 0.
    loadPerCore: platform === 'win32' ? null : Math.round((os.loadavg()[2] / cores) * 100) / 100,
    memoryPressure: platform === 'darwin' ? await macMemoryPressure()
      : platform === 'linux' ? await linuxMemoryPressure() : null,
  };
}
