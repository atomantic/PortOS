/** Synthetic request and schema cases spanning the validator behavior relied on by PortOS. */
import { createHash } from 'node:crypto';

// Tag values before hashing. JSON alone conflates undefined, null
// and non-finite numbers, and drops explicitly present undefined properties.
function canonicalValue(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && Object.is(value, -0)) return ['number', '-0'];
    return [typeof value, String(value)];
  }
  if (Array.isArray(value)) return ['array', Array.from(value, canonicalValue)];
  return ['object', Object.keys(value).sort().map(key => [key, canonicalValue(value[key])])];
}

export function parseDigest(schema, inputs) {
  const results = inputs.map(input => {
    const result = schema.safeParse(input);
    return result.success ? [true, result.data] : [false, result.error.issues];
  });
  return createHash('sha256').update(JSON.stringify(canonicalValue(results))).digest('hex');
}

// Each variant either replaces the whole example or changes selected fields.
// Keep the fixture readable without repeating the other request fields.
export function unpackInputs([example, variants]) {
  return [undefined, ...variants.map(([patch, value]) => {
    if (!patch) return value;
    const input = structuredClone(example);
    for (const [path, replacement] of value) {
      const parent = path.slice(0, -1).reduce((node, key) => node[key], input);
      const key = path.at(-1);
      if (replacement === undefined) delete parent[key];
      else Object.defineProperty(parent, key, { value: replacement, writable: true, enumerable: true, configurable: true });
    }
    return input;
  })];
}

export function validatorCases(z) {
  const object = z.object({ name: z.string().trim().min(2).max(4) });
  const discriminator = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('text'), value: z.string() }),
    z.object({ kind: z.literal('count'), value: z.number().int() }),
  ]);
  const fixedKeys = z.enum(['left', 'right']);
  const padding = ['', ' a ', ' ab ', 'abcdef', 3, null, undefined];
  const optional = [undefined, null, '', ' A ', 2];
  const objects = [undefined, null, {}, { name: ' ab ' }, { name: 'x', extra: true }, { name: ' ab ', extra: true }, { name: ' ab ', extra: 'x' }];
  const records = [{}, { left: 1 }, { left: 1, right: 2 }, { left: true, right: 2 }, { extra: 1 }, null];
  const uuid = ['123e4567-e89b-12d3-a456-426614174000', '123e4567-e89b-12d3-0456-426614174000', '00000000-0000-0000-0000-000000000000', 'bad'];
  const dates = ['2024-02-29T12:34:56Z', '2023-02-29T12:34:56Z', '2024-02-29T12:34:56+02:00', '2024-02-29T12:34:56.010Z', '2024-02-29T12:34:56'];
  return {
    bounds: [z.string().trim().min(2).max(4), padding],
    regex: [z.string().startsWith('a').regex(/^[a-z]+$/).length(2), ['', 'bc', 'aB', 'ab', 'abc']],
    number: [z.number().int().min(1).max(10).multipleOf(2), [-1, 0, 1, 2, 2.5, 10, 11, 1e20, NaN, Infinity, '2']],
    positive: [z.number().finite().positive(), [-1, 0, 1, Infinity, -Infinity, NaN]],
    coerceNumber: [z.coerce.number().nonnegative(), ['', '1', 'x', null, false, true, undefined, {}]],
    coerceString: [z.coerce.string().trim().toLowerCase(), optional],
    default: [z.string().trim().toLowerCase().default(' U ').optional(), optional],
    prefault: [z.string().trim().toLowerCase().prefault(' U ').optional(), optional],
    catch: [z.string().min(2).catch('fallback'), optional],
    preprocessOutside: [z.preprocess(input => input === '' ? undefined : input, z.string().optional()), optional],
    preprocessInside: [z.preprocess(input => input === '' ? undefined : input, z.string()).optional(), optional],
    refine: [z.string().min(2).refine(value => value === 'ok', { message: 'Expected ok' }), ['', 'no', 'ok', 0]],
    superRefine: [object.superRefine((value, ctx) => {
      if (value.name !== 'ab') ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['name'], message: 'Expected ab' });
    }), objects],
    pipe: [z.string().transform(text => text.length).pipe(z.number().min(2)), padding],
    strip: [object.strip(), objects],
    strict: [object.strict(), objects],
    passthrough: [object.passthrough(), objects],
    catchall: [object.catchall(z.string()), objects],
    partial: [z.strictObject({ name: z.string().trim().default('test') }).partial(), [...objects, { name: undefined }]],
    loose: [z.looseObject({ name: z.string() }), objects],
    record: [z.record(fixedKeys, z.number()), records],
    partialRecord: [z.partialRecord(fixedKeys, z.number()), records],
    union: [z.union([z.literal('abc'), z.string().min(4), z.number().positive()]), ['', 'abc', -1, -1.5, {}, null]],
    discriminator: [discriminator, [null, {}, { kind: 'other' }, { kind: 'count', value: '2' }, { kind: 'text', value: 'ok' }]],
    intersection: [z.intersection(object, z.object({ value: z.number() })), [...objects, { name: ' ab ', value: 2 }]],
    tuple: [z.tuple([z.string(), z.number()]), [[], ['a'], [true, 3], ['a', 3], ['a', 3, null], {}]],
    array: [z.array(z.string().min(1)).min(1).max(2), [[], [''], ['a'], ['a', '', 'b'], {}]],
    uuid: [z.uuid(), uuid],
    guid: [z.string().guid(), uuid],
    datetime: [z.iso.datetime(), dates],
    datetimeOffset: [z.string().datetime({ offset: true }), dates],
    datetimePrecision: [z.iso.datetime({ precision: 3, local: true }), dates],
    date: [z.iso.date(), ['2024-02-29', '2023-02-29', '2024-02-30', '2024-02-29T00:00:00Z']],
    url: [z.url(), ['https://example.com', 'mailto:test@example.com', 'example.com', ' https://example.com ']],
    email: [z.string().email(), ['test@example.com', 'test+tag@example.com', 'test@localhost', 'a..b@example.com']],
    json: [z.json(), [{ nested: [1, null, {}, 'text'] }, 1, undefined, Infinity, { value: undefined }]],
    neither: [z.never(), [undefined, null, 'x']],
    nullish: [z.string().nullish(), optional],
    choices: [z.enum(['x', 'y', 'z']).exclude(['z']).or(z.null()), [null, undefined, 'x', 'z']],
    custom: [z.custom(value => typeof value === 'string' && value.startsWith('prefix:'), 'Expected prefix'), [null, 'prefix:value', 'value']],
  };
}

