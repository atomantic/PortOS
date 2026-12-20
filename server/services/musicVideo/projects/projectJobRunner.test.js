import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CANCEL_ALREADY_TERMINAL } from '../../../lib/cancelResponse.js';
import { createProjectJobRunner, terminal } from './projectJobRunner.js';
import { musicVideoEvents } from '../events.js';

const frames = (job) => {
  const out = [];
  const res = { write: (msg) => out.push(JSON.parse(msg.replace(/^data: /, ''))) };
  job.clients.push(res);
  return out;
};
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const settled = async (runner, jobId) => runner.jobs.get(jobId).completion;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('second start for a busy project', () => {
  it('reuse resolves the running job without starting another', async () => {
    const runner = createProjectJobRunner({ label: 'test job', onBusy: 'reuse' });
    const gate = deferred();
    const work = vi.fn(() => gate.promise);
    const first = runner.start('p', work);
    expect(runner.start('p', work)).toEqual({ jobId: first.jobId, reused: true });
    expect(work).toHaveBeenCalledTimes(1);
    gate.resolve();
    await settled(runner, first.jobId);
    const next = runner.start('p', async () => {});
    expect(next.reused).toBeUndefined();
    expect(next.jobId).not.toBe(first.jobId);
  });

  it('refuse throws the module error with the running job id', async () => {
    const runner = createProjectJobRunner({
      label: 'test job', onBusy: 'refuse',
      busyError: ({ jobId }) => Object.assign(new Error('busy'), { status: 409, context: { jobId } }),
    });
    const gate = deferred();
    const first = runner.start('p', () => gate.promise);
    expect(() => runner.start('p', async () => {})).toThrow(expect.objectContaining({ status: 409, context: { jobId: first.jobId } }));
    // A different project is independent.
    expect(() => runner.start('q', async () => {})).not.toThrow();
    gate.resolve();
  });

  it('refuses by default with a 409 and the running job id', () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const { jobId } = runner.start('p', () => new Promise(() => {}));
    expect(() => runner.start('p', async () => {})).toThrow(expect.objectContaining({ status: 409, code: 'JOB_IN_PROGRESS', context: { jobId } }));
  });

  it('a reservation holds the slot under either policy until its job starts', async () => {
    const runner = createProjectJobRunner({ label: 'test job', onBusy: 'reuse' });
    const { jobId } = runner.reserve('p');
    expect(runner.activeJobId('p')).toBeNull();
    expect(() => runner.start('p', async () => {})).toThrow(expect.objectContaining({ status: 409 }));
    runner.start('p', async () => {}, { jobId, reserved: true });
    expect(runner.activeJobId('p')).toBe(jobId);
    await settled(runner, jobId);
    expect(runner.active.has('p')).toBe(false);
  });

  it('unreserve frees a slot whose preparation failed, but never a started job', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const { jobId } = runner.reserve('p');
    runner.unreserve('p', jobId);
    expect(runner.active.has('p')).toBe(false);
    const gate = deferred();
    const started = runner.start('p', () => gate.promise);
    runner.unreserve('p', started.jobId);
    expect(runner.activeJobId('p')).toBe(started.jobId);
    gate.resolve();
  });
});

describe('cancel', () => {
  it('answers false for an unknown job, true for a running one and the terminal answer for a settled one', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    expect(runner.cancel('nope')).toBe(false);
    const gate = deferred();
    const { jobId } = runner.start('p', ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))).finally(gate.resolve));
    expect(runner.cancel(jobId)).toBe(true);
    await settled(runner, jobId);
    expect(runner.cancel(jobId)).toBe(CANCEL_ALREADY_TERMINAL);
  });

  it('refuses once the job reaches its point of no return', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const gate = deferred();
    const { jobId } = runner.start('p', async ({ job }) => { job.committing = true; await gate.promise; });
    expect(runner.cancel(jobId)).toBe(CANCEL_ALREADY_TERMINAL);
    expect(runner.jobs.get(jobId).controller.signal.aborted).toBe(false);
    gate.resolve();
  });
});

