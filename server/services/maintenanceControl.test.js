import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync, watch } from 'node:fs';

const gate = vi.hoisted(() => ({ root: null, admission: null, notify: null }));
const resumeWork = vi.hoisted(() => ({ recover: vi.fn(async () => ({ checked: 0 })), queue: vi.fn(async () => {}), mind: vi.fn(async () => {}) }));
vi.mock('./cos/cos.js', () => ({ resumeDeferredCompletions: (...args) => resumeWork.recover(...args), dequeueNextTask: (...args) => resumeWork.queue(...args) }));
vi.mock('./persistent/persistentMindSupervisor.js', () => ({ recheckPersistentMindSchedule: (...args) => resumeWork.mind(...args) }));
// The contract is the service's response to journal invalidations, not native
// filesystem delivery timing. Keep the real journal and inject only its watcher.
vi.mock('node:fs', async original => {
  const actual = await original();
  const { EventEmitter } = await import('node:events');
  return { ...actual, watch: vi.fn((_path, notify) => {
    gate.notify = notify;
    const watcher = new EventEmitter();
    watcher.close = vi.fn();
    watcher.unref = vi.fn();
    return watcher;
  }) };
});
vi.mock('../lib/maintenanceAdmission.js', async () => {
  const actual = await vi.importActual('../lib/maintenanceAdmission.js');
  const fs = await import('node:fs');
  const { tmpdir: tmp } = await import('node:os');
  const { join: j } = await import('node:path');
  gate.root = fs.mkdtempSync(j(tmp(), 'maintenance-control-'));
  // This mock replaces the shared one that fixes free space, so fix it here too.
  const headroom = { bsize: 4096, bavail: 262144 };
  gate.admission = actual.createMaintenanceAdmission(gate.root, {
    io: { ...fs, statfsSync: () => headroom, promises: { ...fs.promises, statfs: async () => headroom } },
  });
  return { ...actual, maintenance: gate.admission };
});
import { bindMaintenanceIo, _getMaintenanceWatcher, resumeMaintenance, wakeAfterMaintenance } from './maintenanceControl.js';
import { createMaintenanceAdmission } from '../lib/maintenanceAdmission.js';

afterAll(() => {
  _getMaintenanceWatcher()?.close();
  rmSync(gate.root, { recursive: true, force: true });
});

const sent = [];
const io = recordingOperatorIo((name, payload) => sent.push({ name, payload }));
const count = name => sent.filter(e => e.name === name).length;
afterEach(() => {
  vi.useRealTimers();
  resumeWork.recover.mockReset().mockResolvedValue({ checked: 0 });
  resumeWork.queue.mockClear(); resumeWork.mind.mockClear();
});

