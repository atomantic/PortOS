/** Convert the owned schema DSL to and from the JSON Schema used by PortOS tools. */
import { finiteValues, optionality, sync } from '../aiToolkit/internal/schema/index.js';

const draft = 'https://json-schema.org/draft/2020-12/schema';
const knownFormats = { guid: 'uuid', url: 'uri', datetime: 'date-time', regex: '' };
const escapePattern = value => value.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');

function limits(checks, kind, inclusive, fallback) {
  const matching = checks.filter(check => (check.kind === kind || check.kind === 'length') && (check.inclusive !== false) === inclusive);
  return matching.reduce((value, check) => {
    if (value === undefined) return check.value;
    return kind === 'min' ? Math.max(value, check.value) : Math.min(value, check.value);
  }, fallback);
}

function stringSchema(def) {
  const out = { type: 'string' };
  const checks = def.checks ?? [];
  const minimum = limits(checks, 'min', true);
  const maximum = limits(checks, 'max', true);
  if (minimum !== undefined) out.minLength = minimum;
  if (maximum !== undefined) out.maxLength = maximum;
  let format;
  let formatCheck;
  const patterns = new Set();
  for (const check of checks) {
    if (check.kind === 'format') {
      formatCheck = check;
      format = check.format;
      if (check.pattern) patterns.add(check.pattern.source);
    }
    if (check.kind === 'startsWith') {
      format = 'starts_with';
      patterns.add('^' + escapePattern(check.value) + '.*');
    }
  }
  if (format && !(format === 'datetime' && (formatCheck.params?.local || formatCheck.params?.precision === -1))) {
    const advertised = knownFormats[format] ?? format;
    if (advertised) out.format = advertised;
  }
  if (patterns.size === 1) out.pattern = [...patterns][0];
  if (patterns.size > 1) out.allOf = [...patterns].map(pattern => ({ pattern }));
  return out;
}

function numberSchema(def) {
  const checks = def.checks ?? [];
  const integer = checks.some(check => check.kind === 'int');
  const out = { type: integer ? 'integer' : 'number' };
  const minimum = limits(checks, 'min', true, integer ? Number.MIN_SAFE_INTEGER : undefined);
  const maximum = limits(checks, 'max', true, integer ? Number.MAX_SAFE_INTEGER : undefined);
  const exclusiveMinimum = limits(checks, 'min', false);
  const exclusiveMaximum = limits(checks, 'max', false);
  if (exclusiveMinimum !== undefined && exclusiveMinimum >= (minimum ?? -Infinity)) out.exclusiveMinimum = exclusiveMinimum;
  else if (minimum !== undefined) out.minimum = minimum;
  if (exclusiveMaximum !== undefined && exclusiveMaximum <= (maximum ?? Infinity)) out.exclusiveMaximum = exclusiveMaximum;
  else if (maximum !== undefined) out.maximum = maximum;
  const multiples = [...new Set(checks.filter(check => check.kind === 'multipleOf').map(check => Math.abs(check.value)))];
  if (multiples.length) out.multipleOf = multiples[0];
  if (multiples.length > 1) out.allOf = multiples.slice(1).map(multipleOf => ({ multipleOf }));
  return out;
}

function inputOptional(schema) {
  const def = schema.def;
  if (def.type === 'pipe' && def.in.def.type === 'transform') return inputOptional(def.out);
  if (def.type === 'catch') return inputOptional(def.innerType);
  return optionality(schema, 'in');
}

function objectSchema(def, emit, input) {
  const keys = Object.keys(def.shape);
  if (Object.getOwnPropertySymbols(def.shape).length) throw new Error('JSON Schema cannot represent symbol keys');
  const out = { type: 'object', properties: Object.fromEntries(keys.map(key => [key, emit(def.shape[key])])) };
  const required = keys.filter(key => !(input ? inputOptional(def.shape[key]) : optionality(def.shape[key], 'out')));
  if (required.length) out.required = required;
  if (def.catchall?.def.type === 'never' || (!def.catchall && !input)) out.additionalProperties = false;
  else if (def.catchall) out.additionalProperties = emit(def.catchall);
  return out;
}

const jsonType = value => value === null ? 'null' : typeof value;

function enumSchema(values, literal) {
  if (!values.length) return { not: {} };
  if (values.some(value => !['string', 'null', 'number', 'boolean'].includes(jsonType(value)))) {
    throw new Error('JSON Schema cannot represent these enum values');
  }
  const type = jsonType(values[0]);
  const out = values.every(value => jsonType(value) === type) ? { type } : {};
  if (literal && values.length === 1) out.const = values[0];
  else out.enum = values;
  return out;
}