describe('terminal frames', () => {
  it('broadcasts one error frame with the code for a thrown error and frees the slot', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const { jobId } = runner.start('p', async () => { throw Object.assign(new Error('boom'), { code: 'BAD' }); });
    const seen = frames(runner.jobs.get(jobId));
    const outcome = await settled(runner, jobId);
    expect(seen).toEqual([{ type: 'error', error: 'boom', code: 'BAD' }]);
    expect(outcome.error.message).toBe('boom');
    expect(runner.jobs.get(jobId)).toMatchObject({ status: 'error', settled: true });
    expect(runner.active.has('p')).toBe(false);
  });

  it('omits the code when the error has none', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const { jobId } = runner.start('p', async () => { throw new Error('plain'); });
    const seen = frames(runner.jobs.get(jobId));
    await settled(runner, jobId);
    expect(seen).toEqual([{ type: 'error', error: 'plain' }]);
  });

  it('broadcasts one canceled frame for an abort, with the module extras', async () => {
    const runner = createProjectJobRunner({ label: 'test job', canceledFrame: { error: 'Export cancelled' } });
    const { jobId } = runner.start('p', ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))));
    const seen = frames(runner.jobs.get(jobId));
    runner.cancel(jobId);
    const outcome = await settled(runner, jobId);
    expect(seen).toEqual([{ type: 'canceled', error: 'Export cancelled' }]);
    expect(outcome.canceled).toBe(true);
    expect(runner.jobs.get(jobId).status).toBe('canceled');
  });

  it('treats an error flagged canceled as a cancel even without an abort', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const { jobId } = runner.start('p', async () => { throw Object.assign(new Error('cancelled'), { canceled: true }); });
    const seen = frames(runner.jobs.get(jobId));
    await settled(runner, jobId);
    expect(seen).toEqual([{ type: 'canceled' }]);
  });

  it('broadcasts the returned fields as the complete frame', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const { jobId } = runner.start('p', async () => ({ project: { id: 'p' } }));
    const seen = frames(runner.jobs.get(jobId));
    await settled(runner, jobId);
    expect(seen).toEqual([{ type: 'complete', project: { id: 'p' } }]);
    expect(runner.jobs.get(jobId).status).toBe('complete');
  });

  it('lets work own its terminal frame, running the hook after the slot is released', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    let slotAtHook;
    const { jobId } = runner.start('p', async () => terminal({ type: 'error', error: 'late', abandoned: true }, { beforeFrame: () => { slotAtHook = runner.active.has('p'); } }));
    const seen = frames(runner.jobs.get(jobId));
    await settled(runner, jobId);
    expect(slotAtHook).toBe(false);
    expect(seen).toEqual([{ type: 'error', error: 'late', abandoned: true }]);
    expect(runner.jobs.get(jobId).status).toBe('error');
  });

  it('emits no second frame when work already emitted its own', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const gate = deferred();
    const { jobId } = runner.start('p', async ({ broadcast }) => {
      await gate.promise;
      broadcast({ type: 'complete', extra: 1 });
      return terminal(null, { status: 'complete' });
    });
    const seen = frames(runner.jobs.get(jobId));
    gate.resolve();
    await settled(runner, jobId);
    expect(seen).toEqual([{ type: 'complete', extra: 1 }]);
    expect(runner.jobs.get(jobId)).toMatchObject({ status: 'complete', settled: true });
  });

  it('survives a throwing hook and a dead client, and still closes', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const { jobId } = runner.start('p', async () => terminal({ type: 'complete' }, { beforeFrame: () => { throw new Error('listener'); } }));
    runner.jobs.get(jobId).clients.push({ write: () => { throw new Error('dead'); }, end: () => {} });
    await settled(runner, jobId);
    expect(runner.active.has('p')).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runner.jobs.has(jobId)).toBe(false);
  });
});

describe('cleanup', () => {
  it('runs after the slot is released and before the frame, on every ending', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const order = [];
    const cleanup = vi.fn(async () => { order.push(`cleanup slot=${runner.active.has('p')}`); });
    const failing = runner.start('p', async () => { throw new Error('boom'); }, { cleanup });
    runner.jobs.get(failing.jobId).clients.push({ write: () => order.push('frame'), end: () => {} });
    await settled(runner, failing.jobId);
    expect(order).toEqual(['cleanup slot=false', 'frame']);
    const fine = runner.start('p', async () => ({}), { cleanup });
    await settled(runner, fine.jobId);
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it('a failing cleanup still sends the frame and closes the job', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const { jobId } = runner.start('p', async () => ({ ok: 1 }), { cleanup: async () => { throw new Error('rm failed'); } });
    const job = runner.jobs.get(jobId);
    const seen = frames(job);
    job.clients[0].end = () => {};
    await settled(runner, jobId);
    expect(seen).toEqual([{ type: 'complete', ok: 1 }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runner.jobs.has(jobId)).toBe(false);
  });
});

describe('retained jobs and ended streams', () => {
  it('a stream whose end() throws neither skips the others nor blocks the eviction', async () => {
    const runner = createProjectJobRunner({ label: 'test job', endClients: true });
    const { jobId } = runner.start('p', async () => ({}));
    const ended = vi.fn();
    runner.jobs.get(jobId).clients.push({ write: () => {}, end: () => { throw new Error('closed'); } }, { write: () => {}, end: ended });
    await settled(runner, jobId);
    expect(ended).toHaveBeenCalledTimes(1);
    runner.jobs.get(jobId).clients.length = 0;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runner.jobs.has(jobId)).toBe(false);
  });

  it('a retained job is never closed by the runner; endClients ends every stream after the frame', async () => {
    const runner = createProjectJobRunner({ label: 'test job', endClients: true });
    const { jobId } = runner.start('p', async () => terminal({ type: 'complete' }, { retain: true }));
    const ended = vi.fn();
    runner.jobs.get(jobId).clients.push({ write: () => {}, end: ended });
    await settled(runner, jobId);
    expect(ended).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runner.jobs.has(jobId)).toBe(true);
  });
});

