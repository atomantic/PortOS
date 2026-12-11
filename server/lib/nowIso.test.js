import { afterEach, describe, it, expect, vi } from 'vitest';
import { nowIso } from './nowIso.js';

describe('nowIso', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads the clock on every call so fake timers control it', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T03:04:05.678Z'));
    expect(nowIso()).toBe('2026-01-02T03:04:05.678Z');
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
    expect(nowIso()).toBe('2027-01-01T00:00:00.000Z');
  });
});
