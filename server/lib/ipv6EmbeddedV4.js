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

/**
 * Decode the IPv4 address carried by an IPv6 literal in one of the /96
 * embedded-IPv4 forms above, NAT64 local-use (`64:ff9b:1::/48`, last 32 bits),
 * or 6to4 (`2002::/16`, right after the prefix). Returns the dotted-decimal
 * IPv4 string, or `null` when `address` is not a matching IPv6 literal.
 */
export function embeddedIPv4(address) {
  if (typeof address !== 'string' || isIP(address) !== 6) return null;
  // Normalize via WHATWG URL so dotted-decimal tails, uppercase hex, and
  // leading zeros become compressed lowercase hex hextets.
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [head, tail] = canonical.split('::').map((side) => (side ? side.split(':') : []));
  const words = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  const is6to4 = words[0] === '2002';
  const isNat64Local = words[0] === '64' && words[1] === 'ff9b' && words[2] === '1';
  if (!is6to4 && !isNat64Local && !EMBEDDED_V4_PREFIXES.has(words.slice(0, 6).join(':'))) return null;
  const at = is6to4 ? 1 : 6;
  return words.slice(at, at + 2).flatMap((word) => {
    const value = parseInt(word, 16);
    return [value >> 8, value & 255];
  }).join('.');
}
