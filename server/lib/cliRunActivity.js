/** Whether a CLI process tree is still doing work, for a progress stall rather than a wall clock. */

import { execFile } from './childProcess.js';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git']);
const STAT_CONCURRENCY = 24;

/**
 * `ps` table rows under `rootPid`, including the root, as one comparable signature.
 * Null when the root is absent, so a failed probe is not treated as "idle".
 * @param {string} text
 * @param {number} rootPid
 * @returns {string|null}
 */
export function parseProcessTree(text, rootPid) {
  const byPid = new Map();
  const byParent = new Map();
  for (const line of String(text || '').split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!byPid.has(pid)) byPid.set(pid, match[3]);
    const kids = byParent.get(ppid) || [];
    kids.push(pid);
    byParent.set(ppid, kids);
  }
  const seen = new Set();
  const times = [];
  const stack = [Number(rootPid)];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const time = byPid.get(pid);
    if (time == null) continue;
    times.push(time);
    for (const child of byParent.get(pid) || []) stack.push(child);
  }
  return times.length ? `${times.length}:${times.join(',')}` : null;
}

async function processTreeSignature(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return null;
  const text = await new Promise((resolve) => {
    execFile('ps', ['-ax', '-o', 'pid=,ppid=,time='], { timeout: 2000 }, (error, stdout) => {
      resolve(error ? null : String(stdout || ''));
    });
  });
  if (text == null) return null;
  return parseProcessTree(text, pid);
}

async function workspaceStamp(root) {
  if (!root) return '0';
  const files = [];
  const walk = async (dir, depth) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 4) await walk(path, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      files.push(path);
    }
  };
  await walk(root, 0);

  let count = 0;
  let newest = 0;
  let nextIndex = 0;
  const workerCount = Math.min(STAT_CONCURRENCY, files.length);
  const runWorker = async () => {
    while (nextIndex < files.length) {
      const path = files[nextIndex++];
      const info = await stat(path).catch(() => null);
      if (!info) continue;
      count += 1;
      if (info.mtimeMs > newest) newest = info.mtimeMs;
    }
  };
  await Promise.all(Array.from({ length: workerCount }, runWorker));
  return `${count}:${newest}`;
}

/**
 * True when this sample shows output-independent progress since `previous`.
 * An unreadable process table counts as progress while the pid is still the one we spawned,
 * so a missing `ps` does not stall a live run.
 * @param {{ cpu: string|null, files: string }|null} previous
 * @param {{ cpu: string|null, files: string }} next
 */
export function activityAdvanced(previous, next) {
  if (!previous) return false;
  if (next.files !== previous.files) return true;
  if (next.cpu == null || previous.cpu == null) return next.cpu == null;
  return next.cpu !== previous.cpu;
}

/** One liveness sample for the child and its workspace. */
export async function sampleCliActivity(pid, cwd) {
  const [cpu, files] = await Promise.all([
    processTreeSignature(pid).catch(() => null),
    workspaceStamp(cwd).catch(() => '0'),
  ]);
  return { cpu, files };
}