describe('late clients', () => {
  it('replay the terminal frame inside the close window, then the job is evicted', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const { jobId } = runner.start('p', async () => ({ result: 1 }));
    await settled(runner, jobId);
    const written = [];
    const res = { writeHead: vi.fn(), write: (m) => written.push(m), on: vi.fn(), end: vi.fn() };
    expect(runner.attachClient(jobId, res)).toBe(true);
    expect(written).toEqual([`data: ${JSON.stringify({ type: 'complete', result: 1 })}\n\n`]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(res.end).toHaveBeenCalled();
    expect(runner.attachClient(jobId, res)).toBe(false);
  });
});

describe('active slot ownership', () => {
  it('an older job settling after a newer one started does not free the newer job\'s slot', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const older = deferred();
    const first = runner.start('p', () => older.promise);
    // The slot was freed out from under the older job (a boot sweep, a test reset).
    runner.active.delete('p');
    const newer = deferred();
    const second = runner.start('p', () => newer.promise);
    older.resolve();
    await settled(runner, first.jobId);
    expect(runner.activeJobId('p')).toBe(second.jobId);
    newer.resolve();
    await settled(runner, second.jobId);
    expect(runner.active.has('p')).toBe(false);
  });

  it('uses the supplied slot map and release hook', async () => {
    const active = new Map();
    const release = vi.fn((id) => active.delete(id));
    const runner = createProjectJobRunner({ label: 'test job', active, release });
    const { jobId } = runner.start('p', async () => {});
    expect(active.get('p')).toBe(jobId);
    await settled(runner, jobId);
    expect(release).toHaveBeenCalledWith('p');
    expect(active.has('p')).toBe(false);
  });
});

describe('job record', () => {
  it('names the job, carries module fields and hands work the live record', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    let seen;
    const { jobId } = runner.start('p', async ({ job, jobId: id }) => { seen = { job, id }; }, {
      jobId: 'mvx-1', fields: (base) => ({ sceneId: 's1', overlay: base.controller }),
    });
    expect(jobId).toBe('mvx-1');
    await settled(runner, jobId);
    expect(seen.id).toBe('mvx-1');
    expect(seen.job).toMatchObject({ projectId: 'p', sceneId: 's1' });
    expect(seen.job.overlay).toBe(seen.job.controller);
  });

  it('rejects an unknown busy policy', () => {
    expect(() => createProjectJobRunner({ label: 'x', onBusy: 'queue' })).toThrow(/onBusy/);
  });
});

describe('a deleted project', () => {
  const abortable = (signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true }));

  it('cancels its running job and leaves other projects\' jobs alone', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const doomed = runner.start('p', ({ signal }) => abortable(signal));
    const other = runner.start('q', ({ signal }) => abortable(signal));
    musicVideoEvents.emit('project-deleted', { projectId: 'p' });
    await settled(runner, doomed.jobId);
    expect(runner.jobs.get(doomed.jobId)).toMatchObject({ status: 'canceled', settled: true });
    expect(runner.jobs.get(other.jobId)).toMatchObject({ status: 'running', settled: false });
    expect(runner.activeJobId('p')).toBeNull();
    expect(runner.cancel(other.jobId)).toBe(true);
    await settled(runner, other.jobId);
  });

  it('leaves a job that is committing its result to settle', async () => {
    const runner = createProjectJobRunner({ label: 'test job' });
    const gate = deferred();
    const { jobId } = runner.start('p', async ({ job }) => { job.committing = true; await gate.promise; });
    musicVideoEvents.emit('project-deleted', { projectId: 'p' });
    expect(runner.jobs.get(jobId).controller.signal.aborted).toBe(false);
    gate.resolve();
    await settled(runner, jobId);
    expect(runner.jobs.get(jobId).status).toBe('complete');
  });

  it('stops a job through the module\'s own cancel when it supplies one', async () => {
    const cancelJob = vi.fn((job) => { job.controller.abort(); return true; });
    const runner = createProjectJobRunner({ label: 'test job', cancelJob });
    const { jobId } = runner.start('p', ({ signal }) => abortable(signal));
    musicVideoEvents.emit('project-deleted', { projectId: 'p' });
    await settled(runner, jobId);
    expect(cancelJob).toHaveBeenCalledExactlyOnceWith(runner.jobs.get(jobId));
  });
});
