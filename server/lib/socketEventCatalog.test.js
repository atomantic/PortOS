import { describe, expect, it } from 'vitest';
import { buildSocketEventCatalog } from './socketEventCatalog.js';
import { SOCKET_EVENT_ROOMS } from './socketContracts/rooms.js';
import { SOCKET_EVENT_CONTRACTS, socketEventContract, socketEventContractDirections } from './socketEventContracts.js';

const FORBIDDEN_FALSE_POSITIVE_EVENTS = [
  'literal', 'close', 'end', 'timeout', 'error', 'connect', 'connect_error', 'disconnect',
];
const FORBIDDEN_FALSE_POSITIVE_DOMAINS = [
  'literal', 'close', 'end', 'timeout', 'connect', 'connect_error', 'disconnect',
];

describe('socket event catalog', () => {
  it('projects domains, directions, and runtime-backed coverage without positional metadata', async () => {
    const catalog = await buildSocketEventCatalog();
    expect(catalog.schemaVersion).toBe(2);
    expect(catalog.stats.events).toBeGreaterThan(100);
    expect(catalog.stats.modeled).toBe(Object.keys(SOCKET_EVENT_CONTRACTS).length);
    expect(catalog).not.toHaveProperty('regenerateCommand');
    expect(catalog.events.every((event) => !('sources' in event) && !('line' in event))).toBe(true);
    expect(catalog.domains.find((domain) => domain.id === 'cos').events).toBeGreaterThan(5);
    expect(catalog.events.find((event) => event.event === 'shell:input')).toMatchObject({
      contractStatus: 'modeled',
      modeledDirections: ['client-to-server'],
      payloadSchemas: { 'client-to-server': expect.objectContaining({ type: 'object' }) },
    });
    expect(catalog.events.find((event) => event.event === 'cos:mind:event')).toMatchObject({
      contractStatus: 'generated',
      directions: ['server-to-client'],
    });
  });

  it('surfaces 100% of SOCKET_EVENT_CONTRACTS as modeled with zero dropped contracts or direction mismatches', async () => {
    const catalog = await buildSocketEventCatalog();
    const byEvent = new Map(catalog.events.map((event) => [event.event, event]));
    const dropped = [];
    const mismatches = [];

    for (const [name, entry] of Object.entries(SOCKET_EVENT_CONTRACTS)) {
      const expectedDirections = socketEventContractDirections(entry).sort();
      expect(expectedDirections.length, `${name} contract directions`).toBeGreaterThan(0);
      const item = byEvent.get(name);
      if (!item) {
        dropped.push(name);
        continue;
      }
      const missingDirections = expectedDirections.filter((dir) => !item.modeledDirections.includes(dir));
      if (item.contractStatus !== 'modeled' || missingDirections.length > 0) {
        mismatches.push({ name, expectedDirections, modeledDirections: item.modeledDirections, directions: item.directions });
      }
    }

    expect(dropped).toEqual([]);
    expect(mismatches).toEqual([]);
  });

  it('matches the room assignments shared with the client guard', () => {
    const publishedRooms = Object.fromEntries(Object.keys(SOCKET_EVENT_CONTRACTS).flatMap(event => {
      const room = socketEventContract(event, 'server-to-client')?.room;
      return room ? [[event, room]] : [];
    }));
    expect(publishedRooms).toEqual(SOCKET_EVENT_ROOMS);
  });

  it('excludes comment, raw net.Socket, and transport lifecycle false positives', async () => {
    const catalog = await buildSocketEventCatalog();
    const eventNames = new Set(catalog.events.map((event) => event.event));
    const domainIds = new Set(catalog.domains.map((domain) => domain.id));
    for (const name of FORBIDDEN_FALSE_POSITIVE_EVENTS) {
      expect(eventNames.has(name), `unexpected event ${name}`).toBe(false);
    }
    for (const domain of FORBIDDEN_FALSE_POSITIVE_DOMAINS) {
      expect(domainIds.has(domain), `unexpected domain ${domain}`).toBe(false);
    }
  });

  it('models both directions of bidirectional voice:realtime:audio and voice:realtime:interrupt', async () => {
    const catalog = await buildSocketEventCatalog();
    for (const name of ['voice:realtime:audio', 'voice:realtime:interrupt']) {
      const entry = catalog.events.find((event) => event.event === name);
      expect(entry, name).toMatchObject({
        contractStatus: 'modeled',
        directions: ['client-to-server', 'server-to-client'],
        modeledDirections: ['client-to-server', 'server-to-client'],
        payloadSchemas: {
          'client-to-server': expect.objectContaining({ type: 'object' }),
          'server-to-client': expect.objectContaining({ type: 'object' }),
        },
      });
    }
  });
});
