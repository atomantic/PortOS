/** Bounded, TTL-pruned in-memory queue for unapproved inbound peer announcements. */
import crypto from 'node:crypto';
import { validName } from './peerRecord.js';

export const PENDING_DISCOVERY_MAX_TOTAL = 32;
export const PENDING_DISCOVERY_MAX_PER_IP = 4;
export const PENDING_DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_NAME_LENGTH = 128;

const pendingById = new Map();

function pruneExpired(now = Date.now()) {
  let removed = false;
  for (const [id, entry] of pendingById.entries()) {
    if (entry.expiresAtMs <= now) {
      pendingById.delete(id);
      removed = true;
    }
  }
  return removed;
}

function toPublicDiscovery(entry) {
  return {
    id: entry.id,
    instanceId: entry.instanceId,
    address: entry.address,
    port: entry.port,
    name: entry.name,
    host: null,
    firstSeen: entry.firstSeen,
    lastSeen: entry.lastSeen,
    expiresAt: entry.expiresAt,
    announceCount: entry.announceCount,
  };
}

function sanitizePendingName(name, address) {
  const cleaned = validName(name, address);
  return typeof cleaned === 'string' ? cleaned.slice(0, MAX_PENDING_NAME_LENGTH) : address;
}

/**
 * Record an unapproved announcement in the bounded pending discovery queue.
 * Never persists to disk and never stores unverified caller-supplied hostnames.
 */
export function recordPendingDiscovery({ address, port, instanceId, name }, now = Date.now()) {
  pruneExpired(now);

  const nowIso = new Date(now).toISOString();
  const expiresAtMs = now + PENDING_DISCOVERY_TTL_MS;
  const expiresAt = new Date(expiresAtMs).toISOString();
  const safeName = sanitizePendingName(name, address);

  // Refresh an existing pending entry for the same instanceId or address+port
  // without consuming an additional queue slot.
  for (const entry of pendingById.values()) {
    if (entry.instanceId === instanceId || (entry.address === address && entry.port === port)) {
      entry.instanceId = instanceId;
      entry.port = port;
      entry.name = safeName;
      entry.lastSeen = nowIso;
      entry.expiresAt = expiresAt;
      entry.expiresAtMs = expiresAtMs;
      entry.announceCount += 1;
      return { queued: true, updated: true, discovery: toPublicDiscovery(entry) };
    }
  }

  let perIpCount = 0;
  for (const entry of pendingById.values()) {
    if (entry.address === address) perIpCount += 1;
  }
  if (perIpCount >= PENDING_DISCOVERY_MAX_PER_IP) {
    return { queued: false, updated: false, reason: 'per-ip-limit', discovery: null };
  }
  if (pendingById.size >= PENDING_DISCOVERY_MAX_TOTAL) {
    return { queued: false, updated: false, reason: 'queue-full', discovery: null };
  }

  const entry = {
    id: crypto.randomUUID(),
    instanceId,
    address,
    port,
    name: safeName,
    host: null,
    firstSeen: nowIso,
    lastSeen: nowIso,
    expiresAt,
    expiresAtMs,
    announceCount: 1,
  };
  pendingById.set(entry.id, entry);
  return { queued: true, updated: false, discovery: toPublicDiscovery(entry) };
}

export function listPendingDiscoveries(now = Date.now()) {
  pruneExpired(now);
  return [...pendingById.values()]
    .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
    .map(toPublicDiscovery);
}

export function getPendingDiscovery(id, now = Date.now()) {
  pruneExpired(now);
  const entry = pendingById.get(id);
  return entry ? toPublicDiscovery(entry) : null;
}

export function removePendingDiscovery(id, now = Date.now()) {
  pruneExpired(now);
  const entry = pendingById.get(id);
  if (!entry) return null;
  pendingById.delete(id);
  return toPublicDiscovery(entry);
}

export function __resetPendingDiscoveriesForTests() {
  pendingById.clear();
}
