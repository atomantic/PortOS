/**
 * Owner-aware sweep of run-scoped temp roots (#9113, #9804).
 *
 * Workspace configs and the CI launcher stamp `.owner.pid` in each root. A
 * killed run never reaches its runner close hook, so its root is
 * left behind; the next config load calls `sweepStaleRunRoots()` to reclaim
 * it for the caller's exact prefix (default `pvt-`). A dead owner permits
 * reclamation after complete process inspection shows no live owned process.
 * A live owner keeps its root however old it is; an unknown owner additionally
 * requires the conservative 6h age threshold.
 */
import { execFileSync } from 'node:child_process';
import { lstatSync, lutimesSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { processAncestors, probeTestPid, readTestProcesses, readTestProcessesAsync, testProcessRoot, testProcessSettlement } from './testOwnedProcesses.js';
const processIdentity = ({ pid, start }) => createHash('sha256').update(`${pid}:${start}`).digest('hex');
import { killWithEscalation } from '../../server/lib/killWithEscalation.js';

export const OWNER_FILE = '.owner.pid';
export const ORPHAN_SCAN_STAMP = '.portos-vitest-orphan-scan';

export const STALE_ROOT_AGE_MS = 6 * 60 * 60 * 1000;
// Legacy stamps derive start from wall time minus uptime; keep their
// tolerance when comparing with the OS start time (second resolution).
const START_TOLERANCE_MS = 5000;
// Safety margin before the recorded owner start time to absorb second-resolution
// ps/lstart rounding and minor clock adjustments while skipping older host processes.
const RUN_SCOPE_START_MARGIN_SEC = 60;

/** Record the OS birth time, never a wall-clock/uptime estimate that can drift. */
export function writeOwnerFile(root, options) {
  const startMs = readProcessStartMs(process.pid, options);
  // An unreadable birth identity must retain a signalable owner, even when a
  // later reader recovers. ESRCH still permits individually verified cleanup.
  writeFileSync(join(root, OWNER_FILE), `${process.pid} ${startMs ?? 'unknown'}\n`);
}

/** Process state and start time of a live pid, or null when it cannot be read (always null on win32). */
function readProcessInfo(pid, { exec = execFileSync } = {}) {
  if (process.platform === 'win32') return null;
  try {
    const out = exec('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C' },
    }).trim();
    if (!out) return null;
    const match = /^(\S+)\s+(.+)$/.exec(out);
    if (!match) return null;
    const stat = match[1];
    const ms = Date.parse(match[2].trim());
    return {
      zombie: stat.startsWith('Z'),
      startMs: Number.isNaN(ms) ? null : ms,
    };
  } catch {
    return null;
  }
}

/** Start time of a live pid in ms, or null when it cannot be read or is a zombie. */
function readProcessStartMs(pid, options) {
  const info = readProcessInfo(pid, options);
  return info?.zombie ? null : (info?.startMs ?? null);
}

/**
 * true = owner alive, false = owner gone (or pid reused), null = unknown.
 * `process.kill(pid, 0)` throws ESRCH for a missing pid and EPERM for a live
 * pid owned by someone else (alive).
 */
export function isOwnerAlive({ pid, startMs }, { exec = execFileSync } = {}) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    if (err.code !== 'EPERM') return null;
  }
  const info = readProcessInfo(pid, { exec });
  if (info?.zombie) return false;
  if (!info && process.platform !== 'win32') {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') return false;
    }
  }
  const liveStart = info?.startMs ?? null;
  if (liveStart === null || !Number.isFinite(startMs)) return true;
  return Math.abs(liveStart - startMs) <= START_TOLERANCE_MS;
}

function readOwner(path) {
  try {
    const [pidText, startText] = readFileSync(join(path, OWNER_FILE), 'utf8').trim().split(/\s+/);
    const pid = Number(pidText);
    const startMs = startText === 'unknown' ? null : Number(startText);
    return Number.isSafeInteger(pid) && pid > 0
      && (startMs === null || (Number.isFinite(startMs) && startMs >= 0)) ? { pid, startMs } : null;
  } catch {
    return null;
  }
}

