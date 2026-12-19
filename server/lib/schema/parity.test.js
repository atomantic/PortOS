import { describe, expect, it } from 'vitest';
import { parseDigest, unpackInputs, validatorCases } from './fixtures/validatorCases.js';
import fixture from './fixtures/zodBehavior.json' with { type: 'json' };
import { z } from './index.js';
import { isGeneratedJSONSchema } from './jsonSchema.js';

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

const DRAFT = 'https://json-schema.org/draft/2020-12/schema';
const CAPTURE_PROPERTIES = {
  number: { default: 1, type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  label: { type: 'string', minLength: 1, description: 'A label' },
  nested: { anyOf: [{ type: 'string', const: 'yes' }, { type: 'null' }] },
};

// Collect every generated schema, including those embedded in handwritten envelopes.
function collectGeneratedSchemas(value, path, found = []) {
  if (isGeneratedJSONSchema(value)) found.push([path, value]);
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) collectGeneratedSchemas(child, `${path}.${key}`, found);
  }
  return found;
}

async function liveContracts() {
  const { API_OPERATION_CONTRACTS } = await import('../apiOperationContracts.js');
  const { SOCKET_EVENT_CONTRACTS } = await import('../socketEventContracts.js');
  const { advertiseAgentContextTools } = await import('../agent/agentContextValidation.js');
  const { getCosToolCatalog } = await import('../../services/cos/cosToolRegistry.js');
  const { loadRouteInputContracts } = await import('../apiContracts/routeInputs.js');
  return {
    api: API_OPERATION_CONTRACTS,
    routeInputs: Object.fromEntries((await loadRouteInputContracts()).contracts),
    sockets: SOCKET_EVENT_CONTRACTS,
    agentContextTools: Object.fromEntries(
      advertiseAgentContextTools().map(({ name, inputSchema, outputSchema }) => [name, { inputSchema, outputSchema }]),
    ),
    cosTools: Object.fromEntries(
      getCosToolCatalog().tools.map(({ name, input_schema, output_schema }) => [name, { input_schema, output_schema }]),
    ),
  };
}

describe('Owned JSON Schema generation', () => {
  const sample = z.object({
    number: z.coerce.number().int().min(0).default(1),
    label: z.string().trim().min(1).describe('A label').optional(),
    nested: z.union([z.literal('yes'), z.null()]),
  });

  it('emits the Zod-compatible output schema', () => {
    expect(z.toJSONSchema(sample)).toStrictEqual({
      $schema: DRAFT,
      type: 'object',
      properties: CAPTURE_PROPERTIES,
      required: ['number', 'nested'],
      additionalProperties: false,
    });
  });

  it('emits the Zod-compatible input schema', () => {
    expect(z.toJSONSchema(sample, { io: 'input' })).toStrictEqual({
      $schema: DRAFT,
      type: 'object',
      properties: CAPTURE_PROPERTIES,
      required: ['nested'],
    });
  });

  it('publishes unrepresentable members as any value only when asked, and an undefined fallback as no default', () => {
    const custom = z.object({ id: z.string(), payload: z.custom((value) => value instanceof Uint8Array) });
    expect(() => z.toJSONSchema(custom)).toThrow('cannot be represented');
    expect(z.toJSONSchema(custom, { unrepresentable: 'any' }).properties.payload).toStrictEqual({});

    const lenient = z.object({ peerId: z.string().max(10).catch(undefined) });
    const { peerId } = z.toJSONSchema(lenient, { io: 'input' }).properties;
    expect(JSON.parse(JSON.stringify(peerId))).toStrictEqual({ type: 'string', maxLength: 10 });
  });

  let cachedLiveContracts;
  const getLiveContracts = () => (cachedLiveContracts ??= liveContracts());

  it('keeps every generated schema in the published contracts structurally valid without pinning their keys', async () => {
    const contracts = await getLiveContracts();
    for (const [group, contract] of Object.entries(contracts)) {
      const schemas = collectGeneratedSchemas(contract, group);
      expect(schemas.length, `${group} publishes generated schemas`).toBeGreaterThan(0);
      for (const [path, schema] of schemas) {
        expect(schema && typeof schema === 'object' && !Array.isArray(schema), path).toBe(true);
        expect(() => z.fromJSONSchema(schema), path).not.toThrow();
      }
    }
  });

  it('keeps generated socket schemas, including those in mixed contracts', async () => {
    const { sockets } = await getLiveContracts();
    const schemas = Object.fromEntries(collectGeneratedSchemas(sockets, 'sockets'));

    expect(schemas['sockets.app:deploy.payloadSchema']).toMatchObject({ type: 'object' });
    expect(schemas['sockets.app:deploy:complete.payloadSchema']).toMatchObject({ type: 'object' });
    expect(schemas['sockets.voice:realtime:interrupt.client-to-server.payloadSchema']).toMatchObject({ type: 'object' });
    expect(schemas['sockets.voice:tool.payloadSchema.properties.sourceCards']).toMatchObject({ type: 'array' });
    expect(Object.keys(schemas).some(path => path.startsWith('sockets.voice:realtime:audio.'))).toBe(false);
    expect(Object.keys(schemas).some(path => path.startsWith('sockets.sync:progress.'))).toBe(false);
  });
});
