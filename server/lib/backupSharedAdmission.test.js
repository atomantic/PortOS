import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as syncFs from 'node:fs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir, type as hostOsType, uptime } from 'node:os';
import { pinPlatform } from './testHelper.js';
import { join } from 'node:path';
import { once } from 'node:events';
import { createBackupSharedAdmission } from './backupSharedAdmission.js';
import { DISPOSABLE_ROOT_MARKER } from './dataRoot.js';
import { processStartedAt } from './processIdentity.js';

const roots = [];
const children = [];
const boundaryUrl = new URL('./backupSnapshotBoundary.js', import.meta.url).href;
const childSource = `
  import { writeFile, mkdir } from 'node:fs/promises';
  import { join } from 'node:path';
  const { withBackupAssetPublication, acquireBackupSnapshotCut } = await import(${JSON.stringify(boundaryUrl)});
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  process.on('message', message => { if (message === 'finish') finish(); });
  const root = process.env.PORTOS_DATA_ROOT;
  const mode = process.env.ADMISSION_TEST_MODE;
  process.send({ type: 'starting' });
  try {
    if (mode === 'publication' || mode === 'unadmitted') {
      const publish = mode === 'unadmitted' ? work => work() : withBackupAssetPublication;
      await publish(async () => {
        await writeFile(join(root, 'data', 'output.txt'), process.env.ADMISSION_TEST_VALUE);
        process.send({ type: 'entered' });
        await done;
        await writeFile(join(root, 'data', 'metadata.json'), JSON.stringify({ output: process.env.ADMISSION_TEST_VALUE }));
      }, { timeoutMs: Number(process.env.ADMISSION_TEST_TIMEOUT || 5000) });
    } else {
      const release = await acquireBackupSnapshotCut({ purpose: process.env.ADMISSION_TEST_MODE === 'backup' ? 'backup' : undefined, timeoutMs: Number(process.env.ADMISSION_TEST_TIMEOUT || 5000) });
      process.send({ type: 'entered', reclaimed: release.reclaimedLeases });
      await done;
      release();
      release(); // stale duplicate releases must be harmless
    }
    process.send({ type: 'finished' });
  } catch (error) { process.send({ type: 'rejected', code: error.code, message: error.message, blockers: error.blockers, owner: error.owner, recoveryPath: error.recoveryPath }); }
`;
const leasesDir = path => join(path, 'data/backup-admission/publications');
function trackSyncs() {
  const opened = new Map();
  const synced = [];
  const io = { ...syncFs,
    openSync(path, ...args) { const fd = syncFs.openSync(path, ...args); opened.set(fd, path); return fd; },
    fsyncSync(fd) { synced.push(opened.get(fd)); syncFs.fsyncSync(fd); },
  };
  return { io, synced };
}
// Seeds a lease the way an interrupted process would have left it. Never touches the real data/.
async function seedLease(path, { name = 'seeded', owner = {}, uncertain = false } = {}) {
  const dir = join(leasesDir(path), name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'owner.json'), JSON.stringify({ version: 1, id: `id-${name}`, generation: 'g', pid: process.pid,
    kind: 'publication', startedAt: new Date().toISOString(), ...owner }) + '\n');
  if (uncertain) await writeFile(join(dir, 'uncertain'), 'x');
  return dir;
}
// A PID that is provably gone: a child that has already exited.
async function deadPid() {
  const child = spawn(process.execPath, ['-e', '']);
  const exited = once(child, 'exit');
  await exited;
  return child.pid;
}
async function root() {
  const path = await mkdtemp(join(tmpdir(), 'backup-shared-race-'));
  roots.push(path);
  await mkdir(join(path, 'data'));
  // A checkout under data/cos/worktrees refuses a live PORTOS_DATA_ROOT pin; the
  // marker declares this throwaway root disposable so the child honors it there too.
  await writeFile(join(path, DISPOSABLE_ROOT_MARKER), '');
  return path;
}
function worker(path, mode, value = '', timeout = 5000) {
  const env = { ...process.env, PORTOS_DATA_ROOT: path, ADMISSION_TEST_MODE: mode,
    ADMISSION_TEST_VALUE: value, ADMISSION_TEST_TIMEOUT: String(timeout) };
  // These are real Node children, not Vitest workers; keep their filesystem
  // rooted at the private install above and do not inherit a runner identity.
  delete env.VITEST; delete env.VITEST_WORKER_ID; delete env.VITEST_POOL_ID;
  const proc = spawn(process.execPath, ['--input-type=module', '-e', childSource], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  children.push(proc);
  const messages = [];
  let stderr = '';
  proc.stderr.on('data', data => { stderr += data; });
  proc.on('message', message => messages.push(message));
  return { proc, messages,
    async next(type) {
      await vi.waitFor(() => {
        if (proc.exitCode !== null) throw new Error(`Child exited ${proc.exitCode}: ${stderr}`);
        expect(messages.some(message => message.type === type), stderr).toBe(true);
      }, { timeout: 10000, interval: 10 });
      return messages.find(message => message.type === type);
    },
    finish: () => proc.send('finish'),
    async crash() { const exited = once(proc, 'exit'); proc.kill('SIGKILL'); await exited; },
  };
}
afterEach(async () => {
  await Promise.all(children.splice(0).map(async proc => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = once(proc, 'exit'); proc.kill('SIGKILL'); await exited;
  }));
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('shared snapshot admission between real server and runner processes', () => {
  it('drains the file/metadata pair and excludes a later process through the cut', async () => {
    const path = await root();
    const first = worker(path, 'publication', 'first');
    await first.next('entered');
    const cut = worker(path, 'cut');
    await cut.next('starting');
    await vi.waitFor(() => expect(existsSync(join(path, 'data/backup-admission/cut/owner.json'))).toBe(true));
    expect(cut.messages.some(message => message.type === 'entered')).toBe(false);
    const later = worker(path, 'publication', 'later');
    await later.next('starting');
    first.finish();
    await first.next('finished');
    await cut.next('entered');
    expect(await readFile(join(path, 'data/output.txt'), 'utf8')).toBe('first');
    expect(JSON.parse(await readFile(join(path, 'data/metadata.json'), 'utf8'))).toEqual({ output: 'first' });
    expect(later.messages.some(message => message.type === 'entered')).toBe(false);
    cut.finish();
    await cut.next('finished');
    await later.next('entered');
    later.finish();
    await later.next('finished');
    expect(JSON.parse(await readFile(join(path, 'data/metadata.json'), 'utf8'))).toEqual({ output: 'later' });
  });

  it('negative control: a nonparticipating process can change the copied pair under a cut', async () => {
    const path = await root();
    const writer = worker(path, 'unadmitted', 'uncoordinated');
    await writer.next('entered');
    const cut = worker(path, 'cut');
    await cut.next('entered');
    expect(existsSync(join(path, 'data/metadata.json'))).toBe(false);
    writer.finish();
    await writer.next('finished');
    expect(JSON.parse(await readFile(join(path, 'data/metadata.json'), 'utf8'))).toEqual({ output: 'uncoordinated' });
    cut.finish();
    await cut.next('finished');
  });

  it('persists newly created control ancestors before admitting a first publication', async () => {
    const path = await root();
    const directory = join(path, 'data/backup-admission');
    const { io, synced } = trackSyncs();
    const admission = createBackupSharedAdmission(directory, { io });
    const lease = admission.tryPublication();
    lease.release();
    expect(synced).toEqual(hostOsType() === 'Windows_NT' ? [] : [leasesDir(path), directory, join(path, 'data')]);
    synced.length = 0;
    admission.tryPublication().release();
    expect(synced).toEqual([]);
  });

  it('keeps real filesystem durability when a caller pins the opposite platform', async () => {
    const path = await root();
    const directory = join(path, 'data/backup-admission');
    const nativeWindows = hostOsType() === 'Windows_NT';
    const { io, synced } = trackSyncs();
    const restorePlatform = pinPlatform(nativeWindows ? 'darwin' : 'win32');
    try {
      const admission = createBackupSharedAdmission(directory, { io });
      const lease = admission.tryPublication();
      synced.length = 0;
      const cut = admission.reserveCut();
      const prepared = join(directory, `cut-${cut.owner.id}`);
      expect(synced).toEqual([join(prepared, 'owner.json'), ...(nativeWindows ? [] : [prepared, directory, join(path, 'data')])]);
      expect(admission.status().publications).toHaveLength(1);
      lease.release();
      expect(admission.status().publications).toHaveLength(0);
      synced.length = 0;
      cut.release();
      expect(synced).toEqual(nativeWindows ? [] : [directory]);
      expect(admission.status().cut).toBeNull();
      const uncertain = admission.tryPublication();
      synced.length = 0;
      uncertain.markUncertain();
      expect(synced).toEqual([join(uncertain.path, 'uncertain'), ...(nativeWindows ? [] : [uncertain.path, leasesDir(path), directory, join(path, 'data')])]);
    } finally { restorePlatform(); }
  });

  it('reclaims the lease of a killed writer at the next cut and reports it', async () => {
    const path = await root();
    const writer = worker(path, 'publication', 'half pair');
    await writer.next('entered');
    await writer.crash();
    expect(readdirSync(leasesDir(path))).toHaveLength(1);
    const cut = worker(path, 'cut');
    expect(await cut.next('entered')).toMatchObject({ reclaimed: 1 });
    expect(readdirSync(leasesDir(path))).toEqual([]);
    cut.finish();
    await cut.next('finished');
    // A later cut finds nothing left to retire.
    const again = worker(path, 'cut');
    expect(await again.next('entered')).toMatchObject({ reclaimed: 0 });
    again.finish();
    await again.next('finished');
  });

  it('retires dead-PID leases, with or without a recorded process start', async () => {
    const path = await root();
    const pid = await deadPid();
    await seedLease(path, { name: 'modern', owner: { pid, processStartedAt: Date.now() - 60_000 } });
    await seedLease(path, { name: 'legacy', owner: { pid } });
    const cut = worker(path, 'cut');
    expect(await cut.next('entered')).toMatchObject({ reclaimed: 2 });
    expect(readdirSync(leasesDir(path))).toEqual([]);
    cut.finish();
    await cut.next('finished');
  });

  it('retires a lease whose PID was reused by a process that started at another time', async () => {
    const path = await root();
    await seedLease(path, { owner: { pid: process.pid, processStartedAt: processStartedAt(process.pid) - 3_600_000 } });
    const cut = worker(path, 'cut');
    expect(await cut.next('entered')).toMatchObject({ reclaimed: 1 });
    cut.finish();
    await cut.next('finished');
  });

  it('reclaims plain pre-boot directories even with missing or unreadable owners', async () => {
    const path = await root();
    const boot = Date.now() - uptime() * 1000;
    const old = boot - 120_000;
    const recent = Date.now();
    const readable = await seedLease(path, { name: 'readable' });
    const empty = await seedLease(path, { name: 'empty' });
    const torn = await seedLease(path, { name: 'torn' });
    const missing = join(leasesDir(path), 'missing');
    await mkdir(missing);
    const uncertain = await seedLease(path, { name: 'uncertain', uncertain: true });
    const fresh = await seedLease(path, { name: 'fresh' });
    const margin = await seedLease(path, { name: 'margin' });
    await writeFile(join(empty, 'owner.json'), '');
    for (const dir of [torn, uncertain, fresh, margin]) await writeFile(join(dir, 'owner.json'), '{broken');
    const timestamps = new Map([
      [readable, { birthtimeMs: old, mtimeMs: recent }],
      [empty, { birthtimeMs: old, mtimeMs: recent }],
      [torn, { birthtimeMs: 0, mtimeMs: old }],
      [missing, { birthtimeMs: old, mtimeMs: recent }],
      [uncertain, { birthtimeMs: old, mtimeMs: recent }],
      [fresh, { birthtimeMs: recent, mtimeMs: old }],
      [margin, { birthtimeMs: boot - 30_000, mtimeMs: old }],
    ]);
    const io = { ...syncFs,
      lstatSync(path, options) {
        const stats = syncFs.lstatSync(path, options);
        return stats && Object.assign(stats, timestamps.get(path));
      },
    };
    const admission = createBackupSharedAdmission(join(path, 'data/backup-admission'), { io });
    const cut = admission.reserveCut();
    try {
      expect(admission.reclaimDeadPublications()).toHaveLength(4);
      expect(readdirSync(leasesDir(path)).sort()).toEqual(['fresh', 'margin', 'uncertain']);
      expect(admission.publications()).toContainEqual({ path: uncertain, unreadable: true, uncertain: true });
      expect(await readFile(join(uncertain, 'uncertain'), 'utf8')).toBe('x');
    } finally { cut.release(); }
  });

  it('never retires a live writer: matching start, or a legacy lease with a live PID, still blocks', async () => {
    const path = await root();
    const live = await seedLease(path, { name: 'live', owner: { pid: process.pid, processStartedAt: processStartedAt(process.pid) } });
    const legacy = await seedLease(path, { name: 'legacy', owner: { pid: process.pid } });
    const cut = worker(path, 'cut', '', 50);
    const rejected = await cut.next('rejected');
    expect(rejected).toMatchObject({ code: 'BACKUP_SNAPSHOT_BUSY', blockers: [expect.objectContaining({ pid: process.pid }), expect.objectContaining({ pid: process.pid })] });
    expect(rejected.message).toContain(live);
    expect(rejected.message).toContain(legacy);
    expect(readdirSync(leasesDir(path)).sort()).toEqual(['legacy', 'live']);
    expect(existsSync(join(path, 'data/backup-admission/cut'))).toBe(false);
  });

  it('keeps an uncertain lease from a dead owner blocking and names its path in the refusal', async () => {
    const path = await root();
    const dir = await seedLease(path, { owner: { pid: await deadPid() }, uncertain: true });
    const unreadable = join(leasesDir(path), 'broken');
    await mkdir(unreadable);
    await writeFile(join(unreadable, 'owner.json'), '{broken');
    const cut = worker(path, 'cut', '', 50);
    const rejected = await cut.next('rejected');
    expect(rejected.code).toBe('BACKUP_SNAPSHOT_BUSY');
    expect(rejected.message).toContain(dir);
    expect(rejected.message).toContain('uncertain');
    expect(rejected.message).toContain(unreadable);
    expect(rejected.message).toContain('docs/BACKUP.md#interrupted-ownership-recovery');
    expect(readdirSync(leasesDir(path)).sort()).toEqual(['broken', 'seeded']);
  });

  it('records the process start in new leases and decides ownership through injected probes', async () => {
    const path = await root();
    const directory = join(path, 'data/backup-admission');
    const probes = { liveness: vi.fn(() => 'alive'), startedAt: vi.fn(() => 1000) };
    const admission = createBackupSharedAdmission(directory, probes);
    const lease = admission.tryPublication();
    expect(lease.owner.processStartedAt).toBe(1000);
    expect(admission.reclaimDeadPublications()).toEqual([]);
    probes.startedAt.mockImplementation(pid => (pid === process.pid ? 1000 : null));
    expect(admission.reclaimDeadPublications()).toEqual([]);
    probes.startedAt.mockReturnValue(2000);
    expect(admission.reclaimDeadPublications()).toEqual([expect.objectContaining({ pid: process.pid })]);
    expect(admission.publications()).toEqual([]);
    // A probe that cannot read the start never reads as death.
    const unprobed = createBackupSharedAdmission(directory, { liveness: () => 'alive', startedAt: () => null });
    const second = unprobed.tryPublication();
    expect(second.owner.processStartedAt).toBeUndefined();
    expect(unprobed.reclaimDeadPublications()).toEqual([]);
    second.release();
  });

  it('preserves a crashed cut instead of letting another process steal it', async () => {
    const path = await root();
    const owner = worker(path, 'cut');
    await owner.next('entered');
    await owner.crash();
    const contender = worker(path, 'cut');
    expect(await contender.next('rejected')).toMatchObject({ code: 'BACKUP_SNAPSHOT_BUSY', message: expect.stringContaining('reconcile the interrupted backup or restore') });
    const gate = JSON.parse(await readFile(join(path, 'data/backup-admission/cut/owner.json'), 'utf8'));
    expect(gate.pid).toBe(owner.proc.pid);
    const writer = worker(path, 'publication', 'must not write', 50);
    expect(await writer.next('rejected')).toMatchObject({ code: 'BACKUP_SNAPSHOT_BUSY',
      owner: { id: gate.id, pid: owner.proc.pid }, recoveryPath: join(path, 'data/backup-admission/cut') });
    expect(writer.messages.some(message => message.type === 'entered')).toBe(false);
    expect(existsSync(join(path, 'data/output.txt'))).toBe(false);
    expect(JSON.parse(await readFile(join(path, 'data/backup-admission/cut/owner.json'), 'utf8'))).toEqual(gate);
  });

  it.each(['reserve', 'release', 'retire'])('leaves no cut that nobody owns when the process dies at any step of a %s', async operation => {
    const options = { liveness: () => 'dead', startedAt: () => 1 };
    // Every later call fails too: a dead process does not run its own error handling.
    let callsLeft = Infinity;
    const io = Object.fromEntries(Object.entries(syncFs).map(([name, value]) => [name, typeof value !== 'function' ? value : (...args) => {
      if (callsLeft <= 0) throw Object.assign(new Error('killed'), { code: 'KILLED' });
      callsLeft -= 1;
      return value(...args);
    }]));
    let kills = 0;
    for (let survived = false; !survived;) {
      const directory = join(await root(), 'data/backup-admission');
      callsLeft = Infinity;
      const victim = createBackupSharedAdmission(directory, { ...options, io });
      let work = () => victim.reserveCut('restore');
      if (operation === 'release') { const cut = work(); work = () => cut.release(); }
      if (operation === 'retire') {
        createBackupSharedAdmission(directory, options).reserveCut('restore');
        work = () => victim.retireDeadCut(victim.deadCut('restore'));
      }
      callsLeft = kills;
      try { work(); survived = true; }
      catch { kills += 1; }

      const next = createBackupSharedAdmission(directory, options);
      const dead = next.deadCut('restore');
      expect(next.cutPending()).toBe(dead !== null);
      if (dead) expect(next.retireDeadCut(dead)).toBe(true);
      next.reserveCut('restore').release();
      expect(next.tryPublication().active).toBe(true);
    }
    expect(kills).toBeGreaterThan(3);
  });

  it('takes the empty cut folder that an earlier version left behind', async () => {
    const directory = join(await root(), 'data/backup-admission');
    await mkdir(join(directory, 'cut'), { recursive: true });
    const admission = createBackupSharedAdmission(directory);
    admission.tryPublication().release();
    admission.reserveCut('backup').release();
    expect(readdirSync(directory)).toEqual(['publications']);
  });

  it('retires a dead cut once, and never a cut that replaced it', async () => {
    const directory = join(await root(), 'data/backup-admission');
    const options = { liveness: () => 'dead', startedAt: () => 1 };
    createBackupSharedAdmission(directory, options).reserveCut('backup');
    const fast = createBackupSharedAdmission(directory, options);
    let replacement;
    // The slower process has read the dead owner. The faster one retires it and cuts before the rename.
    const slow = createBackupSharedAdmission(directory, { ...options, io: { ...syncFs, renameSync(...args) {
      if (!replacement) {
        fast.retireDeadCut(fast.deadCut('backup'));
        replacement = fast.reserveCut('backup');
      }
      return syncFs.renameSync(...args);
    } } });
    expect(slow.retireDeadCut(slow.deadCut('backup'))).toBe(false);
    expect(slow.status().cut.id).toBe(replacement.owner.id);
  });

  it('admits a waiting writer after a backup owning the cut exits', async () => {
    const path = await root();
    const cut = worker(path, 'backup');
    await cut.next('entered');
    const writer = worker(path, 'publication', 'recovered');
    await writer.next('starting');
    expect(writer.messages.some(message => message.type === 'entered')).toBe(false);
    await cut.crash();
    await writer.next('entered');
    writer.finish();
    await writer.next('finished');
    expect(existsSync(join(path, 'data/backup-admission/cut'))).toBe(false);
  });

  it.each(['restore', 'restore-db', 'restore-recovery', 'maintenance', undefined])('keeps a dead %s cut held', async purpose => {
    const path = await root();
    const admission = createBackupSharedAdmission(join(path, 'data/backup-admission'), { liveness: () => 'dead' });
    admission.reserveCut(purpose);
    expect(admission.deadCut('backup')).toBe(null);
    expect(admission.tryPublication()).toBe(null);
  });

  it('refuses a child publication after bounded wait on corrupt cut ownership without changing it', async () => {
    const path = await root();
    const cutPath = join(path, 'data/backup-admission/cut');
    await mkdir(cutPath, { recursive: true });
    await writeFile(join(cutPath, 'owner.json'), '{broken');
    const writer = worker(path, 'publication', 'must not write', 50);
    expect(await writer.next('rejected')).toMatchObject({ code: 'BACKUP_SNAPSHOT_BUSY',
      owner: { path: cutPath, unreadable: true }, recoveryPath: cutPath });
    expect(writer.messages.some(message => message.type === 'entered')).toBe(false);
    expect(existsSync(join(path, 'data/output.txt'))).toBe(false);
    expect(await readFile(join(cutPath, 'owner.json'), 'utf8')).toBe('{broken');
  });

  it('fails closed on unreadable ownership and refuses a stale release', async () => {
    const path = await root();
    const directory = join(path, 'data/backup-admission');
    const admission = createBackupSharedAdmission(directory);
    const cut = admission.reserveCut();
    await writeFile(join(directory, 'cut/owner.json'), '{broken');
    expect(() => cut.release()).toThrow('ownership changed');
    expect(() => admission.reserveCut()).toThrow('already owned');
    expect(admission.tryPublication()).toBe(null);
    expect(admission.status().cut).toMatchObject({ unreadable: true });
  });

  it('acquires, releases, and marks leases uncertain via async fs/promises without sync syscalls', async () => {
    const path = await root();
    const directory = join(path, 'data/backup-admission');
    const fsPromises = await import('node:fs/promises');
    const synced = [];
    const ioPromises = {
      ...fsPromises,
      async open(filePath, ...args) {
        const handle = await fsPromises.open(filePath, ...args);
        const origSync = handle.sync.bind(handle);
        handle.sync = async () => { synced.push(filePath); return origSync(); };
        return handle;
      },
    };
    const syncSpy = vi.fn(() => { throw new Error('unexpected sync syscall'); });
    const io = {
      ...syncFs,
      promises: ioPromises,
      lstatSync: syncSpy,
      mkdirSync: syncSpy,
      openSync: syncSpy,
      writeFileSync: syncSpy,
      fsyncSync: syncSpy,
      unlinkSync: syncSpy,
      rmdirSync: syncSpy,
    };
    const admission = createBackupSharedAdmission(directory, { io, ioPromises });
    expect(await admission.cutPendingAsync()).toBe(false);
    const lease = await admission.tryPublicationAsync();
    expect(lease.active).toBe(true);
    expect((await admission.statusAsync()).publications).toHaveLength(1);
    await lease.releaseAsync();
    expect(lease.active).toBe(false);
    expect((await admission.statusAsync()).publications).toHaveLength(0);

    // Durable markUncertainAsync syncs the marker file and full ancestry including `readers` for non-durable publication leases
    const uncertainLease = await admission.tryPublicationAsync();
    synced.length = 0;
    await uncertainLease.markUncertainAsync();
    const nativeWindows = hostOsType() === 'Windows_NT';
    expect(synced).toEqual([
      join(uncertainLease.path, 'uncertain'),
      ...(nativeWindows ? [] : [uncertainLease.path, leasesDir(path), directory, join(path, 'data')]),
    ]);
    expect((await admission.statusAsync()).publications).toEqual([
      expect.objectContaining({ id: uncertainLease.owner.id, uncertain: true }),
    ]);
    expect(syncSpy).not.toHaveBeenCalled();

    // Durable snapshot cut leases sync their own ancestry (`cut -> backup-admission -> data`) without `readers`
    const cutAdmission = createBackupSharedAdmission(directory, { io: syncFs, ioPromises });
    const cutLease = cutAdmission.reserveCut('backup');
    synced.length = 0;
    await cutLease.markUncertainAsync();
    expect(synced).toEqual([
      join(cutLease.path, 'uncertain'),
      ...(nativeWindows ? [] : [cutLease.path, directory, join(path, 'data')]),
    ]);
    expect((await cutAdmission.statusAsync()).cut).toMatchObject({ id: cutLease.owner.id, uncertain: true });
  });

  it('does not spuriously block tryPublicationAsync when a cut releases between existsAsync and allowCutId/describeAsync', async () => {
    const path = await root();
    const directory = join(path, 'data/backup-admission');
    const cutPath = join(directory, 'cut');
    const fsPromises = await import('node:fs/promises');
    let onCutSeen = null;
    let releaseCutSeen = null;
    const ioPromises = {
      ...fsPromises,
      async lstat(target, ...args) {
        const stats = await fsPromises.lstat(target, ...args);
        if (target === join(cutPath, 'owner.json') && onCutSeen) {
          const notify = onCutSeen;
          onCutSeen = null;
          notify();
          await releaseCutSeen;
        }
        return stats;
      },
    };
    const admission = createBackupSharedAdmission(directory, { io: syncFs, ioPromises });

    // Case 1: cut releases and allowCutId clears to null before cutBlocksAsync resumes
    const cut1 = admission.reserveCut('backup');
    let allowedId = cut1.owner.id;
    let seenResolve;
    const seen = new Promise(resolve => { seenResolve = resolve; });
    let resumeResolve;
    releaseCutSeen = new Promise(resolve => { resumeResolve = resolve; });
    onCutSeen = seenResolve;

    const pub1 = admission.tryPublicationAsync({ allowCutId: () => allowedId });
    await seen;
    cut1.release();
    allowedId = null;
    resumeResolve();
    const lease1 = await pub1;
    expect(lease1).not.toBeNull();
    expect(lease1.active).toBe(true);
    await lease1.releaseAsync();

    // Case 2: cut releases after allowCutId matches, before describeAsync reads owner.json
    const cut2 = admission.reserveCut('backup');
    const cut2Id = cut2.owner.id;
    let seen2Resolve;
    const seen2 = new Promise(resolve => { seen2Resolve = resolve; });
    let resume2Resolve;
    releaseCutSeen = new Promise(resolve => { resume2Resolve = resolve; });
    onCutSeen = seen2Resolve;

    const pub2 = admission.tryPublicationAsync({ allowCutId: () => cut2Id });
    await seen2;
    cut2.release();
    resume2Resolve();
    const lease2 = await pub2;
    expect(lease2).not.toBeNull();
    expect(lease2.active).toBe(true);
    await lease2.releaseAsync();
  });

  it('reclaimDeadPublicationsAsync deduplicates repeated PIDs, bounds concurrency, preserves uncertain/live leases, and avoids sync syscalls', async () => {
    const path = await root();
    const directory = join(path, 'data/backup-admission');
    const fsPromises = await import('node:fs/promises');
    const boot = Date.now() - uptime() * 1000;
    const old = boot - 120_000;
    const recent = Date.now();

    // 4 leases sharing PID 1001 (reused: recorded 1000, probed 2000 -> reclaimed, probed ONCE)
    for (let i = 0; i < 4; i++) {
      await seedLease(path, { name: `shared-reused-${i}`, owner: { pid: 1001, processStartedAt: 1000 } });
    }
    // 10 leases with distinct live PIDs 2001..2010 (all live with matching start -> kept, probed concurrently with bound)
    for (let i = 1; i <= 10; i++) {
      await seedLease(path, { name: `distinct-live-${i}`, owner: { pid: 2000 + i, processStartedAt: 5000 } });
    }
    // 1 uncertain lease with dead PID -> must be preserved
    const uncertainDead = await seedLease(path, { name: 'uncertain-dead', owner: { pid: 9001, processStartedAt: 1000 }, uncertain: true });
    // 1 lease whose probe fails/returns null -> fail-closed, preserved
    await seedLease(path, { name: 'probe-null', owner: { pid: 3001, processStartedAt: 1000 } });
    // 1 lease whose probe rejects -> fail-closed, preserved
    await seedLease(path, { name: 'probe-reject', owner: { pid: 3002, processStartedAt: 1000 } });
    // 1 dead-PID lease -> reclaimed without calling startedAtAsync
    await seedLease(path, { name: 'dead-pid', owner: { pid: 9002, processStartedAt: 1000 } });
    // 1 pre-boot unreadable lease -> reclaimed without probing
    const preBootBroken = await seedLease(path, { name: 'preboot-broken' });
    await writeFile(join(preBootBroken, 'owner.json'), '{broken');
    // 1 recent unreadable lease -> preserved
    const recentBroken = await seedLease(path, { name: 'recent-broken' });
    await writeFile(join(recentBroken, 'owner.json'), '{broken');

    const timestamps = new Map([
      [preBootBroken, { birthtimeMs: old, mtimeMs: recent }],
      [recentBroken, { birthtimeMs: recent, mtimeMs: recent }],
    ]);
    const ioPromises = {
      ...fsPromises,
      async lstat(target, ...args) {
        const stats = await fsPromises.lstat(target, ...args);
        return Object.assign(stats, timestamps.get(target));
      },
    };
    const syncSpy = vi.fn(() => { throw new Error('unexpected sync syscall'); });
    const io = {
      ...syncFs,
      promises: ioPromises,
      lstatSync: syncSpy,
      readdirSync: syncSpy,
      readFileSync: syncSpy,
      rmSync: syncSpy,
      rmdirSync: syncSpy,
    };
    const syncStartedAt = vi.fn(() => { throw new Error('unexpected sync startedAt'); });
    let activeProbes = 0;
    let maxActiveProbes = 0;
    const probeCounts = new Map();
    const startedAtAsync = vi.fn(async pid => {
      probeCounts.set(pid, (probeCounts.get(pid) ?? 0) + 1);
      activeProbes += 1;
      maxActiveProbes = Math.max(maxActiveProbes, activeProbes);
      await new Promise(resolve => setTimeout(resolve, 10));
      activeProbes -= 1;
      if (pid === 1001) return 2000;
      if (pid === 3001) return null;
      if (pid === 3002) throw new Error('probe timeout');
      return 5000;
    });
    const liveness = vi.fn(pid => (pid === 9001 || pid === 9002 ? 'dead' : 'alive'));

    const admission = createBackupSharedAdmission(directory, { io, ioPromises, liveness, startedAt: syncStartedAt, startedAtAsync });
    const reclaimed = await admission.reclaimDeadPublicationsAsync();

    // 4 shared-reused + 1 dead-pid + 1 preboot-broken = 6 reclaimed
    expect(reclaimed).toHaveLength(6);
    // Repeated PID 1001 probed exactly once; dead PID 9002 and uncertain PID 9001 not probed at all
    expect(probeCounts.get(1001)).toBe(1);
    expect(probeCounts.has(9001)).toBe(false);
    expect(probeCounts.has(9002)).toBe(false);
    // Bounded concurrency across 13 distinct live PIDs: concurrent (> 1) and bounded (<= 8)
    expect(maxActiveProbes).toBeGreaterThan(1);
    expect(maxActiveProbes).toBeLessThanOrEqual(8);
    // Uncertain, live, fail-closed, and recent unreadable leases remain
    const remaining = readdirSync(leasesDir(path)).sort();
    expect(remaining).toContain('uncertain-dead');
    expect(remaining).toContain('probe-null');
    expect(remaining).toContain('probe-reject');
    expect(remaining).toContain('recent-broken');
    expect(remaining).toContain('distinct-live-1');
    expect(await readFile(join(uncertainDead, 'uncertain'), 'utf8')).toBe('x');
    expect(syncSpy).not.toHaveBeenCalled();
    expect(syncStartedAt).not.toHaveBeenCalled();
  });

  it('deadCutAsync probes asynchronously without sync syscalls and fails closed on probe errors', async () => {
    const path = await root();
    const directory = join(path, 'data/backup-admission');
    const fsPromises = await import('node:fs/promises');
    const seeder = createBackupSharedAdmission(directory, { startedAt: () => 1000 });
    const cut = seeder.reserveCut('backup');

    const syncSpy = vi.fn(() => { throw new Error('unexpected sync syscall'); });
    const syncStartedAt = vi.fn(() => { throw new Error('unexpected sync startedAt'); });
    const io = {
      ...syncFs,
      promises: fsPromises,
      lstatSync: syncSpy,
      readFileSync: syncSpy,
    };

    // Live matching start -> null
    const liveAdmission = createBackupSharedAdmission(directory, {
      io, ioPromises: fsPromises, liveness: () => 'alive', startedAt: syncStartedAt, startedAtAsync: async () => 1000,
    });
    expect(await liveAdmission.deadCutAsync('backup')).toBeNull();

    // Probe returns null or rejects -> fail-closed (null)
    const nullAdmission = createBackupSharedAdmission(directory, {
      io, ioPromises: fsPromises, liveness: () => 'alive', startedAt: syncStartedAt, startedAtAsync: async () => null,
    });
    expect(await nullAdmission.deadCutAsync('backup')).toBeNull();

    const errorAdmission = createBackupSharedAdmission(directory, {
      io, ioPromises: fsPromises, liveness: () => 'alive', startedAt: syncStartedAt, startedAtAsync: async () => { throw new Error('timeout'); },
    });
    expect(await errorAdmission.deadCutAsync('backup')).toBeNull();

    // Recycled PID (start changed) -> dead owner returned for matching purpose, null for wrong purpose
    const recycledAdmission = createBackupSharedAdmission(directory, {
      io, ioPromises: fsPromises, liveness: () => 'alive', startedAt: syncStartedAt, startedAtAsync: async () => 2000,
    });
    expect(await recycledAdmission.deadCutAsync('restore')).toBeNull();
    expect(await recycledAdmission.deadCutAsync('backup')).toMatchObject({ id: cut.owner.id, purpose: 'backup' });

    expect(syncSpy).not.toHaveBeenCalled();
    expect(syncStartedAt).not.toHaveBeenCalled();
    cut.release();
  });

  it('bounds concurrent lstat/readFile calls in publicationsAsync and reclaimDeadPublicationsAsync while preserving order and nonce/uncertain checks', async () => {
    const path = await root();
    const directory = join(path, 'data/backup-admission');
    const fsPromises = await import('node:fs/promises');
    const totalLeases = 32;
    for (let i = 0; i < totalLeases; i++) {
      const name = `lease-${String(i).padStart(2, '0')}`;
      const dir = await seedLease(path, {
        name,
        owner: { pid: 4000 + i, processStartedAt: 1000 },
        uncertain: i === 3 || i === 11,
      });
      if (i === 7 || i === 11) await writeFile(join(dir, 'owner.json'), '{broken');
    }

    let readdirOrder = [];
    let activeLstats = 0;
    let maxActiveLstats = 0;
    let activeReads = 0;
    let maxActiveReads = 0;
    let activeFsOps = 0;
    let maxActiveFsOps = 0;
    const delayFor = target => {
      const match = /lease-(\d+)/.exec(target);
      const index = match ? Number(match[1]) : 0;
      // Make earlier leases resolve slower than later ones to verify output order preservation.
      return index % 2 === 0 ? 12 : 3;
    };
    const ioPromises = {
      ...fsPromises,
      async readdir(target, ...args) {
        const names = await fsPromises.readdir(target, ...args);
        if (target === leasesDir(path)) readdirOrder = [...names];
        return names;
      },
      async lstat(target, ...args) {
        activeLstats += 1;
        activeFsOps += 1;
        maxActiveLstats = Math.max(maxActiveLstats, activeLstats);
        maxActiveFsOps = Math.max(maxActiveFsOps, activeFsOps);
        try {
          await new Promise(resolve => setTimeout(resolve, 4));
          return await fsPromises.lstat(target, ...args);
        } finally {
          activeLstats -= 1;
          activeFsOps -= 1;
        }
      },
      async readFile(target, ...args) {
        activeReads += 1;
        activeFsOps += 1;
        maxActiveReads = Math.max(maxActiveReads, activeReads);
        maxActiveFsOps = Math.max(maxActiveFsOps, activeFsOps);
        try {
          await new Promise(resolve => setTimeout(resolve, delayFor(target)));
          return await fsPromises.readFile(target, ...args);
        } finally {
          activeReads -= 1;
          activeFsOps -= 1;
        }
      },
    };

    const admission = createBackupSharedAdmission(directory, {
      io: syncFs,
      ioPromises,
      liveness: () => 'alive',
      startedAtAsync: async pid => {
        // Mutate lease-00 (nonce changed) and lease-01 (marked uncertain) mid-reclamation
        // to confirm re-verification skips both before deletion.
        if (pid === 4000) {
          await writeFile(join(leasesDir(path), 'lease-00', 'owner.json'), JSON.stringify({
            version: 1, id: 'id-lease-00-replaced', generation: 'g', pid: 4000, kind: 'publication', startedAt: new Date().toISOString(),
          }) + '\n');
        }
        if (pid === 4001) {
          await writeFile(join(leasesDir(path), 'lease-01', 'uncertain'), 'x');
        }
        // Treat PIDs 4000..4005 as recycled (probed start != 1000); keep all others live.
        return pid <= 4005 ? 2000 : 1000;
      },
    });

    const leases = await admission.publicationsAsync();
    expect(leases).toHaveLength(totalLeases);
    expect(leases.map(lease => lease.path)).toEqual(readdirOrder.map(name => join(leasesDir(path), name)));
    expect(maxActiveReads).toBeGreaterThan(1);
    expect(maxActiveReads).toBeLessThanOrEqual(4);
    expect(maxActiveLstats).toBeGreaterThan(1);
    expect(maxActiveLstats).toBeLessThanOrEqual(4);
    expect(maxActiveFsOps).toBeLessThanOrEqual(4);

    const byName = new Map(leases.map(lease => [lease.path.slice(leasesDir(path).length + 1), lease]));
    expect(byName.get('lease-03')).toMatchObject({ id: 'id-lease-03', uncertain: true });
    expect(byName.get('lease-07')).toEqual({ path: join(leasesDir(path), 'lease-07'), unreadable: true });
    expect(byName.get('lease-11')).toEqual({ path: join(leasesDir(path), 'lease-11'), unreadable: true, uncertain: true });

    // Reclaim pass must also keep concurrent FS operations bounded and honor nonce/uncertain re-checks.
    maxActiveReads = 0;
    maxActiveLstats = 0;
    maxActiveFsOps = 0;
    const reclaimed = await admission.reclaimDeadPublicationsAsync();
    // PIDs 4000 (nonce replaced), 4001 (marked uncertain), 4003 (already uncertain) skipped;
    // only lease-02, lease-04, lease-05 are reclaimed.
    expect(reclaimed.map(lease => lease.id).sort()).toEqual(['id-lease-02', 'id-lease-04', 'id-lease-05']);
    expect(maxActiveReads).toBeLessThanOrEqual(4);
    expect(maxActiveLstats).toBeLessThanOrEqual(4);
    expect(maxActiveFsOps).toBeLessThanOrEqual(4);
    const remaining = readdirSync(leasesDir(path));
    expect(remaining).toContain('lease-00');
    expect(remaining).toContain('lease-01');
    expect(remaining).toContain('lease-03');
    expect(remaining).toContain('lease-07');
    expect(remaining).toContain('lease-11');
  });
});
