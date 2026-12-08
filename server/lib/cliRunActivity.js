/** Whether a CLI process tree is still doing work, for a progress stall rather than a wall clock. */

import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git']);

/**
 * `ps` table rows under `rootPid`, including the root, as one comparable signature.
 * Null when the root is absent, so a failed probe is not treated as "idle".
 * @param {string} text
 * @param {number} rootPid
 * @returns {string|null}
 */
export function parseProcessTree(text, rootPid) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)/);
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), time: match[3] });
  }
  const byParent = new Map();
  for (const row of rows) {
    const kids = byParent.get(row.ppid) || [];
    kids.push(row.pid);
    byParent.set(row.ppid, kids);
  }
  const seen = new Set();
  const times = [];
  const stack = [Number(rootPid)];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = rows.find((item) => item.pid === pid);
    if (!row) continue;
    times.push(row.time);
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
  let count = 0;
  let newest = 0;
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
      const info = await stat(path).catch(() => null);
      if (!info) continue;
      count += 1;
      if (info.mtimeMs > newest) newest = info.mtimeMs;
    }
  };
  await walk(root, 0);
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