/** True while a live process other than this one owns the run root, as for a nested run that inherited it. */
export function isOwnedByAnotherRun(root, probe = isOwnerAlive) {
  const owner = readOwner(root);
  return Boolean(owner) && owner.pid !== process.pid && probe(owner) !== false;
}

/** Why a run root is reclaimable: 'dead-owner', 'aged' (owner unknown), 'missing', or null when it must be kept. */
function orphanReason(root, probe, now) {
  try {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const owner = readOwner(root);
    const alive = owner ? probe(owner) : null;
    if (alive === false) return 'dead-owner';
    return alive === null && now - stat.mtimeMs > STALE_ROOT_AGE_MS ? 'aged' : null;
  } catch (error) { return error.code === 'ENOENT' ? 'missing' : null; }
}

// Only fixed categories leave the private process snapshot; never argv or env.
function processKind({ args = [] }) {
  const executable = basename(args[0] ?? '').toLowerCase();
  if (executable === 'vitest-watchdog') return 'vitest-watchdog';
  if (executable === 'esbuild') return 'esbuild';
  if (/^(node|nodejs)(\.exe)?$/.test(executable)) {
    if (/[/\\]vitest[/\\]dist[/\\]workers[/\\]watchdog\.js$/.test(args[1] ?? '')) return 'vitest-watchdog';
    if (args.some(arg => /[/\\]tinypool[/\\]/.test(arg))) return 'tinypool';
    if (args.some(arg => /[/\\]vitest[/\\]/.test(arg))) return 'vitest';
    return 'node';
  }
  if (/^(chrome|chromium|google chrome|google chrome helper)(\.exe)?$/.test(executable)) return 'browser';
  if (executable === 'chrome_crashpad_handler') return 'crashpad';
  if (/^(sh|bash|zsh)$/.test(executable)) return 'shell';
  if (/^python[0-9.]*$/.test(executable)) return 'python';
  return 'other';
}

export function runProcessScope(root, owner = readOwner(root)) {
  const name = basename(root);
  const nowMs = Date.now();
  const minStartSec = Number.isFinite(owner?.startMs) && owner.startMs > 0 && owner.startMs <= nowMs + START_TOLERANCE_MS
    ? Math.max(0, Math.floor(owner.startMs / 1000) - RUN_SCOPE_START_MARGIN_SEC)
    : null;
  return {
    callerPid: process.pid,
    ownerPid: owner?.pid ?? null,
    minStartSec,
    // Restrict raw byte pre-filtering to ASCII root names (always true for pvt-*);
    // non-ASCII names parse all candidates to avoid macOS NFC/NFD normalization gaps.
    matchSubstrings: /^[\x20-\x7e]+$/.test(name) ? [name] : [],
  };
}

function buildOwnedSnapshot(parent, prefix, records, readFailure, onInspection = () => {}) {
  const ancestors = Array.isArray(records) ? processAncestors(records) : null;
  const failure = ancestors ? null : (Array.isArray(records) ? 'invalid-ancestry' : (readFailure ?? 'unavailable'));
  onInspection(Boolean(ancestors), failure);
  if (!ancestors) return null;
  const owned = records.flatMap(record => {
    if (record.terminal || !Number.isSafeInteger(record.pid) || record.pid <= 1 || typeof record.start !== 'string' || !record.start) return [];
    const root = testProcessRoot(record, parent, prefix);
    return root && !ancestors.has(record.pid) ? [{ pid: record.pid, ppid: record.ppid, start: record.start, root, kind: processKind(record), parent: ancestors.has(record.ppid) ? 'runner' : 'descendant', identity: processIdentity(record) }] : [];
  });
  return { ancestors, owned, records };
}

function ownedSnapshot(parent, prefix, read, onInspection = () => {}) {
  let readFailure = null;
  const records = read(undefined, { onFailure: reason => { readFailure = reason; } });
  return buildOwnedSnapshot(parent, prefix, records, readFailure, onInspection);
}

function stillOwned(record, snapshot, parent, prefix, read) {
  const current = read([...snapshot.ancestors, record.pid]);
  if (!Array.isArray(current)) return false;
  const ancestors = processAncestors(current);
  const live = current.find(item => item.pid === record.pid);
  return ancestors && !ancestors.has(record.pid) && live?.start === record.start
    && testProcessRoot(live, parent, prefix) === record.root;
}

