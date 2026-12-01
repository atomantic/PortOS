/** Read the machine's IANA timezone independently of the server process timezone. */

import { lstatSync, readlinkSync, readFileSync } from 'node:fs';

/**
 * Pull the IANA zone (e.g. `America/Los_Angeles`) out of an `/etc/localtime`
 * symlink target (`.../zoneinfo/America/Los_Angeles`). Returns null if the path
 * doesn't look like a zoneinfo link. Pure — unit-tested.
 */
export function zoneFromLocaltimeLink(link) {
  const m = (link || '').match(/zoneinfo\/(.+)$/);
  return m ? m[1] : null;
}

// Resolve once from the OS because PortOS's PM2 configuration forces TZ=UTC.
let cachedSystemTz;
export function systemTimeZone() {
  if (cachedSystemTz !== undefined) return cachedSystemTz;
  cachedSystemTz = resolveSystemTimeZone();
  return cachedSystemTz;
}

function resolveSystemTimeZone() {
  const link = lstatSync('/etc/localtime', { throwIfNoEntry: false });
  if (link?.isSymbolicLink()) {
    const zone = zoneFromLocaltimeLink(readlinkSync('/etc/localtime'));
    if (zone) return zone;
  }
  // Debian also records the IANA name when /etc/localtime is a file copy.
  try {
    const zone = readFileSync('/etc/timezone', 'utf-8').trim();
    if (/^[A-Za-z]+\/[A-Za-z0-9_+\-/]+$/.test(zone)) return zone;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return null;
}
