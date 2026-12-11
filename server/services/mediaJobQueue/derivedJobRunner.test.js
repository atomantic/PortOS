import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createDerivedJobRunner } from './derivedJobRunner.js';

function fixture(run) {
  const events = new EventEmitter();
  const frames = [];
  for (const type of ['started', 'progress', 'completed', 'failed']) {
    events.on(type, frame => frames.push({ type, ...frame }));
  }
  const runner = createDerivedJobRunner({ label: 'Derived job', events, run });
  return { runner, frames };
}

describe('createDerivedJobRunner', () => {
  it('starts active, forwards progress, and returns the emitted result', async () => {
    const run = vi.fn(async ({ emitProgress, jobId, params, signal }) => {
      expect(runner.isActive(jobId)).toBe(true);
      expect(signal.aborted).toBe(false);
      emitProgress({ progress: 0.5 });
      return { filename: params.filename };
    });
    const { runner, frames } = fixture(run);
    await expect(runner.start('example', { filename: 'clip.mp4' })).resolves.toEqual({ filename: 'clip.mp4' });
    expect(frames).toEqual([
      { type: 'started', generationId: 'example' },
      { type: 'progress', generationId: 'example', progress: 0.5 },
      { type: 'completed', generationId: 'example', filename: 'clip.mp4' },
    ]);
    expect(runner.isActive('example')).toBe(false);
  });

  it('reports the error from a throwing job and releases its id', async () => {
    const { runner, frames } = fixture(() => { throw new Error('Decode failed'); });
    await expect(runner.start('example', {})).resolves.toBeNull();
    expect(frames).toEqual([
      { type: 'started', generationId: 'example' },
      { type: 'failed', generationId: 'example', error: 'Decode failed' },
    ]);
    expect(runner.isActive('example')).toBe(false);
  });

  it('signals a running job and reports cancellation through the terminal event', async () => {
    const { runner, frames } = fixture(({ signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
    const pending = runner.start('example', {});
    expect(runner.cancel('unknown')).toBe(false);
    expect(runner.cancel('example')).toBe(true);
    await expect(pending).resolves.toBeNull();
    expect(runner.cancel('example')).toBe(false);
    expect(frames).toEqual([
      { type: 'started', generationId: 'example' },
      { type: 'failed', generationId: 'example', error: 'Canceled while running' },
    ]);
  });

  it('ignores duplicate starts, even while cancellation is closed for publication', async () => {
    const write = Promise.withResolvers();
    const run = vi.fn(async ({ beginPublication }) => {
      beginPublication();
      return write.promise;
    });
    const { runner, frames } = fixture(run);
    const pending = runner.start('example', {});
    expect(runner.cancel('example')).toBe(false);
    await expect(runner.start('example', {})).resolves.toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
    write.resolve({ filename: 'clip.mp4' });
    await pending;
    expect(frames.map(({ type }) => type)).toEqual(['started', 'completed']);
  });
});
