import { describe, expect, it } from 'vitest';
import { buildSocketEventCatalog } from './socketEventCatalog.js';
import { SOCKET_EVENT_ROOMS } from './socketContracts/rooms.js';
import { SOCKET_EVENT_CONTRACTS, socketEventContract, socketEventContractDirections } from './socketEventContracts.js';

// Domains whose every observed event must carry a payload schema, so a new CoS, Mind, Music Video,
// Media or local-runtime event cannot ship unmodeled. Extend this list as a domain reaches full
// coverage; it never shrinks. The `<room>:subscribed`/`:unsubscribed` acks are payload-free frames
// answering a subscribe request and are exempt, as in the inventory guard.
const FULLY_MODELED_DOMAINS = [
  'cos', 'music-video',
  'media', 'media-jobs', 'media-prompt-history', 'image-gen', 'video-gen', 'audio-gen', 'sprites',
  'providers', 'llamaServer', 'mtplx', 'slotstream', 'footageArchive',
];
const SUBSCRIPTION_ACK = /:(?:un)?subscribed$/;
const FORBIDDEN_FALSE_POSITIVE_EVENTS = [
  'literal', 'close', 'end', 'timeout', 'error', 'connect', 'connect_error', 'disconnect',
];
const FORBIDDEN_FALSE_POSITIVE_DOMAINS = [
  'literal', 'close', 'end', 'timeout', 'connect', 'connect_error', 'disconnect',
];

describe('socket event catalog', () => {
  // Build the repo-wide socket catalog once per suite instead of 23 times.
  let cachedCatalog;
  const getCatalog = () => (cachedCatalog ??= buildSocketEventCatalog());

  it('projects domains, directions, and runtime-backed coverage without positional metadata', async () => {
    const catalog = await getCatalog();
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
      contractStatus: 'modeled',
      directions: ['server-to-client'],
      payloadSchemas: { 'server-to-client': expect.objectContaining({ type: 'object', required: expect.arrayContaining(['eventId', 'kind']) }) },
    });
    expect(catalog.events.find((event) => event.event === 'cos:subscribe')).toMatchObject({
      contractStatus: 'modeled',
      modeledDirections: ['client-to-server'],
      payloadSchemas: { 'client-to-server': expect.objectContaining({ properties: { taskLists: expect.any(Object) } }) },
    });
  });

  it('surfaces 100% of SOCKET_EVENT_CONTRACTS as modeled with zero dropped contracts or direction mismatches', async () => {
    const catalog = await getCatalog();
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
    const catalog = await getCatalog();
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
    const catalog = await getCatalog();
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

  it.each(FULLY_MODELED_DOMAINS)('models every event of the %s domain', async (domain) => {
    const catalog = await getCatalog();
    const events = catalog.events.filter((event) => event.domain === domain && !SUBSCRIPTION_ACK.test(event.event));
    expect(events.length, `${domain} has events`).toBeGreaterThan(0);
    const unmodeled = events.filter((event) => event.contractStatus !== 'modeled'
      || event.modeledDirections.some((direction) => !event.payloadSchemas[direction]));
    expect(unmodeled.map((event) => event.event)).toEqual([]);
  });

  // Payload-free signals (`shell:list`, `voice:reset`, ...) are modeled without a schema; every other
  // event of these domains must carry one per modeled direction.
  const PAYLOAD_FREE = new Set([
    'shell:list', 'shell:release-views', 'voice:reset', 'voice:output:available', 'voice:output:claim',
    'voice:call:attach', 'voice:call:detach', 'voice:call:hangup', 'voice:capture:start', 'voice:capture:stop',
    'voice:realtime:start', 'voice:realtime:stop', 'hosted:session:end', 'hosted:mic:start', 'hosted:turn:abort',
    'voice:avatar:changed', 'voice:avatar:library:changed', 'voice:llm:residency:changed', 'voice:conversationalGemma:changed',
    'voice:qwen3:install-changed', 'voice:realtime:install-changed',
  ]);
  it.each(['voice', 'hosted', 'generated-preview', 'shell'])('models every %s event and gives each payload-bearing one a schema', async (domain) => {
    const catalog = await getCatalog();
    const events = catalog.events.filter((event) => event.domain === domain && !SUBSCRIPTION_ACK.test(event.event));
    expect(events.length, `${domain} has events`).toBeGreaterThan(0);
    expect(events.filter((event) => event.contractStatus !== 'modeled').map((event) => event.event)).toEqual([]);
    const unschematized = events
      .filter((event) => !PAYLOAD_FREE.has(event.event))
      .filter((event) => event.modeledDirections.some((direction) => !event.payloadSchemas[direction]));
    expect(unschematized.map((event) => event.event)).toEqual([]);
  });

  it('keeps the modeled-event ratchet above 67% overall and 70% of client-to-server events', async () => {
    const catalog = await getCatalog();
    expect(catalog.stats.modeled / catalog.events.length).toBeGreaterThan(0.67);
    const inbound = catalog.events.filter((event) => event.directions.includes('client-to-server'));
    const modeledInbound = inbound.filter((event) => event.modeledDirections.includes('client-to-server'));
    expect(modeledInbound.length / inbound.length).toBeGreaterThan(0.7);
  });
});