export function terminatePid(record, { valid, kill = (pid, signal) => process.kill(pid, signal) }) {
  const signal = kind => {
    if (!valid()) return false;
    try { kill(record.pid, kind); return true; } catch { return false; }
  };
  return killWithEscalation({ exitCode: null, signalCode: null, kill: signal },
    { label: 'Orphaned test process', stillRunning: valid, delayMs: 2000 });
}

// Vitest disconnects its fork watchdog at pool close without awaiting exit.
// Yield the runner's event loop so pending IPC writes can finish. A watchdog
// still present after the grace period goes through ordinary containment.
export async function waitForVitestWatchdog(root, {
  read = readTestProcessesAsync, probePid = probeTestPid, now = () => performance.now(), wait = delay, graceMs = 500,
} = {}) {
  const owner = readOwner(root);
  const readRun = createRunReader(read, root, owner, null);
  let readFailure = null;
  const records = await readRun(undefined, { onFailure: reason => { readFailure = reason; } });
  const snapshot = buildOwnedSnapshot(dirname(root), basename(root), records, readFailure);
  const watchdogs = snapshot?.owned.filter(record =>
    record.root === root && record.kind === 'vitest-watchdog' && record.ppid === process.pid);
  // No watchdog to wait for: hand back this post-close inventory so the
  // containment pass can reuse it instead of crawling the process table again.
  if (!watchdogs?.length) return snapshot?.records;
  const pids = watchdogs.map(record => record.pid);
  const deadline = now() + graceMs;
  while (now() < deadline) {
    const current = await readRun(pids);
    if (watchdogs.every(record => testProcessSettlement(record, current, probePid) === 'terminated')) return;
    await wait(Math.min(25, Math.max(0, deadline - now())));
  }
}

const KILL_DEFAULTS = {
  read: readTestProcesses, probe: isOwnerAlive,
  kill: (pid, signal) => process.kill(pid, signal), onKilled: () => {}, onOutcome: () => {}, onInspection: () => {},
  probePid: probeTestPid, now: () => performance.now(),
  wait: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  settlementMs: 2000,
};

// Mirrors destructuring defaults: an explicit undefined falls back to the default.
const definedOnly = options => Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));

// A caller that just inventoried the process table may seed the first full
// read; every later (pid-scoped) read stays live. Default Darwin reads scope
// discovery to the run's ownership records while retaining structural checks.
function createRunReader(inventory, root, owner, seed) {
  let seeded = seed;
  const scope = inventory === readTestProcesses || inventory === readTestProcessesAsync
    ? runProcessScope(root, owner) : null;
  return (pids, options) => {
    if (seeded && !pids) { const records = seeded; seeded = null; return records; }
    if (scope) return inventory(pids ?? null, { ...options, scope: pids ? null : scope });
    return pids ? inventory(pids, options) : inventory(undefined, options);
  };
}

/** 'present' | 'absent' for a real directory root; null for a symlink, non-directory or unreadable root. */
function classifyRoot(root) {
  try {
    const stat = lstatSync(root);
    return stat.isDirectory() && !stat.isSymbolicLink() ? 'present' : null;
  } catch (error) {
    return error.code === 'ENOENT' ? 'absent' : null;
  }
}

/** Extract epoch ms from a Darwin `sec:usec` birth identity, or null for other formats. */
function darwinRecordStartMs(record) {
  if (process.platform !== 'darwin' || !record || record.terminal || typeof record.start !== 'string') return null;
  const match = /^(\d+):(\d+)$/.exec(record.start);
  if (!match) return null;
  return Number(match[1]) * 1000 + Math.floor(Number(match[2]) / 1000);
}

/** A stamped owner may be reclaimed only once its incarnation is disproven or it is dead. */
function canReclaimRootOwner(owner, snapshot, probe) {
  const ownerRecord = snapshot.ancestors.has(owner.pid)
    ? snapshot.records.find(record => record.pid === owner.pid) : null;
  const startMs = snapshot.ancestors.has(owner.pid)
    ? (darwinRecordStartMs(ownerRecord) ?? readProcessStartMs(owner.pid)) : null;
  const verifiedOwner = startMs !== null && Number.isFinite(owner.startMs)
    && Math.abs(startMs - owner.startMs) <= START_TOLERANCE_MS;
  return verifiedOwner || probe(owner) === false;
}

