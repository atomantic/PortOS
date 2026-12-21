import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOrphanTerminalBuffer } from './orphanTerminalBuffer.js';

describe('createOrphanTerminalBuffer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('hands a noted event to the job it belongs to, once', () => {
    const buffer = createOrphanTerminalBuffer();
    buffer.note('job-1', { outcome: 'failed' });
    expect(buffer.take('job-2')).toBeUndefined();
    expect(buffer.take('job-1')).toEqual({ outcome: 'failed' });
    expect(buffer.take('job-1')).toBeUndefined();
  });

  it('drops an event after the ttl', () => {
    const buffer = createOrphanTerminalBuffer({ ttlMs: 1000 });
    buffer.note('job-1', 'failed');
    vi.advanceTimersByTime(1001);
    expect(buffer.peek('job-1')).toBeUndefined();
    expect(buffer.take('job-1')).toBeUndefined();
  });

  it('expires stale entries when a new one is noted and caps the size', () => {
    const buffer = createOrphanTerminalBuffer({ ttlMs: 1000, max: 2 });
    buffer.note('old', 1);
    vi.advanceTimersByTime(1001);
    buffer.note('a', 2);
    buffer.note('b', 3);
    buffer.note('c', 4);
    expect(buffer.take('old')).toBeUndefined();
    expect(buffer.take('a')).toBeUndefined();
    expect(buffer.take('b')).toBe(3);
    expect(buffer.take('c')).toBe(4);
  });

  it('keeps the newest event for a job and ignores a missing id', () => {
    const buffer = createOrphanTerminalBuffer();
    buffer.note('job-1', 'completed');
    buffer.note('job-1', 'failed');
    buffer.note(null, 'failed');
    expect(buffer.take('job-1')).toBe('failed');
    expect(buffer.take(null)).toBeUndefined();
  });
});