function recordSchema(def, emit, input) {
  const key = emit(def.keyType);
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf, ...properties } = key;
  if (properties.type === 'number' || properties.type === 'integer') {
    properties.type = 'string';
    properties.pattern ??= key.type === 'integer' ? '^-?\\d+$' : '^-?\\d+(?:\\.\\d+)?$';
  }
  const out = { type: 'object', propertyNames: properties, additionalProperties: emit(def.valueType) };
  const names = finiteValues(def.keyType);
  if (names && !def.partial && !(input && inputOptional(def.valueType))) {
    const keys = [...names].filter(value => typeof value === 'string' || typeof value === 'number').map(String);
    if (keys.length) out.required = keys;
  }
  return out;
}

function arraySchema(def, emit, input) {
  const out = {};
  const checks = def.checks ?? [];
  const minItems = limits(checks, 'min', true);
  const maxItems = limits(checks, 'max', true);
  if (minItems !== undefined) out.minItems = minItems;
  if (maxItems !== undefined) out.maxItems = maxItems;
  out.type = 'array';
  if (def.type === 'array') {
    out.items = emit(def.element);
    return out;
  }
  out.prefixItems = def.items.map(emit);
  out.items = def.rest ? emit(def.rest) : false;
  const required = def.items.findLastIndex(item => !(input ? inputOptional(item) : optionality(item, 'out'))) + 1;
  if (required) out.minItems = Math.max(required, out.minItems ?? 0);
  return out;
}

function foldIntersection(schemas) {
  const objects = schemas.flatMap(schema => Object.keys(schema).length === 1 && schema.allOf ? schema.allOf : [schema]);
  if (!objects.every(schema => schema.type === 'object' && schema.properties && !schema.$ref)) return { allOf: objects };
  const required = [...new Set(objects.flatMap(schema => schema.required ?? []))];
  const properties = {};
  for (const schema of objects) {
    for (const [key, value] of Object.entries(schema.properties)) {
      const existing = Object.hasOwn(properties, key) ? properties[key] : undefined;
      const merged = existing && JSON.stringify(existing) !== JSON.stringify(value) ? { allOf: [existing, value] } : value;
      Object.defineProperty(properties, key, { value: merged, configurable: true, enumerable: true, writable: true });
    }
  }
  const out = { type: 'object', properties };
  if (required.length) out.required = required;
  if (objects.some(schema => schema.additionalProperties === false)) out.additionalProperties = false;
  return out;
}

function unionSchema(options, exclusive = false) {
  if (!exclusive && options.length && options.every(option => typeof option.type === 'string' && Object.keys(option).length === 1)) {
    const types = [...new Set(options.map(option => option.type))];
    return { type: types.length === 1 ? types[0] : types };
  }
  return { [exclusive ? 'oneOf' : 'anyOf']: options };
}

const wrappers = new Set(['optional', 'nonoptional', 'default', 'prefault', 'catch', 'pipe', 'lazy']);

function render(def, emit, input, representAny) {
  switch (def.type) {
    case 'string': return stringSchema(def);
    case 'number': return numberSchema(def);
    case 'boolean': case 'null': return { type: def.type };
    case 'unknown': case 'any': return {};
    case 'never': return { not: {} };
    case 'literal': return enumSchema(def.values, true);
    case 'enum': return enumSchema(Object.values(def.entries), false);
    case 'array': case 'tuple': return arraySchema(def, emit, input);
    case 'object': return objectSchema(def, emit, input);
    case 'record': return recordSchema(def, emit, input);
    case 'nullable': return unionSchema([emit(def.innerType), { type: 'null' }]);
    case 'union': return unionSchema(def.options.map(emit), Boolean(def.discriminator || def.exclusive));
    case 'intersection': return foldIntersection([emit(def.left), emit(def.right)]);
    case 'optional': case 'nonoptional': return emit(def.innerType);
    case 'default': return { default: jsonValue(def.defaultValue), ...emit(def.innerType) };
    case 'prefault': return input ? { _prefault: jsonValue(def.defaultValue), ...emit(def.innerType) } : emit(def.innerType);
    case 'catch': return { default: jsonValue(def.catchValue), ...emit(def.innerType) };
    case 'pipe': return emit(input && def.in.def.type !== 'transform' ? def.in : def.out);
    case 'lazy': return emit(def.getter());
    default:
      // Zod's `unrepresentable: 'any'`: a custom or transform-only schema publishes as "any value".
      if (representAny) return {};
      throw new Error('Schema type cannot be represented in JSON Schema: ' + def.type);
  }
}