describe('maintenance notifications', () => {
  it('keeps detailed invalidations but only pushes the coarse readiness projection when it changes', async () => {
    vi.useFakeTimers();
    bindMaintenanceIo(io);
    const maintenance = gate.admission;
    const statusSpy = vi.spyOn(maintenance, 'statusAsync');
    const measureDisk = vi.spyOn(maintenance, 'agentDiskPressureAsync');
    const drainPoll = async () => {
      // Both readiness inputs use real asynchronous filesystem I/O. The fake
      // debounce timer fires the read, but does not await its completion.
      await Promise.allSettled([...statusSpy.mock.results, ...measureDisk.mock.results].map(r => r.value));
      await Promise.resolve();
      await Promise.resolve();
    };
    const notifyJournalChange = async () => {
      const previousCount = sent.length;
      gate.notify('rename', 'state.json');
      await vi.advanceTimersByTimeAsync(99);
      expect(sent).toHaveLength(previousCount);
      await vi.advanceTimersByTimeAsync(1);
      await drainPoll();
    };
    expect(watch).toHaveBeenCalledWith(maintenance.directory, expect.any(Function));

    // Normal admit/settle churn rewrites the journal but not the banner projection.
    const op = maintenance.admit('agent', 'resource-that-must-not-leak');
    await notifyJournalChange();
    expect(count('maintenance:changed')).toBeGreaterThanOrEqual(1);
    expect(await op.finish()).toBe(true);
    expect(maintenance.status().blockers).toEqual([]);
    await notifyJournalChange();
    expect(count('maintenance:changed')).toBeGreaterThanOrEqual(2);
    expect(count('maintenance:readiness')).toBe(0);

    // Hold with a running operation: draining with a blocker count.
    const running = maintenance.admit('agent', 'resource-that-must-not-leak');
    maintenance.begin({ reason: 'Service work', owner: 'Operator' });
    await notifyJournalChange();
    await vi.waitFor(() => expect(count('maintenance:readiness')).toBe(1));
    expect(sent.find(e => e.name === 'maintenance:readiness').payload).toEqual({ state: 'draining', blockerCount: 1 });

    // Settling the blocker moves to ready (count no longer displayed).
    expect(await running.finish()).toBe(true);
    await notifyJournalChange();
    await vi.waitFor(() => expect(count('maintenance:readiness')).toBe(2));
    expect(sent.filter(e => e.name === 'maintenance:readiness')[1].payload).toEqual({ state: 'ready', blockerCount: 0 });

    // A separate journal writer releases the hold without this process's event bus.
    const { hold } = maintenance.status();
    const separateAdmission = createMaintenanceAdmission(gate.root);
    const waitingQueue = vi.fn();
    maintenance.events.on('changed', waitingQueue);
    try {
      separateAdmission.resume({ id: hold.id, revision: hold.revision });
      expect(waitingQueue).not.toHaveBeenCalled();
      await notifyJournalChange();
      await vi.waitFor(() => expect(count('maintenance:readiness')).toBe(3));
      expect(waitingQueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: 'normal' }));
    } finally {
      maintenance.events.off('changed', waitingQueue);
    }

    // Nothing private is broadcast.
    expect(JSON.stringify(sent)).not.toMatch(/resource-that-must-not-leak|pid|owner|hold/i);

    // External disk changes are observable even with no journal mutations.
    const journalEvents = count('maintenance:changed');
    measureDisk.mockResolvedValue('low');
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(sent.at(-1)).toEqual({ name: 'maintenance:readiness', payload: { state: 'normal', blockerCount: 0, agentDiskPressure: 'low' } }));
    await drainPoll();
    const callsAfterFirst = measureDisk.mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(measureDisk.mock.calls.length).toBeGreaterThan(callsAfterFirst));
    await drainPoll();
    expect(count('maintenance:readiness')).toBe(4);
    measureDisk.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(sent.at(-1)).toEqual({ name: 'maintenance:readiness', payload: { state: 'normal', blockerCount: 0 } }));
    await drainPoll();
    expect(count('maintenance:changed')).toBe(journalEvents);
    await vi.waitFor(() => expect(resumeWork.queue).toHaveBeenCalledOnce());

    // In-flight overlap guard skips subsequent 15s ticks while a disk check is pending.
    let resolvePending;
    measureDisk.mockClear().mockImplementation(() => new Promise(resolve => { resolvePending = resolve; }));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(measureDisk).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(measureDisk).toHaveBeenCalledTimes(1);
    resolvePending(null);
    await drainPoll();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(measureDisk).toHaveBeenCalledTimes(2);
    resolvePending(null);
    await drainPoll();
    measureDisk.mockRestore();
    statusSpy.mockRestore();
  });

  it('handles watcher error without throwing and recovers watching on next emit', async () => {
    const watcher = _getMaintenanceWatcher();
    expect(watcher).toBeDefined();
    expect(watcher.listenerCount('error')).toBe(1);

    // Emitting error should close watcher and not throw
    expect(() => {
      watcher.emit('error', new Error('EPERM: operation not permitted'));
    }).not.toThrow();

    expect(_getMaintenanceWatcher()).toBeNull();
    expect(watcher.close).toHaveBeenCalledOnce();

    // Re-arming through bindMaintenanceIo or emitChanges restores the watcher
    bindMaintenanceIo(io);
    expect(_getMaintenanceWatcher()).not.toBeNull();
  });
});


