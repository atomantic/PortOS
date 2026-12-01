import { describe, expect, it } from 'vitest';
import { zoneFromLocaltimeLink } from './systemTimeZone.js';

describe('zoneFromLocaltimeLink', () => {
  it('extracts the IANA zone from an /etc/localtime symlink target', () => {
    expect(zoneFromLocaltimeLink('/var/db/timezone/zoneinfo/America/Los_Angeles')).toBe('America/Los_Angeles');
    expect(zoneFromLocaltimeLink('/usr/share/zoneinfo/Europe/Berlin')).toBe('Europe/Berlin');
  });

  it('returns null when the target is not a zoneinfo path', () => {
    expect(zoneFromLocaltimeLink('/some/other/path')).toBeNull();
    expect(zoneFromLocaltimeLink('')).toBeNull();
    expect(zoneFromLocaltimeLink(null)).toBeNull();
  });
});