// An `undefined` default (`.catch(undefined)`) has no JSON form; Zod leaves the keyword undefined.
const jsonValue = (value) => {
  const resolved = typeof value === 'function' ? sync(value()) : value;
  return resolved === undefined ? undefined : JSON.parse(JSON.stringify(resolved));
};

// Keep conversion provenance outside the published JSON Schema. Parity fixtures can then
// find generated schemas even when they are embedded inside handwritten contracts.
const generatedSchemas = new WeakSet();
export const isGeneratedJSONSchema = value => generatedSchemas.has(value);

export function toJSONSchema(root, options = {}) {
  const input = options.io === 'input';
  const representAny = options.unrepresentable === 'any';
  const defs = {};
  const active = new Map();
  const refs = new Map();
  function emit(schema) {
    const existing = refs.get(schema);
    if (existing) return { $ref: existing };
    if (active.has(schema)) {
      const ref = schema === root ? '#' : '#/$defs/__schema' + refs.size;
      refs.set(schema, ref);
      return { $ref: ref };
    }
    active.set(schema, true);
    const rendered = render(schema.def, emit, input, representAny);
    let output = rendered;
    if (schema.description !== undefined) {
      output = wrappers.has(schema.def.type) ? { description: schema.description, ...rendered } : { ...rendered };
      output.description = schema.description;
    }
    active.delete(schema);
    const ref = refs.get(schema);
    if (!ref || ref === '#') return output;
    defs[ref.slice('#/$defs/'.length)] = output;
    return { $ref: ref };
  }
  const output = { $schema: draft, ...emit(root) };
  if (Object.keys(defs).length) output.$defs = defs;
  generatedSchemas.add(output);
  return output;
}

const compositional = new Set(['not', 'allOf', 'anyOf', 'oneOf']);

function resolveReference(root, ref) {
  if (typeof ref !== 'string' || (ref !== '#' && !ref.startsWith('#/'))) throw new Error('Unsupported JSON Schema reference');
  let target = root;
  for (const pointer of ref === '#' ? [] : ref.slice(2).split('/')) {
    const key = decodeURIComponent(pointer).replaceAll('~1', '/').replaceAll('~0', '~');
    if (target === null || typeof target !== 'object' || !Object.hasOwn(target, key)) {
      throw new Error('Unresolved JSON Schema reference: ' + ref);
    }
    target = target[key];
  }
  return target;
}

function objectConstraints(z, schema, convert) {
  const optional = new Set(schema.required ?? []);
  const shape = Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, value]) => {
    const field = convert(value);
    return [key, optional.has(key) ? field : field.optional()];
  }));
  // Required dynamic properties get their own slots so omission fails while the
  // additional-properties schema still applies to every other key.
  for (const key of optional) {
    if (!Object.hasOwn(shape, key)) {
      Object.defineProperty(shape, key, { value: schema.additionalProperties ? convert(schema.additionalProperties) : z.unknown(), enumerable: true });
    }
  }
  let output = z.object(shape);
  if (schema.additionalProperties === false) output = output.strict();
  else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') output = output.catchall(convert(schema.additionalProperties));
  else output = output.passthrough();
  if (schema.propertyNames !== undefined && schema.propertyNames !== true) {
    const def = schema.propertyNames;
    const keySchema = convert(typeof def === 'object' && def.type === undefined ? { type: 'string', ...def } : def);
    output = z.preprocess((value, ctx) => {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        for (const key of Object.getOwnPropertyNames(value)) {
          const parsed = keySchema.safeParse(key);
          if (!parsed.success) ctx.addIssue({ code: 'invalid_key', origin: 'record', issues: parsed.error.issues, path: [key] });
        }
      }
      return value;
    }, output);
  }
  return output;
}

function stringConstraints(z, schema) {
  let output = z.string();
  const format = schema.format;
  if (format === 'email') output = output.email();
  if (format === 'uri' || format === 'uri-reference') output = output.url();
  if (format === 'uuid' || format === 'guid') output = output.uuid();
  if (format === 'date-time') output = output.datetime({ offset: true });
  if (format === 'date') output = z.iso.date();
  if (typeof schema.minLength === 'number') output = output.min(schema.minLength);
  if (typeof schema.maxLength === 'number') output = output.max(schema.maxLength);
  if (schema.pattern) output = output.regex(new RegExp(schema.pattern));
  return output;
}