function sendKill(kill, pid) {
  try { kill(pid, 'SIGKILL'); return 'delivered'; } catch { return 'failed'; }
}

/** SIGKILL every individually re-proven record under root; records already proven gone are dropped. */
function signalOwnedRecords(root, snapshot, { read, probePid, kill, reproveOwned }) {
  const pending = [];
  for (const record of snapshot.owned) {
    if (record.root !== root) continue;
    const verified = reproveOwned(record);
    if (!verified && testProcessSettlement(record, read([record.pid]), probePid) === 'terminated') continue;
    pending.push({ record, signal: verified ? sendKill(kill, record.pid) : 'not-attempted', settlement: 'unknown' });
  }
  return pending;
}

/** Poll until every pending process is proven terminated or the deadline passes. */
function waitForProcessTermination(pending, { read, probePid, kill, now, wait, settlementMs, reproveOwned }) {
  const deadline = now() + settlementMs;
  while (pending.some(item => item.settlement !== 'terminated')) {
    const current = read(pending.map(item => item.record.pid));
    for (const item of pending) {
      if (item.settlement !== 'terminated') item.settlement = testProcessSettlement(item.record, current, probePid);
      // A transient inspection failure can withhold the first signal. Retry
      // only after fresh incarnation, ancestry and root proof; an attempted
      // signal (including a permission failure) is never blindly repeated.
      if (item.settlement !== 'terminated' && item.signal === 'not-attempted' && reproveOwned(item.record)) {
        item.signal = sendKill(kill, item.record.pid);
      }
    }
    if (pending.every(item => item.settlement === 'terminated') || now() >= deadline) break;
    wait(Math.min(25, deadline - now()));
  }
}

/** Only individually proven processes are signalled; an unowned group member is never collateral cleanup.
 * Synchronous settlement also serves Node's exit hook, where promises cannot be awaited.
 */
export function killTestProcessesUnder(root, options = {}) {
  const { read: inventory, probe, kill, onKilled, onOutcome, onInspection, probePid, now, wait, settlementMs } = { ...KILL_DEFAULTS, ...definedOnly(options) };
  const state = classifyRoot(root);
  if (!state) return 0;
  const owner = readOwner(root);
  const read = createRunReader(inventory, root, owner, options.records);
  const parent = dirname(root);
  const name = basename(root);
  const prefix = name.startsWith('pvt-') ? 'pvt-' : name;
  const snapshot = ownedSnapshot(parent, prefix, read, onInspection);
  if (!snapshot) return 0;
  if (state === 'present' && !owner) return 0;
  if (owner && !canReclaimRootOwner(owner, snapshot, probe)) return 0;
  const reproveOwned = record => stillOwned(record, snapshot, parent, prefix, read);
  const pending = signalOwnedRecords(root, snapshot, { read, probePid, kill, reproveOwned });
  waitForProcessTermination(pending, { read, probePid, kill, now, wait, settlementMs, reproveOwned });
  let killed = 0;
  for (const { record, signal, settlement } of pending) {
    onOutcome({ kind: record.kind, parent: record.parent, signal,
      settlement: settlement === 'running' ? 'unconfirmed' : settlement });
    if (settlement !== 'terminated') continue;
    killed++;
    onKilled({ kind: record.kind, parent: record.parent });
  }
  return killed;
}

