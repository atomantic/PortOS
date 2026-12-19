import { describe, expect, it } from 'vitest';
import { buildAsyncApiSpec } from './asyncApiSpec.js';

describe('AsyncAPI spec', () => {
  // Build once across the suite instead of rescanning the repo three times.
  let cachedSpec;
  const getSpec = () => (cachedSpec ??= buildAsyncApiSpec({ baseUrl: 'https://portos.example.test', version: '1.2.3' }));

  it('builds AsyncAPI 3 channels and direction-aware operations from the socket catalog', async () => {
    const spec = await getSpec();
    expect(spec.asyncapi).toBe('3.0.0');
    expect(spec.info.version).toBe('1.2.3');
    expect(spec.servers.local).toMatchObject({ host: 'portos.example.test', protocol: 'socket.io', pathname: '/socket.io' });
    expect(Object.keys(spec.channels).length).toBeGreaterThan(100);
    expect(Object.values(spec.channels).some((channel) => channel.address === 'cos:mind:event')).toBe(true);
    expect(Object.values(spec.operations).some((operation) => operation.action === 'send')).toBe(true);
    expect(Object.values(spec.operations).some((operation) => operation.action === 'receive')).toBe(true);
    expect(Object.values(spec.components.messages).some((message) => message['x-portos-contract-status'] === 'modeled')).toBe(true);
    expect(Object.values(spec.components.messages).every((message) => !('x-portos-source' in message))).toBe(true);
  });

  it('declares every dynamic channel address parameter', async () => {
    const spec = await getSpec();
    for (const channel of Object.values(spec.channels)) {
      const names = [...channel.address.matchAll(/\{([A-Za-z_$][\w$]*)\}/g)].map((match) => match[1]);
      expect(Object.keys(channel.parameters || {}).sort()).toEqual([...new Set(names)].sort());
    }
  });

  it('omits comment/TCP/transport false positives and publishes both directions for bidirectional realtime voice events', async () => {
    const spec = await getSpec();
    const addresses = new Set(Object.values(spec.channels).map((channel) => channel.address));
    for (const bogus of ['literal', 'close', 'end', 'timeout', 'error', 'connect', 'connect_error', 'disconnect']) {
      expect(addresses.has(bogus), bogus).toBe(false);
    }
    for (const name of ['voice:realtime:audio', 'voice:realtime:interrupt']) {
      const messages = Object.values(spec.components.messages).filter((message) => message.name === name);
      expect(messages, name).toHaveLength(2);
      for (const message of messages) {
        expect(message['x-portos-contract-status']).toBe('modeled');
        expect(message.payload).toMatchObject({ type: 'object' });
      }
      expect(new Set(messages.map((message) => message.title)).size).toBe(2);
    }
  });
});
