import { describe, expect, it } from 'vitest';
import { z } from './index.js';
import continuityContracts from '../../test/fixtures/zodParity/continuityContracts.json' with { type: 'json' };
import exportedSchemaDeltas from '../../test/fixtures/zodParity/exportedSchemaDeltas.json' with { type: 'json' };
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
    const cases = new Map(fixture.exports.map(([file, name, ...recording]) => [`${file}#${name}`, recording]));
    for (const [key, [inputs, digest]] of Object.entries(exportedSchemaDeltas)) {
      expect(cases.has(key), key).toBe(true);
      cases.set(key, [inputs ?? cases.get(key)[0], digest]);
    }

    const modules = new Map();
    for (const [key, [inputs, hash]] of cases) {
      const [file, name] = key.split('#');
      if (!modules.has(file)) modules.set(file, await import(new URL(file, ROOT).href));
      const schema = modules.get(file)[name];
      expect(typeof schema?.safeParse, key).toBe('function');
      const values = unpackInputs(inputs);
      const actual = parseDigest(schema, values);
      if (filter && key.includes(filter) && actual !== hash) {
        console.info(key, values.map(input => ({ input, result: schema.safeParse(input) })));
      }
      expect(actual, key).toBe(hash);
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
        'sharing:watcher:changed': {
          direction: 'server-to-client',
          summary: 'Watch health for a registered share bucket, including the next retry when scheduled.',
          payloadSchema: {
            type: 'object',
            required: ['bucketId', 'watch'],
            additionalProperties: false,
            properties: {
              bucketId: { type: 'string' },
              watch: {
                type: 'object',
                required: ['status', 'code', 'failedAt', 'nextRetryAt'],
                additionalProperties: false,
                properties: {
                  status: { type: 'string', enum: ['attached', 'failed', 'detached'] },
                  code: { type: ['string', 'null'] },
                  failedAt: { type: ['string', 'null'], format: 'date-time' },
                  nextRetryAt: { type: ['string', 'null'], format: 'date-time' },
                },
              },
            },
          },
        },
        'cos:insights:changed': {
          direction: 'server-to-client',
          summary: 'Invalidate actionable insights after leftover-branch findings change.',
          payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
        'detect:start': {
          ...fixture.contracts.sockets['detect:start'],
          payloadSchema: {
            ...fixture.contracts.sockets['detect:start'].payloadSchema,
            properties: {
              ...fixture.contracts.sockets['detect:start'].payloadSchema.properties,
              path: { type: 'string', minLength: 1, maxLength: 4096 },
            },
          },
        },
        'error:recover': {
          ...fixture.contracts.sockets['error:recover'],
          payloadSchema: {
            ...fixture.contracts.sockets['error:recover'].payloadSchema,
            properties: {
              ...fixture.contracts.sockets['error:recover'].payloadSchema.properties,
              code: { type: 'string', minLength: 1, maxLength: 200 },
            },
          },
        },
        'logs:subscribe': {
          ...fixture.contracts.sockets['logs:subscribe'],
          payloadSchema: {
            ...fixture.contracts.sockets['logs:subscribe'].payloadSchema,
            properties: {
              ...fixture.contracts.sockets['logs:subscribe'].payloadSchema.properties,
              processName: { type: 'string', minLength: 1, maxLength: 200 },
            },
          },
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
