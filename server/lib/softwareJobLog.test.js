import { describe, expect, it, vi } from 'vitest';
import { createSoftwareJobLog, createSoftwareJobRunner } from './softwareJobLog.js';

describe('software job logs', () => {
  it('bounds output and gives readers independent snapshots with stable frame identities', () => {
    const log = createSoftwareJobLog('upgrade', 'Example');
    for (let line = 1; line <= 202; line++) log.append({ event: 'progress', message: String(line) });
    log.append({ event: 'progress', message: 'x'.repeat(3000) });
    const snapshot = log.snapshot();
    expect(snapshot).toMatchObject({ id: log.id, kind: 'upgrade', current: 'Example', startedAt: expect.any(String) });
    expect(snapshot.lines).toHaveLength(200);
    expect(snapshot.lines[0]).toMatchObject({ jobId: log.id, sequence: 4, message: '4' });
    expect(snapshot.lines.at(-1).message).toHaveLength(2000);
    snapshot.lines[0].message = 'mutated';
    expect(log.snapshot().lines[0].message).toBe('4');
  });

  it('retains a thrown failure and releases the slot before emitting a terminal frame', async () => {
    const lease = { release: vi.fn() };
    const runner = createSoftwareJobRunner({ reserve: () => lease });
    const { promise, resolve } = Promise.withResolvers();
    const result = runner.start({
      kind: 'upgrade',
      current: 'Example',
      work: () => { throw Object.assign(new Error('Busy'), { code: 'SYSTEM_BUSY' }); },
      emit: resolve,
    });
    expect(runner.status().job.id).toBe(result.jobId);
    expect(lease.release).not.toHaveBeenCalled();
    expect(await promise).toMatchObject({ event: 'error', message: 'Busy', code: 'SYSTEM_BUSY', jobId: result.jobId });
    expect(lease.release).toHaveBeenCalledOnce();
    expect(runner.status()).toMatchObject({ job: null, lastJob: { id: result.jobId } });
  });
});
