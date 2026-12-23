import { describe, it, expect, beforeEach } from 'vitest';
import {
  PENDING_DISCOVERY_MAX_PER_IP,
  PENDING_DISCOVERY_MAX_TOTAL,
  PENDING_DISCOVERY_TTL_MS,
  recordPendingDiscovery,
  listPendingDiscoveries,
  getPendingDiscovery,
  removePendingDiscovery,
  __resetPendingDiscoveriesForTests,
} from './peerDiscoveryQueue.js';

describe('peerDiscoveryQueue', () => {
  beforeEach(() => {
    __resetPendingDiscoveriesForTests();
  });

  it('stores unapproved announcements without caller-supplied hostnames and updates duplicates in place', () => {
    const first = recordPendingDiscovery({
      address: '192.0.2.10',
      port: 5555,
      instanceId: '11111111-1111-4111-8111-111111111111',
      name: 'Peer One',
      host: 'unverified-target-1.invalid',
    }, 10_000);

    expect(first.queued).toBe(true);
    expect(first.updated).toBe(false);
    expect(first.discovery).toMatchObject({
      address: '192.0.2.10',
      port: 5555,
      instanceId: '11111111-1111-4111-8111-111111111111',
      name: 'Peer One',
      host: null,
      announceCount: 1,
    });

    const repeat = recordPendingDiscovery({
      address: '192.0.2.10',
      port: 5556,
      instanceId: '11111111-1111-4111-8111-111111111111',
      name: 'Peer One Renamed',
    }, 20_000);

    expect(repeat.queued).toBe(true);
    expect(repeat.updated).toBe(true);
    expect(repeat.discovery.id).toBe(first.discovery.id);
    expect(repeat.discovery.port).toBe(5556);
    expect(repeat.discovery.announceCount).toBe(2);
    expect(listPendingDiscoveries(20_000)).toHaveLength(1);
  });

  it('does not merge announcements across different source IPs that claim the same instanceId', () => {
    const sharedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const first = recordPendingDiscovery({
      address: '192.0.2.10',
      port: 5555,
      instanceId: sharedId,
      name: 'Peer A',
    }, 10_000);

    const second = recordPendingDiscovery({
      address: '198.51.100.20',
      port: 7777,
      instanceId: sharedId,
      name: 'Peer B',
    }, 20_000);

    expect(first.queued).toBe(true);
    expect(second.queued).toBe(true);
    expect(second.updated).toBe(false);
    expect(second.discovery.id).not.toBe(first.discovery.id);

    // First entry must keep its original address, port, and name intact
    expect(getPendingDiscovery(first.discovery.id, 20_000)).toMatchObject({
      id: first.discovery.id,
      address: '192.0.2.10',
      port: 5555,
      instanceId: sharedId,
      name: 'Peer A',
      announceCount: 1,
    });

    // Second source IP is stored separately with its own endpoint and name
    expect(getPendingDiscovery(second.discovery.id, 20_000)).toMatchObject({
      id: second.discovery.id,
      address: '198.51.100.20',
      port: 7777,
      instanceId: sharedId,
      name: 'Peer B',
      announceCount: 1,
    });

    expect(listPendingDiscoveries(20_000)).toHaveLength(2);
  });

  it('caps entries per source IP and globally', () => {
    for (let i = 0; i < PENDING_DISCOVERY_MAX_PER_IP; i += 1) {
      const res = recordPendingDiscovery({
        address: '192.0.2.10',
        port: 5555 + i,
        instanceId: `00000000-0000-4000-8000-00000000000${i}`,
        name: `peer-${i}`,
      }, 10_000 + i);
      expect(res.queued).toBe(true);
    }

    const overflowIp = recordPendingDiscovery({
      address: '192.0.2.10',
      port: 5999,
      instanceId: '00000000-0000-4000-8000-000000000099',
      name: 'peer-overflow',
    }, 10_100);
    expect(overflowIp).toMatchObject({ queued: false, reason: 'per-ip-limit', discovery: null });

    // Fill the remaining global slots from distinct IPs
    for (let i = PENDING_DISCOVERY_MAX_PER_IP; i < PENDING_DISCOVERY_MAX_TOTAL; i += 1) {
      const ip = `198.51.100.${i}`;
      const res = recordPendingDiscovery({
        address: ip,
        port: 5555,
        instanceId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        name: `global-${i}`,
      }, 10_200 + i);
      expect(res.queued).toBe(true);
    }

    const overflowGlobal = recordPendingDiscovery({
      address: '203.0.113.55',
      port: 5555,
      instanceId: '99999999-9999-4999-8999-999999999999',
      name: 'too-many',
    }, 20_000);
    expect(overflowGlobal).toMatchObject({ queued: false, reason: 'queue-full', discovery: null });
    expect(listPendingDiscoveries(20_000)).toHaveLength(PENDING_DISCOVERY_MAX_TOTAL);
  });

  it('prunes expired entries after TTL and supports get/remove', () => {
    const start = 50_000;
    const { discovery } = recordPendingDiscovery({
      address: '192.0.2.20',
      port: 5555,
      instanceId: '22222222-2222-4222-8222-222222222222',
      name: 'Expiring',
    }, start);

    expect(getPendingDiscovery(discovery.id, start + 1_000)).toMatchObject({ id: discovery.id });
    expect(listPendingDiscoveries(start + PENDING_DISCOVERY_TTL_MS + 1)).toEqual([]);
    expect(getPendingDiscovery(discovery.id, start + PENDING_DISCOVERY_TTL_MS + 1)).toBeNull();

    const { discovery: second } = recordPendingDiscovery({
      address: '192.0.2.21',
      port: 5555,
      instanceId: '33333333-3333-4333-8333-333333333333',
      name: 'Removable',
    }, start + PENDING_DISCOVERY_TTL_MS + 10);
    expect(removePendingDiscovery(second.id, start + PENDING_DISCOVERY_TTL_MS + 10)).toMatchObject({ id: second.id });
    expect(removePendingDiscovery(second.id, start + PENDING_DISCOVERY_TTL_MS + 10)).toBeNull();
  });
});
