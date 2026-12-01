import { describe, expect, it } from 'vitest';
import { z } from './index.js';
import continuityContracts from '../../test/fixtures/zodParity/continuityContracts.json' with { type: 'json' };
import fixture from '../../test/fixtures/zodParity/zodParity.json' with { type: 'json' };
import { parseDigest, publishedContracts, unpackInputs, validatorCases } from '../../test/fixtures/zodParity/parityCases.js';

const ROOT = new URL('../../../', import.meta.url);

describe('Owned schema parity with Zod 4.6.7', () => {
  it.each(Object.entries(validatorCases(z)))('preserves the %s behavior', (name, [schema, inputs]) => {
    expect(parseDigest(schema, inputs)).toBe(fixture.behavioral[name]);
  });

  it('rejects a safeParse stub that accepts every input unchanged', () => {
    const stub = { safeParse: input => ({ success: true, data: input }) };
    expect(parseDigest(stub, validatorCases(z).strict[1])).not.toBe(fixture.behavioral.strict);
  });

  it('preserves the results of exported request and data schemas', async () => {
    const filter = process.env.PORTOS_SCHEMA_PARITY_CASE;
    const modules = new Map();
    for (const [file, name, inputs, hash] of fixture.exports) {
      if (!modules.has(file)) modules.set(file, await import(new URL(file, ROOT).href));
      const schema = modules.get(file)[name];
      expect(typeof schema?.safeParse, `${file}#${name}`).toBe('function');
      const values = unpackInputs(inputs);
      const actual = parseDigest(schema, values);
      if (filter && `${file}#${name}`.includes(filter) && actual !== hash) {
        console.info(`${file}#${name}`, values.map(input => ({ input, result: schema.safeParse(input) })));
      }
      expect(actual, `${file}#${name}`).toBe(hash);
    }
  }, 60_000);

  it('preserves API, socket, Agent Context and CoS tool JSON Schema', async () => {
    // Keep the historical Zod reference intact. Add new published contracts in
    // their catalog position, so parity still catches unsolicited wire changes.
    const tools = [...fixture.contracts.cosToolInputs];
    const firstVoiceTool = tools.findIndex(([name]) => name === 'brain.capture');
    tools.splice(firstVoiceTool, 0, ...continuityContracts.cosToolInputs);
    expect(await publishedContracts(z)).toStrictEqual({
      ...fixture.contracts,
      sockets: {
        ...fixture.contracts.sockets,
        ...continuityContracts.sockets,
        'cos:insights:changed': {
          direction: 'server-to-client',
          summary: 'Invalidate actionable insights after leftover-branch findings change.',
          payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
      },
      cosToolInputs: tools,
    });
  });

  it('preserves the parse results of the tool JSON Schema round trip', () => {
    for (const [name, jsonSchema] of fixture.contracts.cosToolInputs) {
      const [inputs, hash] = fixture.roundTrips[name];
      expect(parseDigest(z.fromJSONSchema(jsonSchema), unpackInputs(inputs)), name).toBe(hash);
    }
  });
});