describe('maintenance completion recovery wake-up', () => {
  it('allows an owned wake to wait for and retry a Mind or completion failure', async () => {
    resumeWork.mind.mockRejectedValueOnce(new Error('mind unavailable'));
    await expect(wakeAfterMaintenance({ waitForCompletion: true })).rejects.toThrow('mind unavailable');
    expect(resumeWork.recover).toHaveBeenCalledOnce();
    expect(resumeWork.queue).toHaveBeenCalledOnce();
    await expect(wakeAfterMaintenance({ waitForCompletion: true })).resolves.toBeUndefined();
    expect(resumeWork.mind).toHaveBeenCalledTimes(2);
  });
  it('returns normal immediately, repairs before dequeue, and refuses duplicate stale resume without another attempt', async () => {
    const operation = gate.admission.admit('runner', 'historical-fixture');
    const { hold } = gate.admission.begin({ reason: 'fixture deployment', owner: 'fixture' });
    let finish;
    resumeWork.recover.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const status = await resumeMaintenance({ id: hold.id, revision: hold.revision });
    expect(status.state).toBe('normal');
    expect(status.blockers).toHaveLength(1);
    expect(resumeWork.recover).toHaveBeenCalledOnce();
    expect(resumeWork.queue).not.toHaveBeenCalled();
    await expect(resumeMaintenance({ id: hold.id, revision: hold.revision })).rejects.toMatchObject({ code: 'MAINTENANCE_STALE' });
    expect(resumeWork.recover).toHaveBeenCalledOnce();
    finish({ checked: 3 });
    await vi.waitFor(() => expect(resumeWork.queue).toHaveBeenCalledOnce());
    expect(resumeWork.mind).toHaveBeenCalledOnce();
    expect(gate.admission.status().blockers).toHaveLength(1);
    await operation.finish();
  });

  it('reports a repair failure without holding maintenance or hiding the queue forever', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { hold } = gate.admission.begin({ reason: 'fixture deployment', owner: 'fixture' });
    resumeWork.recover.mockRejectedValue(new Error('fixture replay failure'));
    expect((await resumeMaintenance({ id: hold.id, revision: hold.revision })).state).toBe('normal');
    await vi.waitFor(() => expect(resumeWork.queue).toHaveBeenCalledOnce());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('fixture replay failure'));
    warn.mockRestore();
  });
});

describe('maintenance watcher re-arm from the readiness tick', () => {
  // The 15 s disk tick is created once per module instance under whichever clock
  // is active then. Load a fresh instance so this block owns its fake clock.
  let bind; let getWatcher; let fsWatch; let statusSpies = [];
  const failWatch = () => fsWatch.mockImplementationOnce(() => { throw new Error('ENOSPC: no inotify watches'); });
  // Status reads resolve in microtasks so fake-timer ticks settle deterministically.
  const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const tick = async () => { await vi.advanceTimersByTimeAsync(15_000); await flush(); };
  beforeEach(async () => {
    vi.resetModules();
    ({ bindMaintenanceIo: bind, _getMaintenanceWatcher: getWatcher } = await import('./maintenanceControl.js'));
    ({ watch: fsWatch } = await import('node:fs'));
    const admission = gate.admission;
    statusSpies = [
      vi.spyOn(admission, 'statusAsync').mockImplementation(async () => admission.status()),
      vi.spyOn(admission, 'agentDiskPressureAsync').mockImplementation(async () => admission.agentDiskPressure()),
    ];
    vi.useFakeTimers();
    bind(io);
  });
  afterEach(() => { for (const spy of statusSpies) spy.mockRestore(); });

  it('re-attaches a lost watcher on the next 15 s tick and logs the outage and recovery once', async () => {
    const lostWatcher = getWatcher();
    expect(lostWatcher).not.toBeNull();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    lostWatcher.emit('error', new Error('EPERM: operation not permitted'));
    expect(getWatcher()).toBeNull();

    // First two ticks: attach fails. The poll survives and logs nothing new.
    failWatch();
    failWatch();
    await tick();
    await tick();
    expect(getWatcher()).toBeNull();
    // The error event already logged this outage; failed retries stay silent.
    expect(error).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('watcher error'));

    // Third tick re-attaches without any manual bindMaintenanceIo call.
    await tick();
    expect(getWatcher()).not.toBeNull();
    expect(error).toHaveBeenCalledOnce();
    expect(log.mock.calls.filter(([line]) => String(line).includes('re-attached'))).toHaveLength(1);
    error.mockRestore();
    log.mockRestore();
  });

  it('emits a cross-process change that happened during the outage once, and only when status moved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const waiting = vi.fn();
    gate.admission.events.on('changed', waiting);
    const changedCount = () => count('maintenance:changed');
    try {
      const before = changedCount();
      getWatcher().emit('error', new Error('EPERM'));
      // The change lands between the error and the first tick, with no journal event delivered here.
      const { hold } = createMaintenanceAdmission(gate.root).begin({ reason: 'outage fixture', owner: 'fixture' });
      await tick();
      expect(getWatcher()).not.toBeNull();
      expect(waiting).toHaveBeenCalledOnce();
      expect(waiting).toHaveBeenCalledWith(expect.objectContaining({ state: 'ready', hold: expect.objectContaining({ id: hold.id }) }));
      expect(changedCount()).toBe(before + 1);

      // A later tick with no state or revision change emits nothing.
      await tick();
      await tick();
      expect(waiting).toHaveBeenCalledOnce();
      expect(changedCount()).toBe(before + 1);
      gate.admission.resume({ id: hold.id, revision: hold.revision });
    } finally {
      gate.admission.events.off('changed', waiting);
      log.mockRestore();
    }
  });
});
