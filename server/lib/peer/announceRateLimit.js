/** Sliding-window per-IP and global rate limiter for inbound peer announcements. */

export const ANNOUNCE_WINDOW_MS = 60_000;
export const ANNOUNCE_PER_IP_LIMIT = 10;
export const ANNOUNCE_GLOBAL_LIMIT = 60;
export const ANNOUNCE_MAX_TRACKED_IPS = 256;

const perIpHits = new Map();
let globalHits = [];

function pruneTimestamps(timestamps, cutoff) {
  let firstValid = 0;
  while (firstValid < timestamps.length && timestamps[firstValid] <= cutoff) {
    firstValid += 1;
  }
  return firstValid > 0 ? timestamps.slice(firstValid) : timestamps;
}

function pruneIpMap(cutoff) {
  for (const [key, timestamps] of perIpHits.entries()) {
    const kept = pruneTimestamps(timestamps, cutoff);
    if (kept.length === 0) perIpHits.delete(key);
    else if (kept !== timestamps) perIpHits.set(key, kept);
  }
}

/**
 * Record and evaluate a peer announcement attempt against both the per-source
 * and global sliding windows. Returns `{ allowed: true }` when permitted or
 * `{ allowed: false, retryAfterSec, scope }` when rate limited.
 */
export function checkAnnounceRateLimit(sourceKey, now = Date.now()) {
  const key = typeof sourceKey === 'string' && sourceKey ? sourceKey : 'unknown';
  const cutoff = now - ANNOUNCE_WINDOW_MS;

  globalHits = pruneTimestamps(globalHits, cutoff);
  if (globalHits.length >= ANNOUNCE_GLOBAL_LIMIT) {
    const oldest = globalHits[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + ANNOUNCE_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSec, scope: 'global' };
  }

  const existing = perIpHits.get(key);
  const ipTimestamps = existing ? pruneTimestamps(existing, cutoff) : [];
  if (ipTimestamps.length >= ANNOUNCE_PER_IP_LIMIT) {
    perIpHits.set(key, ipTimestamps);
    const oldest = ipTimestamps[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + ANNOUNCE_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSec, scope: 'ip' };
  }

  if (!perIpHits.has(key) && perIpHits.size >= ANNOUNCE_MAX_TRACKED_IPS) {
    pruneIpMap(cutoff);
    if (perIpHits.size >= ANNOUNCE_MAX_TRACKED_IPS) {
      const oldestKey = perIpHits.keys().next().value;
      if (oldestKey !== undefined) perIpHits.delete(oldestKey);
    }
  }

  ipTimestamps.push(now);
  perIpHits.set(key, ipTimestamps);
  globalHits.push(now);
  return { allowed: true };
}

export function __resetAnnounceRateLimitForTests() {
  perIpHits.clear();
  globalHits = [];
}
