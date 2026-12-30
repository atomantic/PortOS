import { describe, it, expect, vi } from 'vitest';
import { createFileWorkFence, createFileWriteQueue, createRecordWriteQueue } from './fileWriteQueue.js';

// Defer one event-loop tick (setImmediate is a check-phase macrotask, not a
// microtask) so we can interleave with another awaiter.
const tick = () => new Promise((r) => setImmediate(r));

describe('createFileWriteQueue', () => {
  it('runs queued fns in submission order even when their work yields', async () => {
    const queue = createFileWriteQueue();
    const order = [];
    const a = queue(async () => { await tick(); order.push('a'); });
    const b = queue(async () => { order.push('b'); });
    const c = queue(async () => { await tick(); order.push('c'); });
    await Promise.all([a, b, c]);
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('an earlier rejection does not poison later waiters AND order is preserved', async () => {
    const queue = createFileWriteQueue();
    const order = [];
    // Without `tail.then(fn, fn)` (running fn on the rejection path), a
    // rejected tail would skip the next call's fn — the second test below
    // would fail. The `tick()` ensures the order assertion fails for a
    // pass-through queue (where parallel fns would land in submission order
    // but the rejecting one would still log AFTER the fast resolver).
    const bad = queue(async () => { await tick(); order.push('bad'); throw new Error('nope'); });
    const good = queue(async () => { order.push('good'); return 'ok'; });
    await expect(bad).rejects.toThrow('nope');
    await expect(good).resolves.toBe('ok');
    expect(order).toEqual(['bad', 'good']);
  });

  it('waits for the jobs admitted when idle is called', async () => {
    const queue = createFileWriteQueue();
    const first = Promise.withResolvers();
    const later = Promise.withResolvers();
    queue(() => first.promise);
    const onIdle = vi.fn();
    const idle = queue.idle().then(onIdle);
    const pending = queue(() => later.promise);
    await tick();
    expect(onIdle).not.toHaveBeenCalled();

    first.resolve('discarded result');
    try {
      await tick();
      expect(onIdle).toHaveBeenCalledExactlyOnceWith(undefined);
    } finally {
      later.resolve();
      await Promise.all([idle, pending]);
    }
  });

  it('each call sees the resolved value of its own fn', async () => {
    const queue = createFileWriteQueue();
    const r1 = await queue(() => Promise.resolve(1));
    const r2 = await queue(() => Promise.resolve(2));
    expect(r1).toBe(1);
    expect(r2).toBe(2);
  });

  it('separate queues are independent', async () => {
    const qA = createFileWriteQueue();
    const qB = createFileWriteQueue();
    const order = [];
    // qA's work yields; qB's work should not wait for it.
    const aSlow = qA(async () => { await tick(); order.push('a-slow'); });
    const bFast = qB(async () => { order.push('b-fast'); });
    await Promise.all([aSlow, bFast]);
    expect(order).toEqual(['b-fast', 'a-slow']);
  });
});

describe('createRecordWriteQueue', () => {
  it('serializes same-id cycles in submission order', async () => {
    const queue = createRecordWriteQueue();
    const order = [];
    const a = queue('x', async () => { await tick(); order.push('a'); });
    const b = queue('x', async () => { order.push('b'); });
    await Promise.all([a, b]);
    expect(order).toEqual(['a', 'b']);
  });

  it('lets different ids run concurrently', async () => {
    const queue = createRecordWriteQueue();
    const order = [];
    // id 'x' yields; id 'y' should not wait for it.
    const x = queue('x', async () => { await tick(); order.push('x-slow'); });
    const y = queue('y', async () => { order.push('y-fast'); });
    await Promise.all([x, y]);
    expect(order).toEqual(['y-fast', 'x-slow']);
  });

  it('an earlier rejection on an id does not poison later same-id waiters', async () => {
    const queue = createRecordWriteQueue();
    const order = [];
    const bad = queue('x', async () => { await tick(); order.push('bad'); throw new Error('nope'); });
    const good = queue('x', async () => { order.push('good'); return 'ok'; });
    await expect(bad).rejects.toThrow('nope');
    await expect(good).resolves.toBe('ok');
    expect(order).toEqual(['bad', 'good']);
  });

  it('invokes the optional id validator before queueing (throws synchronously)', () => {
    const queue = createRecordWriteQueue((id) => {
      if (id !== 'ok') throw new Error(`bad id ${id}`);
    });
    expect(() => queue('bad', () => {})).toThrow('bad id bad');
    // A valid id queues without throwing.
    expect(() => queue('ok', () => Promise.resolve())).not.toThrow();
  });

  it('queueRecordBatch deduplicates, sorts lexicographically, and avoids deadlocks across overlapping batches and single-id writes', async () => {
    const queue = createRecordWriteQueue();
    const active = new Set();
    let overlapDetected = false;
    const ran = [];

    const runWork = (label, ids) => async () => {
      for (const id of ids) {
        if (active.has(id)) overlapDetected = true;
        active.add(id);
      }
      await tick();
      ran.push(label);
      for (const id of ids) active.delete(id);
      return label;
    };

    const results = await Promise.all([
      queue.queueRecordBatch(['c', 'a', 'b', 'a'], runWork('batch-1', ['a', 'b', 'c'])),
      queue.queueRecordBatch(['b', 'c', 'a'], runWork('batch-2', ['a', 'b', 'c'])),
      queue('b', runWork('single-b', ['b'])),
      queue('a', runWork('single-a', ['a'])),
      queue.queueRecordBatch(['d', 'e'], runWork('disjoint', ['d', 'e'])),
    ]);

    expect(overlapDetected).toBe(false);
    expect(results).toEqual(['batch-1', 'batch-2', 'single-b', 'single-a', 'disjoint']);
    expect(ran).toHaveLength(5);
  });

  it('queueRecordBatch validates all ids synchronously before queueing, handles empty ids, and isolates rejections', async () => {
    const queue = createRecordWriteQueue((id) => {
      if (!id.startsWith('ok-')) throw new Error(`bad id ${id}`);
    });
    expect(() => queue.queueRecordBatch(['ok-1', 'bad'], () => {})).toThrow('bad id bad');
    expect(await queue.queueRecordBatch([], () => 'empty-ok')).toBe('empty-ok');

    const bad = queue.queueRecordBatch(['ok-b', 'ok-a'], async () => {
      await tick();
      throw new Error('batch-boom');
    });
    const good = queue('ok-b', async () => 'recovered');
    await expect(bad).rejects.toThrow('batch-boom');
    await expect(good).resolves.toBe('recovered');
  });
});

describe('createFileWorkFence', () => {
  it('drains admitted work before exclusive and defers work submitted immediately after exclusive', async () => {
    const fence = createFileWorkFence();
    const order = [];
    const gate = Promise.withResolvers();

    const admitted = fence.run(async () => {
      await gate.promise;
      order.push('admitted');
    });
    // Call exclusive() and run() back-to-back in the same synchronous turn:
    // `later` must wait until `exclusive` completes, even when `exclusive` yields.
    const restoring = fence.exclusive(async () => {
      await tick();
      order.push('exclusive');
    });
    const later = fence.run(async () => {
      order.push('later');
    });

    await tick();
    expect(order).toEqual([]);

    gate.resolve();
    await Promise.all([admitted, restoring, later]);
    expect(order).toEqual(['admitted', 'exclusive', 'later']);
  });

  it('keeps the fence closed across back-to-back exclusive calls and releases on rejection', async () => {
    const fence = createFileWorkFence();
    const order = [];

    const first = fence.exclusive(async () => {
      await tick();
      order.push('exclusive-1');
      throw new Error('boom');
    });
    const second = fence.exclusive(async () => {
      await tick();
      order.push('exclusive-2');
    });
    const later = fence.run(async () => {
      order.push('later');
    });

    await expect(first).rejects.toThrow('boom');
    await Promise.all([second, later]);
    expect(order).toEqual(['exclusive-1', 'exclusive-2', 'later']);
  });
});