function numberConstraints(z, schema) {
  let output = schema.type === 'integer' ? z.number().int() : z.number();
  if (typeof schema.minimum === 'number' && schema.exclusiveMinimum !== true) output = output.min(schema.minimum);
  if (typeof schema.maximum === 'number' && schema.exclusiveMaximum !== true) output = output.max(schema.maximum);
  if (typeof schema.exclusiveMinimum === 'number') output = output.gt(schema.exclusiveMinimum);
  if (schema.exclusiveMinimum === true && typeof schema.minimum === 'number') output = output.gt(schema.minimum);
  if (typeof schema.exclusiveMaximum === 'number') output = output.lt(schema.exclusiveMaximum);
  if (schema.exclusiveMaximum === true && typeof schema.maximum === 'number') output = output.lt(schema.maximum);
  if (typeof schema.multipleOf === 'number') output = output.multipleOf(schema.multipleOf);
  return output;
}

const unsupported = [
  'patternProperties', 'dependentSchemas', 'dependentRequired', 'unevaluatedProperties', 'unevaluatedItems',
  '$dynamicRef', 'if', 'then', 'else', 'contains', 'minProperties', 'maxProperties', 'uniqueItems',
];

function convertBase(z, schema, convert) {
  if (schema.enum) {
    if (!schema.enum.length) return z.never();
    if (schema.enum.length === 1) return z.literal(schema.enum[0]);
    if (schema.enum.every(value => typeof value === 'string')) return z.enum(schema.enum);
    return z.union(schema.enum.map(value => z.literal(value)));
  }
  if (Object.hasOwn(schema, 'const')) return z.literal(schema.const);
  switch (schema.type) {
    case 'string': return stringConstraints(z, schema);
    case 'number': case 'integer': return numberConstraints(z, schema);
    case 'boolean': return z.boolean();
    case 'null': return z.null();
    case 'object': return objectConstraints(z, schema, convert);
    case 'array': {
      let output = schema.prefixItems
        ? z.tuple(schema.prefixItems.map(convert), schema.items === false ? undefined : convert(schema.items ?? true))
        : z.array(convert(schema.items ?? true));
      if (typeof schema.minItems === 'number') output = output.min(schema.minItems);
      if (typeof schema.maxItems === 'number') output = output.max(schema.maxItems);
      return output;
    }
    case undefined: return z.any();
    default:
      if (Array.isArray(schema.type)) return z.union(schema.type.map(type => convertBase(z, { ...schema, type }, convert)));
      throw new Error('Unsupported JSON Schema type: ' + schema.type);
  }
}

export function fromJSONSchema(z, root) {
  const references = new Map();
  const resolving = new Set();
  function convert(schema) {
    if (schema === true) return z.any();
    if (schema === false) return z.never();
    if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Invalid JSON Schema');
    for (const keyword of unsupported) {
      if (Object.hasOwn(schema, keyword)) throw new Error('Unsupported JSON Schema keyword: ' + keyword);
    }
    if (Object.hasOwn(schema, '$ref')) {
      const ref = schema.$ref;
      if (resolving.has(ref)) return z.lazy(() => references.get(ref));
      if (!references.has(ref)) {
        resolving.add(ref);
        references.set(ref, convert(resolveReference(root, ref)));
        resolving.delete(ref);
      }
      return references.get(ref);
    }
    const hasType = schema.type !== undefined || schema.enum !== undefined || Object.hasOwn(schema, 'const');
    let output = convertBase(z, schema, convert);
    if (schema.not) {
      const forbidden = convert(schema.not);
      output = output.refine(value => !forbidden.safeParse(value).success);
    }
    for (const keyword of compositional) {
      if (keyword === 'not' || !Array.isArray(schema[keyword])) continue;
      const children = schema[keyword].map(convert);
      const combined = keyword === 'allOf'
        ? children.reduce((left, right) => z.intersection(left, right), hasType ? output : children.shift())
        : keyword === 'oneOf' ? z.xor(children) : z.union(children);
      output = hasType && keyword !== 'allOf' ? z.intersection(output, combined) : combined ?? output;
    }
    if (schema.default !== undefined) output = output.default(schema.default);
    if (typeof schema.description === 'string') output = output.describe(schema.description);
    return output;
  }
  return convert(root);
}
