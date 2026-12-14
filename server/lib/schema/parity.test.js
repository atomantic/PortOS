import { describe, expect, it } from 'vitest';
import { publishedContracts } from '../../../scripts/regen-published-contracts-snapshot.js';
import snapshot from './fixtures/publishedContracts.snapshot.json' with { type: 'json' };
import { parseDigest, unpackInputs, validatorCases } from './fixtures/validatorCases.js';
import fixture from './fixtures/zodBehavior.json' with { type: 'json' };
import { z } from './index.js';

describe('Owned schema parity with Zod 4.6.7', () => {
  it.each(Object.entries(validatorCases(z)))('preserves the %s behavior', (name, [schema, inputs]) => {
    expect(parseDigest(schema, inputs)).toBe(fixture.behavioral[name]);
  });

  it('rejects a safeParse stub that accepts every input unchanged', () => {
    const stub = { safeParse: input => ({ success: true, data: input }) };
    expect(parseDigest(stub, validatorCases(z).strict[1])).not.toBe(fixture.behavioral.strict);
  });

  it('preserves the parse results of the tool JSON Schema round trip', () => {
    for (const [name, jsonSchema, inputs, hash] of fixture.roundTrips) {
      expect(parseDigest(z.fromJSONSchema(jsonSchema), unpackInputs(inputs)), name).toBe(hash);
    }
  });
});

it('matches the generated JSON Schemas in published API, socket, Agent Context and CoS tool contracts', async () => {
  expect(
    await publishedContracts(z),
    'For intentional contract changes, run node scripts/regen-published-contracts-snapshot.js and review the diff.',
  ).toStrictEqual(snapshot);
});

it('keeps generated socket schemas, including those in mixed contracts', async () => {
  const { sockets } = await publishedContracts(z);

  expect(sockets['app:deploy'].payloadSchema).toMatchObject({ type: 'object' });
  expect(sockets['app:deploy:complete'].payloadSchema).toMatchObject({ type: 'object' });
  expect(sockets['voice:realtime:interrupt']).toEqual({
    'client-to-server': { payloadSchema: expect.objectContaining({ type: 'object' }) },
  });
  expect(sockets['voice:tool']).toEqual({
    payloadSchema: { properties: { sourceCards: expect.objectContaining({ type: 'array' }) } },
  });
  expect(sockets).not.toHaveProperty('voice:realtime:audio');
  expect(sockets).not.toHaveProperty('sync:progress');
});
