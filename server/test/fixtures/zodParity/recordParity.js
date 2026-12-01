/** Record exported schema behavior and published schema contracts against the pinned Zod release. */
import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import zodPackage from 'zod/package.json' with { type: 'json' };
import { DATA_ROOT_ENV } from '../../../lib/dataRoot.js';
import { parseDigest, publishedContracts, unpackInputs, validatorCases } from './parityCases.js';

const ROOT = new URL('../../../../', import.meta.url);
const fixturePath = new URL('./zodParity.json', import.meta.url);

const textExamples = [
  '', 'x', 'test', 'example-id', 'a b', '0', '2024-02-29', '2024-02-29T12:34:56Z',
  '123e4567-e89b-12d3-a456-426614174000', 'https://example.com', 'test@example.com',
];

const checkDefs = def => (def.checks ?? []).map(check => check._zod.def);
const lengthChecks = new Set(['min_length', 'max_length', 'length_equals']);
const numberChecks = new Set(['less_than', 'greater_than', 'multiple_of']);
const MAX_GENERATED_LENGTH = 256;
const MAX_GENERATED_ARRAY_LENGTH = 12;

function boundedLengths(value) {
  return [value - 1, value, value + 1].filter(length => length >= 0 && length <= MAX_GENERATED_LENGTH);
}