// Kept separate from the historical digests so the expected issues and the
// values passed to refinements can be asserted directly.
export function validatorRegressionCases(z) {
  const reject = (_value, ctx) => {
    ctx.addIssue({ code: 'custom', message: 'bad' });
    return z.NEVER;
  };
  const part = z.intersection(
    z.object({ id: z.string().trim().min(2) }),
    z.object({ pos: z.tuple([z.number(), z.number()]).default([0, 0]) }),
  );
  const rejectedOptions = [{ code: 'custom', path: ['opts'], message: 'bad' }];

  return {
    transform: [z.object({ opts: z.unknown().transform(reject) }), { opts: 5 }, rejectedOptions],
    preprocess: [z.object({ opts: z.preprocess(reject, z.string()) }), { opts: 5 }, rejectedOptions],
    intersection: [
      z.object({ part }),
      { part: { id: ' 5 ' } },
      [{
        code: 'too_small', origin: 'string', minimum: 2, inclusive: true,
        path: ['part', 'id'], message: 'Too small: expected string to have >=2 characters',
      }],
      { part: { id: '5', pos: [0, 0] } },
    ],
  };
}

export async function publishedContracts(z) {
  const { API_OPERATION_CONTRACTS } = await import('../../../lib/apiOperationContracts.js');
  const { SOCKET_EVENT_CONTRACTS } = await import('../../../lib/socketEventContracts.js');
  const { advertiseAgentContextTools } = await import('../../../lib/agent/agentContextValidation.js');
  const { getCosToolCatalog } = await import('../../../services/cos/cosToolRegistry.js');
  const tools = getCosToolCatalog().tools;
  const sample = z.object({
    number: z.coerce.number().int().min(0).default(1),
    label: z.string().trim().min(1).describe('A label').optional(),
    nested: z.union([z.literal('yes'), z.null()]),
  });
  return {
    api: API_OPERATION_CONTRACTS,
    sockets: SOCKET_EVENT_CONTRACTS,
    agentContextTools: advertiseAgentContextTools(),
    cosToolInputs: tools.map(tool => [tool.name, tool.input_schema]),
    modes: [z.toJSONSchema(sample), z.toJSONSchema(sample, { io: 'input' })],
  };
}
