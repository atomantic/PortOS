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
import { processLiveness, processStartedAt } from './processIdentity.js';

const busy = (message, details = {}) => Object.assign(new Error(message), {
  status: 503, code: 'BACKUP_SNAPSHOT_BUSY', ...details,
});
const BOOT_MARGIN_MS = 60_000;

/**
 * Atomic directory creation is available on Windows as well as POSIX. Readers
 * register BEFORE checking the cut gate; the cutter creates its gate BEFORE
 * checking readers. A reader racing the cutter therefore either gets drained
 * or observes the gate and never starts its mutation.
 *
 * A plain publication lease is tied to a live process. The next cut reclaims it
 * when its directory predates this boot or its recorded process is provably gone.
 * Uncertain publications and cut owners survive a reboot for manual recovery.
 */
export function createBackupSharedAdmission(directory, { io = fs, ioPromises = io.promises ?? fsPromises, makeId = randomUUID, assertWrite = assertNotRealDataWrite, syncDirectories = hostOsType() !== 'Windows_NT', liveness = processLiveness, startedAt = processStartedAt } = {}) {
  const readers = join(directory, 'publications');
  const cutPath = join(directory, 'cut');
  const generation = makeId();
  const exists = path => {
    try { io.lstatSync(path); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  const existsAsync = async path => {
    try { await ioPromises.lstat(path); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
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
        io.rmdirSync(path);
        if (durable) syncDir(directory);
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
  const writeOwner = (path, kind, purpose) => {
    const durable = kind === 'snapshot';
    const owner = makeOwner(kind, purpose);
    const fd = io.openSync(join(path, 'owner.json'), 'wx', 0o600);
    try {
      io.writeFileSync(fd, JSON.stringify(owner) + '\n');
      if (durable) io.fsyncSync(fd);
    }
    finally { io.closeSync(fd); }
    if (durable) {
      syncDir(path);
      syncDir(directory);
      syncDir(dirname(directory));
    }
    return makeLease(path, owner, durable);
  };
  const writeOwnerAsync = async (path, kind, purpose) => {
    const durable = kind === 'snapshot';
    const owner = makeOwner(kind, purpose);
    const handle = await ioPromises.open(join(path, 'owner.json'), 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(owner) + '\n');
      if (durable) await handle.sync();
    } finally { await handle.close(); }
    if (durable) {
      await syncDirAsync(path);
      await syncDirAsync(directory);
      await syncDirAsync(dirname(directory));
    }
    return makeLease(path, owner, durable);
  };
  const tryPublication = ({ parent } = {}) => {
    // Avoid registration churn while a long snapshot owns the gate.
    // The second check AFTER registration below still closes the race.
    const joinsParent = parent?.active && exists(parent.path);
    if (!joinsParent && exists(cutPath)) return null;
    prepare();
    const path = join(readers, makeId());
    io.mkdirSync(path, { mode: 0o700 });
    const lease = writeOwner(path, 'publication');
    // A synchronous fan-out may join its live parent while a cut drains it.
    // Registration completes before the parent can relinquish its own lease.
    if (!joinsParent && exists(cutPath)) {
      lease.release();
      return null;
    }
    return lease;
  };
  const cutBlocksAsync = async allowCutId => {
    if (!(await existsAsync(cutPath))) return false;
    const allowedId = allowCutId?.();
    if (!allowedId) return await existsAsync(cutPath);
    const owner = await describeAsync(cutPath);
    if (owner.id === allowedId) return false;
    return await existsAsync(cutPath);
  };
  const tryPublicationAsync = async ({ parent, allowCutId } = {}) => {
    const joinsParent = Boolean(parent?.active) && await existsAsync(parent.path);
    if (!joinsParent && await cutBlocksAsync(allowCutId)) return null;
    await prepareAsync();
    const path = join(readers, makeId());
    await ioPromises.mkdir(path, { mode: 0o700 });
    const lease = await writeOwnerAsync(path, 'publication');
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
    if (exists(cutPath)) throw cutBusy();
  };
  const reserveCut = (purpose) => {
    prepare();
    try { io.mkdirSync(cutPath, { mode: 0o700 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      throw cutBusy();
    }
    return writeOwner(cutPath, 'snapshot', purpose);
  };
  const publications = () => {
    try { return io.readdirSync(readers).map(name => describe(join(readers, name))); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  // Provably gone: the PID is absent, or it was recycled for a process that started at a
  // different time. An unprobeable start never counts as evidence of death.
  const ownerGone = lease => {
    if (liveness(lease.pid) === 'dead') return true;
    if (!Number.isFinite(lease.processStartedAt)) return false;
    const current = startedAt(lease.pid);
    return Number.isFinite(current) && current !== lease.processStartedAt;
  };
  const deadCut = purpose => {
    if (!io.lstatSync(cutPath, { throwIfNoEntry: false })?.isDirectory()) return null;
    const owner = describe(cutPath);
    if (owner.kind !== 'snapshot' || owner.purpose !== purpose || owner.uncertain || !isProbeablePid(owner.pid)
      || !owner.generation || !Number.isFinite(Date.parse(owner.startedAt)) || (owner.pid === process.pid && owner.generation === generation)
      || !/^[a-z0-9-]{1,100}$/i.test(owner.id) || !ownerGone(owner)) return null;
    return owner;
  };
  const retireDeadCut = owner => {
    // Two recovering processes can inspect the same nonce. Serialize retirement
    // for that nonce so the slower process can never unlink a replacement cut.
    const lock = join(directory, `retire-${owner.id}`);
    assertWrite(directory, 'snapshot cut retirement');
    try { io.mkdirSync(lock, { mode: 0o700 }); }
    catch (error) { if (error.code === 'EEXIST') return false; throw error; }
    try {
      if (deadCut(owner.purpose)?.id !== owner.id) return false;
      io.unlinkSync(join(cutPath, 'owner.json'));
      io.rmdirSync(cutPath);
      syncDir(directory);
      console.log(`🧹 Retired the snapshot cut of an interrupted ${owner.purpose}`);
      return true;
    } finally { io.rmdirSync(lock); }
  };
  const createdBefore = (path, cutoff) => {
    const stats = io.lstatSync(path, { throwIfNoEntry: false });
    return stats?.isDirectory() && (stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs) < cutoff;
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
      return await Promise.all(names.map(name => describeAsync(join(readers, name))));
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  return {
    deadCut, retireDeadCut, tryPublication, tryPublicationAsync, reserveCut, assertCutAvailable,
    publications, publicationsAsync, reclaimDeadPublications,
    cutPending: () => exists(cutPath),
    cutPendingAsync: () => existsAsync(cutPath),
    status: () => ({ cut: exists(cutPath) ? describe(cutPath) : null, publications: publications() }),
    statusAsync: async () => ({ cut: await existsAsync(cutPath) ? await describeAsync(cutPath) : null, publications: await publicationsAsync() }),
  };
}

let shared;
export const backupSharedAdmission = new Proxy({}, {
  get(_target, key) {
    shared ??= createBackupSharedAdmission(join(PATHS.data, 'backup-admission'));
    return shared[key];
  },
});