function unique(inputs) {
  const seen = new Set();
  return inputs.filter(input => {
    const key = JSON.stringify(input);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function firstAccepted(schema, inputs) {
  return inputs.find(input => schema.safeParse(input).success) ?? inputs[0];
}

function primitiveInputs(def) {
  const checks = checkDefs(def);
  switch (def.type) {
    case 'string':
      return [
        ...(def.format || checks.some(check => check.format) ? textExamples : ['', 'x', 'test']),
        ...checks.flatMap(check => {
          if (lengthChecks.has(check.check)) return boundedLengths(check.minimum ?? check.maximum ?? check.length).map(length => 'a.'.repeat(Math.ceil(length / 2)).slice(0, length));
          return check.prefix ? [check.prefix, `x${check.prefix}`] : [];
        }),
      ];
    case 'number':
      return [0, 1, -1, 1.5, 1e20, ...(def.coerce ? ['', '1', false, true] : []),
        ...checks.flatMap(check => numberChecks.has(check.check) ? [check.value - 1, check.value, check.value + 1] : [])];
    case 'enum': return Object.values(def.entries);
    case 'literal': return [...def.values];
    case 'boolean': return [false, true];
    case 'null': return [null];
    default: return ['x', 0, {}, []];
  }
}

function example(schema, depth = 0) {
  if (depth >= 6) return null;
  const { def } = schema;
  const child = value => example(value, depth + 1);
  if (def.innerType) return child(def.innerType);
  switch (def.type) {
    case 'object': return Object.fromEntries(Object.entries(def.shape).map(([key, value]) => [key, child(value)]));
    case 'array': {
      const minimum = checkDefs(def).find(check => check.check === 'min_length')?.minimum ?? 1;
      return Array.from({ length: Math.min(minimum, 4) }, () => child(def.element));
    }
    case 'tuple': return def.items.map(child);
    case 'record': {
      const keys = def.keyType._zod.values ?? ['key'];
      return Object.fromEntries([...keys].map(key => [key, child(def.valueType)]));
    }
    case 'union': return child(def.options[0]);
    case 'intersection': return { ...child(def.left), ...child(def.right) };
    case 'pipe': return child(def.in.def.type === 'transform' ? def.out : def.in);
    case 'lazy': return child(def.getter());
    default: return firstAccepted(schema, primitiveInputs(def));
  }
}

function probeInputs(schema, depth = 0) {
  const { def } = schema;
  if (depth >= 5) return [null, 'x', example(schema, depth)];
  if (def.innerType) return [null, ...probeInputs(def.innerType, depth + 1)];
  const valid = example(schema, depth);
  switch (def.type) {
    case 'object': {
      // Nested cases are relative to the input of this object. Repair each
      // sibling with a deterministic example so validators see path-local errors.
      const fields = Object.entries(def.shape).flatMap(([key, child]) => {
        const { [key]: omitted, ...missing } = valid;
        return [missing, { ...valid, [key]: null }, { ...valid, [key]: [] },
          ...probeInputs(child, depth + 1).map(input => ({ ...valid, [key]: input }))];
      });
      return unique([null, [], {}, valid, { ...valid, extraParityField: true }, ...fields]);
    }
    case 'array': {
      const item = example(def.element, depth + 1);
      const sizes = checkDefs(def).flatMap(check => lengthChecks.has(check.check)
        ? boundedLengths(check.minimum ?? check.maximum ?? check.length) : []);
      return unique([null, {}, [], valid, [null], ...sizes.filter(length => length <= MAX_GENERATED_ARRAY_LENGTH).map(length => Array(length).fill(item)),
        ...probeInputs(def.element, depth + 1).map(input => [input])]);
    }
    case 'tuple': return [null, [], valid, [...valid, null], ...valid.map((_, index) => valid.with(index, null))];
    case 'record': return [null, [], {}, valid, { ...valid, unexpectedParityKey: null }];
    case 'union': return unique([null, false, {}, ...def.options.flatMap(option => [example(option, depth + 1)])]);
    case 'intersection': return [null, {}, valid, { ...valid, extraParityField: true }];
    case 'pipe': return [null, '', '1', false, ...probeInputs(def.in.def.type === 'transform' ? def.out : def.in, depth + 1)];
    case 'lazy': return probeInputs(def.getter(), depth + 1);
    default: return unique([null, [], ...primitiveInputs(def)]);
  }
}

const isObject = value => value !== null && typeof value === 'object';

// Probe differences usually affect just one field in a large request object.
function editsFrom(base, value, path, edits) {
  if (Object.is(base, value)) return;
  if (!isObject(base) || !isObject(value) || Array.isArray(base) !== Array.isArray(value)
      || (Array.isArray(base) && base.length !== value.length)) {
    edits.push([path, value]);
    return;
  }
  for (const key of Object.keys(base)) {
    if (!Object.hasOwn(value, key)) edits.push([[...path, key]]);
  }
  for (const [key, child] of Object.entries(value)) {
    if (!Object.hasOwn(base, key)) edits.push([[...path, key], child]);
    else editsFrom(base[key], child, [...path, key], edits);
  }
}

function packInputs(schema) {
  // JSON round-trips the generated request values before measuring them.
  // The hand-written cases cover values that do not exist on the wire.
  const inputs = JSON.parse(JSON.stringify(unique(probeInputs(schema))));
  const seed = JSON.parse(JSON.stringify(example(schema) ?? null));
  return [seed, inputs.map(input => {
    const edits = [];
    editsFrom(seed, input, [], edits);
    const replacement = [0, input];
    const patch = [1, edits];
    return edits.some(([path]) => path.length === 0) || JSON.stringify(replacement).length < JSON.stringify(patch).length
      ? replacement : patch;
  })];
}

async function moduleCases(files) {
  const cases = [];
  for (const file of files) {
    const exported = await import(new URL(file, ROOT));
    for (const [name, schema] of Object.entries(exported)) {
      if (!schema?._zod || typeof schema.safeParse !== 'function') continue;
      try {
        const inputs = packInputs(schema);
        cases.push([file, name, inputs, parseDigest(schema, unpackInputs(inputs))]);
      } catch (error) {
        throw new Error(`Could not record ${file}#${name}`, { cause: error });
      }
    }
  }
  return cases;
}

async function main() {
  if (process.env.NODE_ENV !== 'test' || !process.env[DATA_ROOT_ENV]) {
    throw new Error('Record against a disposable PORTOS_DATA_ROOT with NODE_ENV=test');
  }
  if (zodPackage.version !== '4.6.7') throw new Error(`Unexpected Zod version: ${zodPackage.version}`);
  const files = readFileSync(process.stdin.fd, 'utf8').trim().split(/\r?\n/)
    .filter(file => /^server\/.+\.js$/.test(file) && !file.endsWith('.test.js'))
    // This service exports operations/constants only and imports the running-task container.
    .filter(file => file !== 'server/services/systemResources.js' && new URL(file, ROOT).href !== import.meta.url);
  const cases = await moduleCases(files);
  const behavioral = Object.entries(validatorCases(z)).map(([name, [schema, inputs]]) => [name, parseDigest(schema, inputs)]);
  const contracts = await publishedContracts(z);
  const roundTrips = contracts.cosToolInputs.map(([name, definition]) => {
    const schema = z.fromJSONSchema(definition);
    const inputs = packInputs(schema);
    return [name, [inputs, parseDigest(schema, unpackInputs(inputs))]];
  });
  const payload = [
    '{',
    `  "version": ${JSON.stringify(zodPackage.version)},`,
    `  "behavioral": ${JSON.stringify(Object.fromEntries(behavioral))},`,
    `  "contracts": ${JSON.stringify(contracts)},`,
    `  "roundTrips": ${JSON.stringify(Object.fromEntries(roundTrips))},`,
    '  "exports": [',
    cases.map(entry => `    ${JSON.stringify(entry)}`).join(',\n'),
    '  ]',
    '}',
    '',
  ].join('\n');
  writeFileSync(fixturePath, payload);
  process.stdout.write(`Recorded ${cases.length} exported schemas, ${behavioral.length} behavior cases and ${roundTrips.length} tool round trips.\n`);
}

await main();