export function sweepOrphanedTestProcesses(tmpRoot, { prefix = 'pvt-', now = Date.now(), probe = isOwnerAlive,
  read = readTestProcesses, terminate = terminatePid, probePid = probeTestPid } = {}) {
  const snapshot = ownedSnapshot(tmpRoot, prefix, read);
  if (!snapshot) return { signaled: 0, inspected: false, preserved: new Set(), records: null };
  const preserved = new Set();
  let signaled = 0;
  for (const record of snapshot.owned) {
    const valid = () => stillOwned(record, snapshot, tmpRoot, prefix, read)
      && orphanReason(record.root, probe, Date.now()) !== null;
    if (orphanReason(record.root, probe, now) === null || !valid()) { preserved.add(record.root); continue; }
    // Escalation is deferred; retain this root until a later snapshot proves
    // its children gone. Signal scheduling is not verified termination.
    preserved.add(record.root);
    try { terminate(record, { valid }); signaled++; } catch { /* settlement unknown */ }
  }
  if (signaled) console.warn(`🧹 Requested termination of ${signaled} interrupted-run test processes; settlement pending`);
  const inspected = snapshot.records.every(record => snapshot.ancestors.has(record.pid) || record.terminal
    || (record.ownershipComplete !== false && Array.isArray(record.args) && record.env && typeof record.env === 'object')
    || probePid(record.pid) === false);
  return { signaled, inspected, preserved, records: snapshot.records };
}

// Retain the established import boundary while callers adopt the broader name.
export const killTestBrowsersUnder = killTestProcessesUnder;

const isStaleReason = reason => reason === 'dead-owner' || reason === 'aged';

/** Roots under tmpRoot carrying the prefix whose owner is dead or aged; null when tmpRoot is unreadable. */
function findCandidateStaleRoots(tmpRoot, prefix, now, probe) {
  let names;
  try {
    names = readdirSync(tmpRoot);
  } catch {
    return null;
  }
  return names.filter(name => name.startsWith(prefix)).map(name => join(tmpRoot, name))
    .filter(path => isStaleReason(orphanReason(path, probe, now)));
}

function removeStaleRoot(path, { probe, now, inspected }) {
  // Ownership may have been re-stamped while the process table was read.
  const reason = orphanReason(path, probe, now);
  if (!isStaleReason(reason) || (!inspected && reason !== 'dead-owner')) return;
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Already gone, or a permissions/race hiccup — best-effort sweep only.
  }
}

const resolveSweepOptions = options => ({ prefix: 'pvt-', now: Date.now(), probe: isOwnerAlive, probePid: probeTestPid,
  read: readTestProcesses, terminate: terminatePid, ...definedOnly(options) });

export function sweepStaleRunRoots(tmpRoot, options = {}) {
  const { prefix, now, probe, probePid, read, terminate } = resolveSweepOptions(options);
  // Require an exact directory-name prefix, never a path or an empty match.
  if (typeof prefix !== 'string' || !/^[a-zA-Z0-9-]+-$/.test(prefix)) {
    throw new Error('Owned temp prefix must be a nonempty name ending in a hyphen');
  }
  const stale = findCandidateStaleRoots(tmpRoot, prefix, now, probe);
  if (!stale) return;
  // Only Vitest's host sweep inventories missing pvt- roots.
  const stamp = prefix === 'pvt-' && process.platform !== 'win32' ? join(tmpRoot, ORPHAN_SCAN_STAMP) : null;
  if (!stale.length) {
    if (!stamp) return;
    try {
      if (now - lstatSync(stamp).mtimeMs < 60 * 60 * 1000) return;
    } catch { /* Missing stamp: inspect removed roots on this launch. */ }
  }
  // No snapshot at all (reader down, or ancestry rejected) cannot prove a
  // dead owner's children exited, so POSIX keeps those roots. A live unreadable
  // row may be an unobserved orphan using any root. Ancestors, terminal rows and
  // missing PIDs can be excluded independently; other rows need ownership data.
  // Roots with a live owned process stay either way.
  const { inspected, preserved, records } = sweepOrphanedTestProcesses(tmpRoot, { prefix, now, probe, read, terminate, probePid });
  if (records && stamp) {
    try {
      // Exclusive creation and lutimes avoid following links in shared temp.
      if (!lstatSync(stamp, { throwIfNoEntry: false })) writeFileSync(stamp, '', { flag: 'wx', mode: 0o600 });
      lutimesSync(stamp, new Date(now), new Date(now));
    } catch { /* Best effort: a later launch can inspect again. */ }
  }
  // Windows has no reader: there a dead owner alone permits removal.
  const ownerDeathSuffices = process.platform === 'win32' && !records;
  if (!inspected && !ownerDeathSuffices) return;
  for (const path of stale) {
    if (!preserved.has(path)) removeStaleRoot(path, { probe, now, inspected });
  }
}
