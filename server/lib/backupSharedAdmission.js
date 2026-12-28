/**
 *  Cross-process publication admission on the install's shared local filesystem.
 *
 * Cross-process publication leases and durable backup cuts, with fail-closed owner recovery.
 */
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { type as hostOsType, uptime } from 'node:os';
import { PATHS } from './paths.js';
import { assertNotRealDataWrite } from './testDataIsolation.js';
import { isProbeablePid } from './processLiveness.js';
import { processLiveness, processStartedAt, processStartedAtAsync } from './processIdentity.js';

const busy = (message, details = {}) => Object.assign(new Error(message), {
  status: 503, code: 'BACKUP_SNAPSHOT_BUSY', ...details,
});
const BOOT_MARGIN_MS = 60_000;
const CUT_REMAINS_MS = 60 * 60_000;
const PROBE_CONCURRENCY = 4;
const LEASE_SCAN_CONCURRENCY = 4;

const nextTickYield = () => new Promise(resolve => setImmediate(resolve));

async function mapBounded(items, fn, concurrency) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function probePidsBounded(pids, probe, concurrency = PROBE_CONCURRENCY) {
  const results = new Map();
  if (!pids.length) return results;
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, pids.length) }, async (_, workerIndex) => {
    // Stagger worker startup across turns so multiple posix_spawn/CreateProcess calls
    // do not stack in a single event-loop tick.
    for (let i = 0; i < workerIndex; i++) await nextTickYield();
    while (nextIndex < pids.length) {
      const pid = pids[nextIndex];
      nextIndex += 1;
      try { results.set(pid, await probe(pid)); }
      catch { results.set(pid, null); }
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Atomic directory creation is available on Windows as well as POSIX. Readers
 * register BEFORE checking the cut gate; the cutter creates its gate BEFORE
 * checking readers. A reader racing the cutter therefore either gets drained
 * or observes the gate and never starts its mutation.
 *
 * The gate is `cut/owner.json`. The cut folder arrives by rename with its owner
 * inside and is free without one, so a kill never leaves a gate nobody owns.
 *
 * A plain publication lease is tied to a live process. The next cut reclaims it
 * when its directory predates this boot or its recorded process is provably gone.
 * Uncertain publications and cut owners survive a reboot for manual recovery.
 */
export function createBackupSharedAdmission(directory, { io = fs, ioPromises = io.promises ?? fsPromises, makeId = randomUUID, assertWrite = assertNotRealDataWrite, syncDirectories = hostOsType() !== 'Windows_NT', liveness = processLiveness, startedAt = processStartedAt, startedAtAsync = startedAt === processStartedAt ? processStartedAtAsync : async pid => startedAt(pid) } = {}) {
  const readers = join(directory, 'publications');
  const cutPath = join(directory, 'cut');
  const cutGate = join(cutPath, 'owner.json');
  const generation = makeId();
  const exists = path => {
    try { io.lstatSync(path); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  const lstatOrNullAsync = async path => {
    try { return await ioPromises.lstat(path); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const existsAsync = async path => Boolean(await lstatOrNullAsync(path));
  const syncDir = path => {
    // This capability belongs to the backing filesystem, not a caller's
    // emulated process.platform (e.g. a macOS render fixture on Windows).
    if (!syncDirectories) return;
    const fd = io.openSync(path, 'r');
    try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
  };
  const syncDirAsync = async path => {
    if (!syncDirectories) return;
    const handle = await ioPromises.open(path, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  };
  const prepare = () => {
    assertWrite(directory, 'backup publication admission');
    const firstCreated = io.mkdirSync(readers, { recursive: true, mode: 0o700 });
    if (!firstCreated) return;
    // Persist the entire newly created ancestry, including the parent entry
    // naming its first directory.
    const highest = dirname(firstCreated);
    for (let path = readers; ; path = dirname(path)) {
      syncDir(path);
      if (path === highest || dirname(path) === path) break;
    }
  };
  const prepareAsync = async () => {
    assertWrite(directory, 'backup publication admission');
    const firstCreated = await ioPromises.mkdir(readers, { recursive: true, mode: 0o700 });
    if (!firstCreated) return;
    const highest = dirname(firstCreated);
    for (let path = readers; ; path = dirname(path)) {
      await syncDirAsync(path);
      if (path === highest || dirname(path) === path) break;
    }
  };
  const validateOwner = owner => {
    if (owner.version !== 1 || typeof owner.id !== 'string' || typeof owner.generation !== 'string'
      || !Number.isInteger(owner.pid) || !['publication', 'snapshot'].includes(owner.kind)) throw new Error('Invalid ownership record');
    return owner;
  };
  const describe = path => {
    let uncertain = false;
    try {
      uncertain = exists(join(path, 'uncertain'));
      const owner = validateOwner(JSON.parse(io.readFileSync(join(path, 'owner.json'), 'utf8')));
      return { ...owner, path, ...(uncertain ? { uncertain: true } : {}) };
    } catch { return { path, unreadable: true, ...(uncertain ? { uncertain: true } : {}) }; }
  };
  const describeAsync = async path => {
    let uncertain = false;
    try {
      uncertain = await existsAsync(join(path, 'uncertain'));
      const owner = validateOwner(JSON.parse(await ioPromises.readFile(join(path, 'owner.json'), 'utf8')));
      return { ...owner, path, ...(uncertain ? { uncertain: true } : {}) };
    } catch { return { path, unreadable: true, ...(uncertain ? { uncertain: true } : {}) }; }
  };
  // Resolved once per instance: the probe spawns a process and our own start never changes.
  let ownStart;
  const ownProcessStart = () => (ownStart === undefined ? (ownStart = startedAt(process.pid)) : ownStart);
  const makeOwner = (kind, purpose) => {
    const processStart = ownProcessStart();
    return { version: 1, id: makeId(), generation, pid: process.pid, kind, ...(purpose ? { purpose } : {}), startedAt: new Date().toISOString(),
      ...(Number.isFinite(processStart) ? { processStartedAt: processStart } : {}) };
  };
  // Split directory ancestry sync by lease kind: a non-durable publication lease
  // lives under `readers` (`backup-admission/publications/<id>`) and its parent
  // `readers` entry may still be buffered, whereas a durable snapshot cut lives
  // directly under `directory` (`backup-admission/cut`).
  const uncertainAncestry = (path, durable) => (
    durable
      ? [path, directory, dirname(directory)]
      : [path, readers, directory, dirname(directory)]
  );
  const makeLease = (path, owner, durable) => {
    let active = true;
    return {
      owner, path,
      get active() { return active; },
      markUncertain() {
        const marker = join(path, 'uncertain');
        const fd = io.openSync(marker, 'wx', 0o600);
        try { io.writeFileSync(fd, 'Publication rollback failed; reconcile both stores before retiring this owner.\n'); io.fsyncSync(fd); }
        finally { io.closeSync(fd); }
        for (const dir of uncertainAncestry(path, durable)) syncDir(dir);
      },
      async markUncertainAsync() {
        const marker = join(path, 'uncertain');
        const handle = await ioPromises.open(marker, 'wx', 0o600);
        try {
          await handle.writeFile('Publication rollback failed; reconcile both stores before retiring this owner.\n');
          await handle.sync();
        } finally { await handle.close(); }
        for (const dir of uncertainAncestry(path, durable)) await syncDirAsync(dir);
      },
      release() {
        if (!active) return;
        if (describe(path).id !== owner.id) throw busy(`Backup admission ownership changed at ${path}; reconcile the recorded owner before retrying.`, { recoveryPath: path });
        // Only our nonce-checked directory. Failure leaves an explicit blocker.
        io.unlinkSync(join(path, 'owner.json'));
        if (durable) {
          removeFreeCut();
          syncDir(directory);
        } else io.rmdirSync(path);
        active = false;
      },
      async releaseAsync() {
        if (!active) return;
        if ((await describeAsync(path)).id !== owner.id) throw busy(`Backup admission ownership changed at ${path}; reconcile the recorded owner before retrying.`, { recoveryPath: path });
        // Only our nonce-checked directory. Failure leaves an explicit blocker.
        await ioPromises.unlink(join(path, 'owner.json'));
        await ioPromises.rmdir(path);
        if (durable) await syncDirAsync(directory);
        active = false;
      },
    };
  };
  const writeOwner = (path, owner, { sync = false } = {}) => {
    const fd = io.openSync(join(path, 'owner.json'), 'wx', 0o600);
    try {
      io.writeFileSync(fd, JSON.stringify(owner) + '\n');
      if (sync) io.fsyncSync(fd);
    }
    finally { io.closeSync(fd); }
    if (sync) syncDir(path);
  };
  const writeOwnerAsync = async (path, owner) => {
    const handle = await ioPromises.open(join(path, 'owner.json'), 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(owner) + '\n'); }
    finally { await handle.close(); }
  };
  const tryPublication = ({ parent } = {}) => {
    // Avoid registration churn while a long snapshot owns the gate.
    // The second check AFTER registration below still closes the race.
    const joinsParent = parent?.active && exists(parent.path);
    if (!joinsParent && exists(cutGate)) return null;
    prepare();
    const path = join(readers, makeId());
    io.mkdirSync(path, { mode: 0o700 });
    const owner = makeOwner('publication');
    writeOwner(path, owner);
    const lease = makeLease(path, owner, false);
    // A synchronous fan-out may join its live parent while a cut drains it.
    // Registration completes before the parent can relinquish its own lease.
    if (!joinsParent && exists(cutGate)) {
      lease.release();
      return null;
    }
    return lease;
  };
  const cutBlocksAsync = async allowCutId => {
    if (!(await existsAsync(cutGate))) return false;
    const allowedId = allowCutId?.();
    if (!allowedId) return await existsAsync(cutGate);
    const owner = await describeAsync(cutPath);
    if (owner.id === allowedId) return false;
    return await existsAsync(cutGate);
  };
  const tryPublicationAsync = async ({ parent, allowCutId } = {}) => {
    const joinsParent = Boolean(parent?.active) && await existsAsync(parent.path);
    if (!joinsParent && await cutBlocksAsync(allowCutId)) return null;
    await prepareAsync();
    const path = join(readers, makeId());
    await ioPromises.mkdir(path, { mode: 0o700 });
    const owner = makeOwner('publication');
    await writeOwnerAsync(path, owner);
    const lease = makeLease(path, owner, false);
    // Register-before-check protocol: re-check cut after registration so a
    // racing writer either drains or sees the cut and releases its lease.
    if (!joinsParent && await cutBlocksAsync(allowCutId)) {
      await lease.releaseAsync();
      return null;
    }
    return lease;
  };
  const cutBusy = () => busy(`Backup snapshot cut already owned at ${cutPath}. If its process stopped, reconcile the interrupted backup or restore before removing its ownership record.`, { recoveryPath: cutPath, owner: describe(cutPath) });
  const assertCutAvailable = () => {
    if (exists(cutGate)) throw cutBusy();
  };
  // Removes the folder only when it is empty, so never a cut that another process has just made.
  const removeFreeCut = () => {
    try { io.rmdirSync(cutPath); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
  };
  const cutRemains = id => join(directory, `cut-${id}`);
  // Retired cuts, and cuts that a kill left half made.
  const removeCutRemains = () => {
    for (const name of io.readdirSync(directory).filter(entry => entry.startsWith('cut-'))) {
      const path = join(directory, name);
      const age = Date.now() - io.lstatSync(path, { throwIfNoEntry: false })?.ctimeMs;
      if (age > CUT_REMAINS_MS) io.rmSync(path, { recursive: true, force: true });
    }
  };
  const reserveCut = (purpose) => {
    prepare();
    removeCutRemains();
    const owner = makeOwner('snapshot', purpose);
    const prepared = cutRemains(owner.id);
    io.mkdirSync(prepared, { mode: 0o700 });
    try {
      writeOwner(prepared, owner, { sync: true });
      assertCutAvailable();
      removeFreeCut();
      io.renameSync(prepared, cutPath);
    } catch (error) {
      io.rmSync(prepared, { recursive: true, force: true });
      assertCutAvailable();
      throw error;
    }
    syncDir(directory);
    syncDir(dirname(directory));
    return makeLease(cutPath, owner, true);
  };
  const publications = () => {
    try { return io.readdirSync(readers).map(name => describe(join(readers, name))); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const isDeadCutCandidate = (owner, purpose) => (
    owner.kind === 'snapshot' && owner.purpose === purpose && !owner.uncertain && isProbeablePid(owner.pid)
    && Boolean(owner.generation) && Number.isFinite(Date.parse(owner.startedAt))
    && !(owner.pid === process.pid && owner.generation === generation)
    && /^[a-z0-9-]{1,100}$/i.test(owner.id)
  );
  // Provably gone: the PID is absent, or it was recycled for a process that started at a
  // different time. An unprobeable start never counts as evidence of death.
  const ownerGone = lease => {
    if (liveness(lease.pid) === 'dead') return true;
    if (!Number.isFinite(lease.processStartedAt)) return false;
    const current = startedAt(lease.pid);
    return Number.isFinite(current) && current !== lease.processStartedAt;
  };
  const ownerGoneAsync = async lease => {
    if (liveness(lease.pid) === 'dead') return true;
    if (!Number.isFinite(lease.processStartedAt)) return false;
    let current;
    try { current = await startedAtAsync(lease.pid); }
    catch { return false; }
    return Number.isFinite(current) && current !== lease.processStartedAt;
  };
  const deadCut = purpose => {
    if (!io.lstatSync(cutPath, { throwIfNoEntry: false })?.isDirectory()) return null;
    const owner = describe(cutPath);
    if (!isDeadCutCandidate(owner, purpose) || !ownerGone(owner)) return null;
    return owner;
  };
  const deadCutAsync = async purpose => {
    if (!(await lstatOrNullAsync(cutPath))?.isDirectory()) return null;
    const owner = await describeAsync(cutPath);
    if (!isDeadCutCandidate(owner, purpose) || !(await ownerGoneAsync(owner))) return null;
    return owner;
  };
  const retireDeadCut = owner => {
    assertWrite(directory, 'snapshot cut retirement');
    if (deadCut(owner.purpose)?.id !== owner.id) return false;
    // Two recovering processes can inspect the same nonce. The folder takes that nonce as its name and
    // stays for a while, so the slower rename fails and can never move a replacement cut away.
    const retired = cutRemains(owner.id);
    try { io.renameSync(cutPath, retired); }
    catch (error) {
      if (exists(retired) || !exists(cutGate)) return false;
      throw error;
    }
    syncDir(directory);
    console.log(`🧹 Retired the snapshot cut of an interrupted ${owner.purpose}`);
    return true;
  };
  const createdBefore = (path, cutoff) => {
    const stats = io.lstatSync(path, { throwIfNoEntry: false });
    return stats?.isDirectory() && (stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs) < cutoff;
  };
  const createdBeforeAsync = async (path, cutoff) => {
    const stats = await lstatOrNullAsync(path);
    return Boolean(stats?.isDirectory()) && (stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs) < cutoff;
  };
  const reclaimDeadPublications = () => {
    const cutoff = Date.now() - uptime() * 1000 - BOOT_MARGIN_MS;
    const reclaimed = [];
    for (const lease of publications()) {
      if (lease.uncertain || (!lease.unreadable && lease.kind !== 'publication')) continue;
      try {
        const preBoot = createdBefore(lease.path, cutoff);
        if (!preBoot && (lease.unreadable || !ownerGone(lease))) continue;
        // Recheck the nonce and, for an unreadable owner, the directory's age
        // before removing anything. A durable marker can outlive owner.json.
        const current = describe(lease.path);
        if (current.id !== lease.id || (lease.unreadable && !createdBefore(lease.path, cutoff)) || exists(join(lease.path, 'uncertain'))) continue;
        io.rmSync(join(lease.path, 'owner.json'), { force: true });
        io.rmdirSync(lease.path);
        reclaimed.push({ id: lease.id, pid: lease.pid, startedAt: lease.startedAt });
      } catch (error) {
        // The lease stays a blocker; the cut reports it when it cannot drain.
        console.warn(`⚠️ Could not reclaim dead publication lease at ${lease.path}: ${error.message}`);
      }
    }
    return reclaimed;
  };
  const publicationsAsync = async () => {
    try {
      const names = await ioPromises.readdir(readers);
      return await mapBounded(names, name => describeAsync(join(readers, name)), LEASE_SCAN_CONCURRENCY);
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const reclaimDeadPublicationsAsync = async () => {
    const cutoff = Date.now() - uptime() * 1000 - BOOT_MARGIN_MS;
    const leases = await publicationsAsync();
    const candidates = [];
    const pidsToProbe = new Set();
    for (const lease of leases) {
      if (lease.uncertain || (!lease.unreadable && lease.kind !== 'publication')) continue;
      try {
        const preBoot = await createdBeforeAsync(lease.path, cutoff);
        if (!preBoot && lease.unreadable) continue;
        let dead = false;
        if (!preBoot) {
          dead = liveness(lease.pid) === 'dead';
          if (!dead) {
            if (!Number.isFinite(lease.processStartedAt)) continue;
            pidsToProbe.add(lease.pid);
          }
        }
        candidates.push({ lease, preBoot, dead });
      } catch (error) {
        // The lease stays a blocker; the cut reports it when it cannot drain.
        console.warn(`⚠️ Could not reclaim dead publication lease at ${lease.path}: ${error.message}`);
      }
    }
    const probedStarts = await probePidsBounded([...pidsToProbe], startedAtAsync);
    const reclaimed = [];
    for (const { lease, preBoot, dead } of candidates) {
      try {
        if (!preBoot && !dead) {
          const currentStart = probedStarts.get(lease.pid);
          if (!(Number.isFinite(currentStart) && currentStart !== lease.processStartedAt)) continue;
        }
        // Recheck the nonce and, for an unreadable owner, the directory's age
        // before removing anything. A durable marker can outlive owner.json.
        const current = await describeAsync(lease.path);
        if (current.id !== lease.id || (lease.unreadable && !(await createdBeforeAsync(lease.path, cutoff))) || await existsAsync(join(lease.path, 'uncertain'))) continue;
        await ioPromises.rm(join(lease.path, 'owner.json'), { force: true });
        await ioPromises.rmdir(lease.path);
        reclaimed.push({ id: lease.id, pid: lease.pid, startedAt: lease.startedAt });
      } catch (error) {
        // The lease stays a blocker; the cut reports it when it cannot drain.
        console.warn(`⚠️ Could not reclaim dead publication lease at ${lease.path}: ${error.message}`);
      }
    }
    return reclaimed;
  };
  return {
    deadCut, deadCutAsync, retireDeadCut, tryPublication, tryPublicationAsync, reserveCut, assertCutAvailable,
    publications, publicationsAsync, reclaimDeadPublications, reclaimDeadPublicationsAsync,
    cutPending: () => exists(cutGate),
    cutPendingAsync: () => existsAsync(cutGate),
    status: () => ({ cut: exists(cutGate) ? describe(cutPath) : null, publications: publications() }),
    statusAsync: async () => ({ cut: await existsAsync(cutGate) ? await describeAsync(cutPath) : null, publications: await publicationsAsync() }),
  };
}

let shared;
export const backupSharedAdmission = new Proxy({}, {
  get(_target, key) {
    shared ??= createBackupSharedAdmission(join(PATHS.data, 'backup-admission'));
    return shared[key];
  },
});
