import { describe, it, expect, beforeEach } from 'vitest';
import {
  ANNOUNCE_GLOBAL_LIMIT,
  ANNOUNCE_PER_IP_LIMIT,
  ANNOUNCE_WINDOW_MS,
  checkAnnounceRateLimit,
  __resetAnnounceRateLimitForTests,
} from './announceRateLimit.js';

describe('announceRateLimit', () => {
  beforeEach(() => {
    __resetAnnounceRateLimitForTests();
  });

  it('enforces the per-IP sliding window and resets after the window expires', () => {
    const start = 1_000_000;
    for (let i = 0; i < ANNOUNCE_PER_IP_LIMIT; i += 1) {
      expect(checkAnnounceRateLimit('192.0.2.10', start + i)).toEqual({ allowed: true });
    }

    const blocked = checkAnnounceRateLimit('192.0.2.10', start + 500);
    expect(blocked).toMatchObject({ allowed: false, scope: 'ip' });
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);

    // Another source IP is unaffected by the first IP's limit
    expect(checkAnnounceRateLimit('192.0.2.11', start + 500)).toEqual({ allowed: true });

    // Once the window elapses, the first IP can announce again
    expect(checkAnnounceRateLimit('192.0.2.10', start + ANNOUNCE_WINDOW_MS + 1)).toEqual({ allowed: true });
  });

  it('enforces the global sliding window across distinct source IPs', () => {
    const start = 2_000_000;
    for (let i = 0; i < ANNOUNCE_GLOBAL_LIMIT; i += 1) {
      const ip = `198.51.100.${(i % 200) + 1}`;
      expect(checkAnnounceRateLimit(ip, start + i)).toEqual({ allowed: true });
    }

    const blocked = checkAnnounceRateLimit('203.0.113.99', start + ANNOUNCE_GLOBAL_LIMIT + 1);
    expect(blocked).toMatchObject({ allowed: false, scope: 'global' });
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);
  });
});
