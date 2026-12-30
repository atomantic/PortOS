/**
 * Decode IPv4 addresses embedded inside IPv6 literals (IPv4-mapped,
 * IPv4-compatible, SIIT, NAT64 well-known/local-use, and 6to4).
 *
 * Pure leaf helper shared by `safeUrlFetch.js` and `aiToolkit/endpointGuard.js`
 * so PortOS SSRF guards stay lightweight and cannot drift.
 */

import { isIP } from 'node:net';

// Leading six hextets of the IPv6 /96 forms whose last 32 bits carry an IPv4 address.
const EMBEDDED_V4_PREFIXES = new Set([
  '0:0:0:0:0:ffff', // IPv4-mapped (::ffff:0:0/96)
  '0:0:0:0:0:0', // IPv4-compatible (::/96, deprecated)
  '0:0:0:0:ffff:0', // IPv4-translated / SIIT (::ffff:0:0:0/96)
  '64:ff9b:0:0:0:0', // NAT64 well-known prefix (64:ff9b::/96)
]);

const formatIPv4 = (a, b, c, d) => `${a}.${b}.${c}.${d}`;

/**
 * Decode all candidate IPv4 addresses that an IPv6 literal could carry under
 * IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible (`::/96`), SIIT
 * (`::ffff:0:0:0/96`), NAT64 well-known (`64:ff9b::/96`), NAT64 local-use
 * (`64:ff9b:1::/48`, RFC 8215 / RFC 6052 §2.2), or 6to4 (`2002::/16`).
 *
 * Because `64:ff9b:1::/48` allows local networks to choose any RFC 6052 prefix
 * length within `/48` (`/48`, `/56`, `/64`, or `/96`), callers cannot know the
 * network's prefix length from the address alone; we conservatively return all
 * valid RFC 6052 interpretations (checking the reserved zero `u` octet at byte
 * 8 for `/48`, `/56`, and `/64`) so guards never misread a translated metadata
 * or private address as a safe IP.
 *
 * Zone-qualified inputs (containing `%`) and non-IPv6 inputs fail closed and
 * return `[]` without throwing.
 */
export function embeddedIPv4Candidates(address) {
  if (typeof address !== 'string' || address.includes('%') || isIP(address) !== 6) return [];
  // Normalize via WHATWG URL so dotted-decimal tails, uppercase hex, and
  // leading zeros become compressed lowercase hex hextets.
  let canonical;
  try {
    canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  } catch {
    return [];
  }
  const [head, tail] = canonical.split('::').map((side) => (side ? side.split(':') : []));
  const words = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  const bytes = words.flatMap((word) => {
    const value = parseInt(word, 16);
    return [value >> 8, value & 255];
  });

  if (words[0] === '2002') {
    return [formatIPv4(bytes[2], bytes[3], bytes[4], bytes[5])];
  }

  if (EMBEDDED_V4_PREFIXES.has(words.slice(0, 6).join(':'))) {
    return [formatIPv4(bytes[12], bytes[13], bytes[14], bytes[15])];
  }

  // RFC 8215 local-use NAT64 prefix (64:ff9b:1::/48): conservatively evaluate
  // all RFC 6052 §2.2 prefix lengths valid within /48 (/96, and when the
  // reserved `u` octet at byte 8 is zero, /64, /56, and /48).
  if (words[0] === '64' && words[1] === 'ff9b' && words[2] === '1') {
    const candidates = [formatIPv4(bytes[12], bytes[13], bytes[14], bytes[15])]; // /96
    if (bytes[8] === 0) {
      candidates.push(
        formatIPv4(bytes[9], bytes[10], bytes[11], bytes[12]), // /64: prefix(64) | u(0) | v4(32) | suffix(24)
        formatIPv4(bytes[7], bytes[9], bytes[10], bytes[11]), // /56: prefix(56) | v4[0] | u(0) | v4[1..3] | suffix(32)
        formatIPv4(bytes[6], bytes[7], bytes[9], bytes[10]), // /48: prefix(48) | v4[0..1] | u(0) | v4[2..3] | suffix(40)
      );
    }
    return Array.from(new Set(candidates));
  }

  return [];
}
