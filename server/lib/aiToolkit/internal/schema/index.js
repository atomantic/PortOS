/** Immutable synchronous schema builders and parser for PortOS requests and persisted records. */

// Ported from Zod 4.6.7. See LICENSE.zod.
const guid = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
/** Returns a regex for validating an RFC 9562/4122 UUID.
 *
 * @param version Optionally specify a version 1-8. If no version is specified, all versions are supported. */
const uuid = (version) => {
    if (!version)
        return /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
    return new RegExp(`^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-${version}[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})$`);
};
const email = new RegExp(String.raw`^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$`);
const dateSource = `(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))`;
/** Anchors a pattern source. The interpolation lives here rather than at the call site because
 * esbuild will not drop a `@__PURE__` call whose own argument interpolates a variable, but it
 * will drop `anchor(dateSource)`. Keeping it inline pinned `date` into every bundle. */
function anchor(source) {
    return new RegExp(`^${source}$`);
}
const date = /*@__PURE__*/ anchor(dateSource);
function timeSource(args) {
    const hhmm = `(?:[01]\\d|2[0-3]):[0-5]\\d`;
    const regex = typeof args.precision === "number"
        ? args.precision === -1
            ? `${hhmm}`
            : args.precision === 0
                ? `${hhmm}:[0-5]\\d`
                : `${hhmm}:[0-5]\\d\\.\\d{${args.precision}}`
        : args.seconds
            ? `${hhmm}:[0-5]\\d(?:\\.\\d+)?`
            : `${hhmm}(?::[0-5]\\d(?:\\.\\d+)?)?`;
    return regex;
}
// Adapted from https://stackoverflow.com/a/3143231
function datetime(args) {
    const opts = ["Z"];
    // if (args.offset) opts.push(`([+-]\\d{2}:\\d{2})`);
    if (args.offset)
        opts.push(`([+-](?:[01]\\d|2[0-3]):[0-5]\\d)`);
    // RFC 3339 mandates seconds wherever the time carries a `Z` or an offset, so only the unqualified form `local` adds may omit them
    const qualified = `${timeSource({ precision: args.precision, seconds: true })}(?:${opts.join("|")})`;
    const timeRegex = args.local ? `${qualified}|${timeSource({ precision: args.precision })}` : qualified;
    return new RegExp(`^${dateSource}T(?:${timeRegex})$`);
}

const formatNames = {
  email: 'email address',
  url: 'URL',
  uuid: 'UUID',
  guid: 'GUID',
  datetime: 'ISO datetime',
  date: 'ISO date',
};
const units = { string: 'characters', array: 'items' };

function readableType(input) {
  if (input === null) return 'null';
  if (Array.isArray(input)) return 'array';
  const type = typeof input;
  if (type === 'number' && !Number.isFinite(input)) return String(input);
  if (type === 'object' && Object.getPrototypeOf(input) !== Object.prototype && input.constructor) {
    return input.constructor.name;
  }
  return type;
}

const show = value => typeof value === 'bigint' ? value.toString() : (JSON.stringify(value) ?? String(value));

function defaultMessage(issue, input) {
  const { code, origin, format, values, keys } = issue;
  switch (code) {
    case 'invalid_type': return 'Invalid input: expected ' + issue.expected + ', received ' + readableType(input);
    case 'invalid_value':
      return values.length === 1 ? 'Invalid input: expected ' + show(values[0]) : 'Invalid option: expected one of ' + values.map(show).join('|');
    case 'too_big':
    case 'too_small': {
      const big = code === 'too_big';
      const comparison = issue.exact ? 'exactly ' : big ? (issue.inclusive ? '<=' : '<') : (issue.inclusive ? '>=' : '>');
      const limit = big ? issue.maximum : issue.minimum;
      return (big ? 'Too big' : 'Too small') + ': expected ' + origin
        + (units[origin] ? ' to have ' : ' to be ') + comparison + limit
        + (units[origin] ? ' ' + units[origin] : '');
    }
    case 'invalid_format':
      if (format === 'starts_with') return 'Invalid string: must start with "' + issue.prefix + '"';
      if (format === 'regex') return 'Invalid string: must match pattern ' + issue.pattern;
      return 'Invalid ' + (formatNames[format] ?? format);
    case 'not_multiple_of': return 'Invalid number: must be a multiple of ' + issue.divisor;
    case 'unrecognized_keys': return 'Unrecognized key' + (keys.length > 1 ? 's' : '') + ': ' + keys.map(show).join(', ');
    case 'invalid_key': return 'Invalid key in ' + origin;
    case 'invalid_union':
      return issue.options?.length
        ? 'Invalid discriminator value. Expected ' + issue.options.map(value => "'" + value + "'").join(' | ')
        : issue.inclusive === false ? 'Invalid input: more than one option matched' : 'Invalid input';
    default: return 'Invalid input';
  }
}

const MAX_ISSUES = 1_000;
const MAX_MESSAGE_ISSUES = 100;
const MAX_ERROR_MESSAGE_CHARS = 16_000;

const result = (value, issues = []) => ({ value, issues });
const halted = ({ issues, aborted }) => aborted || issues.some(issue => !issue.continue);

function hasIssueRoom(parsed, limit) {
  if (parsed.issues.length < limit) return true;
  parsed.truncated = true;
  return false;
}

function appendIssues(target, key, child, limit) {
  for (const entry of child.issues) {
    if (!hasIssueRoom(target, limit)) break;
    target.issues.push({ ...entry, path: [key, ...entry.path] });
  }
  if (child.truncated) target.truncated = true;
}

function issue(input, details, params, continuable) {
  const mapped = typeof params === 'string' ? params : (params?.error ?? params?.message);
  const override = typeof mapped === 'function' ? mapped({ ...details, input }) : mapped;
  return {
    ...details,
    path: details.path ?? [],
    message: details.message || (typeof override === 'string' ? override : override?.message) || defaultMessage(details, input),
    continue: params?.abort ? false : continuable,
  };
}

const publicIssues = issues => issues.map(({ continue: _continue, ...entry }) => entry);

function wrongType(value, expected, params) {
  const details = { expected, code: 'invalid_type' };
  if (expected === 'number' && typeof value === 'number' && !Number.isFinite(value)) details.received = String(value);
  return result(value, [issue(value, details, params)]);
}

function limits(value, origin, bound, inclusive = true, exact = false, actual = value) {
  const above = actual > bound;
  return {
    origin,
    code: above ? 'too_big' : 'too_small',
    [above ? 'maximum' : 'minimum']: bound,
    inclusive,
    ...(exact ? { exact: true } : {}),
  };
}

const match = (pattern, input) => {
  pattern.lastIndex = 0;
  return pattern.test(input);
};

function formatCheck(format, params) {
  const patterns = { guid, uuid: uuid(), email, date, datetime: () => datetime(params ?? {}) };
  const getPattern = patterns[format];
  const pattern = params?.pattern ?? (typeof getPattern === 'function' ? getPattern() : getPattern);
  return { kind: 'format', format, params, pattern };
}

function checkUrl(value, params) {
  const trimmed = value.trim();
  const pattern = params?.protocol;
  try {
    const url = new URL(trimmed);
    const errors = [];
    if (params?.hostname && !match(params.hostname, url.hostname)) {
      errors.push({ code: 'invalid_format', format: 'url', note: 'Invalid hostname', pattern: params.hostname.source });
    }
    if (pattern && !match(pattern, url.protocol.slice(0, -1))) {
      errors.push({ code: 'invalid_format', format: 'url', note: 'Invalid protocol', pattern: pattern.source });
    }
    return [params?.normalize ? url.href : trimmed.replace(/[\t\n\r]/g, ''), errors];
  } catch {
    return [value, [{ code: 'invalid_format', format: 'url' }]];
  }
}

function measuredLength(value, check) {
  if (typeof value !== 'string') return value.length;
  const units = value.length;
  const bound = check.value;
  if (check.kind === 'max' && units <= bound) return units;
  if (check.kind === 'min' && (units < bound || units >= 2 * bound)) return units;
  let count = 0;
  for (const _character of value) count += 1;
  return count;
}

function applyChecks(parsed, checks, fallback, limit) {
  if (parsed.truncated) return parsed;
  for (const check of checks ?? []) {
    if (!hasIssueRoom(parsed, limit)) break;
    const value = parsed.value;
    const lengthCheck = check.measure === 'length';
    if (lengthCheck && value?.length === undefined) continue;
    if (halted(parsed) && (!lengthCheck || parsed.aborted || parsed.issues.some(entry => entry.continue === false))) continue;
    const report = details => {
      if (hasIssueRoom(parsed, limit)) parsed.issues.push(issue(value, details, check.params ?? fallback, true));
    };
    switch (check.kind) {
      case 'min':
      case 'max':
      case 'length': {
        const actual = lengthCheck ? measuredLength(value, check) : value;
        const origin = lengthCheck ? (Array.isArray(value) ? 'array' : typeof value === 'string' ? 'string' : 'unknown') : 'number';
        const inclusive = check.inclusive !== false;
        const bound = check.value;
        if (check.kind === 'length' && actual !== bound) report(limits(value, origin, bound, inclusive, true, actual));
        if (check.kind === 'min' && (actual < bound || (!inclusive && actual === bound))) {
          report({ code: 'too_small', origin, minimum: bound, inclusive });
        }
        if (check.kind === 'max' && (actual > bound || (!inclusive && actual === bound))) {
          report({ code: 'too_big', origin, maximum: bound, inclusive });
        }
        break;
      }
      case 'int':
        if (!Number.isInteger(value)) {
          parsed.issues.push(issue(value, { expected: 'int', format: 'safeint', code: 'invalid_type' }, check.params ?? fallback, false));
        } else if (!Number.isSafeInteger(value)) {
          parsed.issues.push(issue(value, {
            ...limits(value, 'int', value < 0 ? Number.MIN_SAFE_INTEGER : Number.MAX_SAFE_INTEGER),
            note: 'Integers must be within the safe integer range.',
          }, check.params ?? fallback, true));
        }
        break;
      case 'multipleOf': {
        const divisor = check.value;
        const ratio = value / divisor;
        const tolerance = 4 * Number.EPSILON * Math.max(Math.abs(ratio), 1);
        if (!(Math.abs(ratio - Math.round(ratio)) < tolerance)) report({ code: 'not_multiple_of', origin: 'number', divisor });
        break;
      }
      case 'format':
        if (check.format === 'url') {
          const [output, errors] = checkUrl(value, check.params);
          for (const error of errors) report(error);
          parsed.value = output;
        } else if (!match(check.pattern, value)) {
          report({ code: 'invalid_format', origin: 'string', format: check.format, pattern: String(check.pattern) });
        }
        break;
      case 'startsWith':
        if (!value.startsWith(check.value)) report({ code: 'invalid_format', origin: 'string', format: 'starts_with', prefix: check.value });
        break;
      case 'overwrite':
        parsed.value = check.apply(value);
        break;
      case 'refine':
        if (!sync(check.apply(value))) report({ code: 'custom', path: check.params?.path, ...(check.params?.params ? { params: check.params.params } : {}) });
        break;
      case 'superRefine':
        sync(check.apply(value, context(parsed, limit)));
        break;
      default: throw new Error('Unsupported schema check: ' + check.kind);
    }
  }
  return parsed;
}

export function sync(value) {
  if (value && typeof value.then === 'function') throw new Error('Asynchronous validation is unsupported');
  return value;
}

const NEVER = Object.freeze({ status: 'aborted' });

function context(parsed, limit, continuableByDefault = true) {
  return {
    value: parsed.value,
    issues: parsed.issues,
    addIssue(entry) {
      if (!hasIssueRoom(parsed, limit)) return;
      const details = typeof entry === 'string' ? { code: 'custom', message: entry } : entry;
      const { input = parsed.value, continue: continuable, fatal, ...publicDetail } = details;
      parsed.issues.push(issue(input, publicDetail, undefined, continuable ?? (continuableByDefault && !fatal)));
    },
  };
}

const isObject = input => input !== null && typeof input === 'object' && !Array.isArray(input);
const isPlain = input => isObject(input)
  && (Object.getPrototypeOf(input) === Object.prototype || Object.getPrototypeOf(input) === null);
const attach = (target, key, child, limit) => {
  appendIssues(target, key, child, limit);
  target.value[key] = child.value;
};

export function optionality(schema, direction) {
  const def = schema.def;
  switch (def.type) {
    case 'optional': return direction === 'in' && optionality(def.innerType, 'in') === 'defaulted' ? 'defaulted' : 'optional';
    case 'default':
    case 'prefault': return direction === 'in' ? 'defaulted' : undefined;
    case 'catch':
      if (direction === 'in') return optionality(def.innerType, 'in') === 'defaulted' ? 'defaulted' : 'optional';
      return optionality(def.innerType, 'out');
    case 'nullable': return optionality(def.innerType, direction);
    case 'transform': return direction === 'in' ? 'optional' : undefined;
    case 'pipe': return optionality(direction === 'in' ? def.in : def.out, direction);
    case 'lazy': return optionality(def.getter(), direction);
    case 'union': {
      const options = def.options.map(option => optionality(option, direction));
      if (direction === 'in' && options.includes('defaulted')) return 'defaulted';
      return options.includes('optional') ? 'optional' : undefined;
    }
    default: return undefined;
  }
}

export function finiteValues(schema) {
  const def = schema.def;
  if (def.type === 'enum') return new Set(Object.values(def.entries));
  if (def.type === 'literal') return new Set(def.values);
  if (def.type === 'null') return new Set([null]);
  if (def.type === 'never') return new Set();
  if (def.type === 'boolean') return new Set([true, false]);
  if (def.type === 'pipe') return finiteValues(def.in);
  if (def.type === 'lazy') return finiteValues(def.getter());
  if (def.type === 'union') {
    const parts = def.options.map(finiteValues);
    return parts.every(Boolean) ? new Set(parts.flatMap(values => [...values])) : undefined;
  }
  if (!def.innerType) return undefined;
  const values = finiteValues(def.innerType);
  if (!values) return undefined;
  if (def.type === 'optional') return new Set([...values, undefined]);
  if (def.type === 'nullable') return new Set([...values, null]);
  if (def.type === 'nonoptional') return new Set([...values].filter(value => value !== undefined));
  return values;
}

function parseArray(def, input, depth, limit) {
  if (!Array.isArray(input)) return wrongType(input, 'array', def.params);
  const parsed = result([]);
  for (let index = 0; index < input.length; index += 1) {
    if (!hasIssueRoom(parsed, limit)) break;
    attach(parsed, index, run(def.element, input[index], depth, limit - parsed.issues.length), limit);
  }
  return parsed;
}

function parseTuple(def, input, depth, limit) {
  if (!Array.isArray(input)) return wrongType(input, 'tuple', def.params);
  let min = def.items.length;
  while (min > 0 && optionality(def.items[min - 1], 'in')) min -= 1;
  const parsed = result([]);
  if (!def.rest && input.length < min) {
    parsed.issues.push(issue(input, { code: 'too_small', origin: 'array', minimum: min, inclusive: true }, def.params));
    return parsed;
  }
  if (!def.rest && input.length > def.items.length) {
    parsed.issues.push(issue(input, { code: 'too_big', origin: 'array', maximum: def.items.length, inclusive: true }, def.params));
  }
  for (let index = 0; index < Math.max(input.length, def.items.length); index += 1) {
    const item = def.items[index] ?? def.rest;
    if (!item) break;
    if (!hasIssueRoom(parsed, limit)) break;
    const child = run(item, input[index], depth, limit - parsed.issues.length);
    if (index < input.length || child.value !== undefined || (child.issues.length && !optionality(item, 'out'))) {
      attach(parsed, index, child, limit);
    }
  }
  return parsed;
}

function objectField(parsed, input, key, schema, depth, params, limit) {
  if (key === '__proto__') return;
  const child = run(schema, input[key], depth, limit - parsed.issues.length);
  const present = key in input;
  const optIn = optionality(schema, 'in');
  const optOut = optionality(schema, 'out');
  if (!present && optOut && optIn === 'optional') return;
  if (child.issues.length) {
    if (optIn && optOut && !present) return;
    appendIssues(parsed, key, child, limit);
  }
  if (!present && !optIn) {
    if (!child.issues.length) {
      parsed.issues.push(issue(undefined, { code: 'invalid_type', expected: 'nonoptional', path: [key] }, params));
    }
    return;
  }
  if (child.value !== undefined || present || (optIn === 'defaulted' && !optOut)) {
    parsed.value[key] = child.value;
  }
}

function parseObject(def, input, depth, limit) {
  if (!isObject(input)) return wrongType(input, 'object', def.params);
  const parsed = result({});
  for (const key of Reflect.ownKeys(def.shape)) {
    if (!hasIssueRoom(parsed, limit)) return parsed;
    objectField(parsed, input, key, def.shape[key], depth, def.params, limit);
  }
  if (!def.catchall) return parsed;
  const extra = [];
  for (const key in input) {
    if (Object.hasOwn(def.shape, key)) continue;
    if (!hasIssueRoom(parsed, limit)) break;
    if (def.catchall.def.type === 'never') extra.push(key);
    else objectField(parsed, input, key, def.catchall, depth, def.params, limit);
  }
  if (extra.length && hasIssueRoom(parsed, limit)) parsed.issues.push(issue(input, { code: 'unrecognized_keys', keys: extra }, def.params, true));
  return parsed;
}

function parseRecord(def, input, depth, limit) {
  if (!isPlain(input)) return wrongType(input, 'record', def.params);
  const parsed = result({});
  const finite = finiteValues(def.keyType);
  const keys = enumerableRecordKeys(input);
  const allowed = finite && new Set([...finite].filter(key => ['number', 'string', 'symbol'].includes(typeof key)).map(propertyKey));
  const source = finite && !def.partial ? [...allowed] : keys;
  const extra = allowed ? keys.filter(key => !allowed.has(key)) : [];
  for (const key of source) {
    if (key === '__proto__' || (allowed && !allowed.has(key))) continue;
    if (!hasIssueRoom(parsed, limit)) break;
    const matchingKey = finite ? [...finite].find(value => propertyKey(value) === key) : key;
    let keyResult = run(def.keyType, matchingKey, depth, limit);
    if (keyResult.issues.length && !finite && typeof key === 'string' && /^-?\d+(?:\.\d+)?$/.test(key)) {
      const numeric = run(def.keyType, Number(key), depth, limit);
      if (!numeric.issues.length) keyResult = numeric;
    }
    if (keyResult.issues.length) {
      parsed.issues.push(issue(key, {
        code: 'invalid_key', origin: 'record', issues: publicIssues(keyResult.issues), path: [key],
      }, def.params));
      if (keyResult.truncated) parsed.truncated = true;
      continue;
    }
    const outKey = propertyKey(keyResult.value);
    if (outKey === '__proto__') continue;
    const valueResult = run(def.valueType, input[key], depth, limit - parsed.issues.length);
    appendIssues(parsed, key, valueResult, limit);
    if (valueResult.value !== undefined || Object.hasOwn(input, key) || !def.partial) parsed.value[outKey] = valueResult.value;
  }
  if (extra.length && hasIssueRoom(parsed, limit)) parsed.issues.push(issue(input, { code: 'unrecognized_keys', keys: extra }, def.params, true));
  return parsed;
}

const propertyKey = key => typeof key === 'symbol' ? key : String(key);
const enumerableRecordKeys = input => Reflect.ownKeys(input).filter(key => Object.prototype.propertyIsEnumerable.call(input, key));

function discriminatorValues(schema, key) {
  const def = schema.def;
  if (def.type === 'pipe') return discriminatorValues(def.in, key);
  if (def.type === 'lazy') return discriminatorValues(def.getter(), key);
  if (def.type === 'union') return new Set(def.options.flatMap(option => [...discriminatorValues(option, key)]));
  const field = def.shape?.[key];
  const values = field && finiteValues(field);
  if (!values?.size) throw new Error('Invalid discriminated union option for ' + key);
  return optionality(field, 'in') ? new Set([...values, undefined]) : values;
}

const discriminatorMaps = new WeakMap();

function runDiscriminator(def, input, depth, limit) {
  if (!isObject(input)) return wrongType(input, 'object', def.params);
  let options = discriminatorMaps.get(def);
  if (!options) {
    options = new Map();
    for (const schema of def.options) {
      for (const value of discriminatorValues(schema, def.discriminator)) {
        if (options.has(value) && value !== undefined) throw new Error('Duplicate discriminator value: ' + value);
        options.set(value, options.has(value) ? null : schema);
      }
    }
    discriminatorMaps.set(def, options);
  }
  const selected = options.get(input[def.discriminator]);
  if (selected) return run(selected, input, depth, limit);
  if (def.params?.unionFallback) return runUnion(def, input, depth, limit);
  return result(input, [issue(input, {
    code: 'invalid_union',
    errors: [],
    note: 'No matching discriminator',
    discriminator: def.discriminator,
    options: [...options].filter(([, value]) => value).map(([value]) => value),
    path: [def.discriminator],
  }, def.params)]);
}

function runUnion(def, input, depth, limit, candidate, candidateResult) {
  const branches = [];
  for (const schema of def.options) {
    const branch = schema === candidate ? candidateResult : run(schema, input, depth, limit);
    if (!def.exclusive && !branch.issues.length) return branch;
    branches.push(branch);
  }
  if (def.exclusive) {
    const matches = branches.filter(branch => !branch.issues.length);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return result(input, [issue(input, { code: 'invalid_union', errors: [], inclusive: false }, def.params)]);
  }
  if (branches.length === 1) return branches[0];
  const continuable = branches.filter(branch => !halted(branch));
  if (continuable.length === 1) return continuable[0];
  const parsed = result(input, [issue(input, {
    code: 'invalid_union', errors: branches.map(branch => publicIssues(branch.issues)),
  }, def.params)]);
  if (branches.some(branch => branch.truncated)) parsed.truncated = true;
  return parsed;
}

const parseUnion = (def, input, depth, limit) => def.discriminator ? runDiscriminator(def, input, depth, limit) : runUnion(def, input, depth, limit);

function parseJson(def, input, depth, limit) {
  if (input === null || typeof input === 'string' || typeof input === 'boolean' || Number.isFinite(input)) return result(input);
  // Visit the matching container directly. Keep the union's ordered issues
  // when that branch fails, without visiting its nested values a second time.
  const type = Array.isArray(input) ? 'array' : isPlain(input) ? 'record' : undefined;
  if (!type) return runUnion(def, input, depth, limit);
  const candidate = def.options.find(option => option.def.type === type);
  const parsed = type === 'array'
    ? parseArray(candidate.def, input, depth, limit)
    : parseRecord(candidate.def, input, depth, limit);
  return parsed.issues.length ? runUnion(def, input, depth, limit, candidate, parsed) : parsed;
}

function mergeValues(left, right, depth, path = []) {
  if (left === right) return left;
  if (depth > MAX_PARSE_DEPTH) throw DEPTH_LIMIT;
  if (Array.isArray(left) && Array.isArray(right) && left.length === right.length) {
    return left.map((child, index) => mergeValues(child, right[index], depth + 1, [...path, index]));
  }
  if (isPlain(left) && isPlain(right)) {
    const merged = { ...left, ...right };
    for (const key of Reflect.ownKeys(right)) {
      if (key !== '__proto__' && Object.hasOwn(left, key)) {
        merged[key] = mergeValues(left[key], right[key], depth + 1, [...path, key]);
      }
    }
    return merged;
  }
  throw new Error('Unmergable intersection. Error path: ' + JSON.stringify(path));
}

function parseIntersection(def, input, depth, limit) {
  const left = run(def.left, input, depth, limit);
  const right = run(def.right, input, depth, limit);
  const remaining = (branch, other) => branch.issues.flatMap(entry => {
    if (entry.code !== 'unrecognized_keys' || entry.path.length || !isObject(other.value)) return [entry];
    const keys = entry.keys.filter(key => !Object.hasOwn(other.value, key));
    return keys.length ? [issue(input, { code: 'unrecognized_keys', keys }, def.params, true)] : [];
  });
  const issues = [...remaining(left, right), ...remaining(right, left)];
  const combined = { value: input, issues: issues.slice(0, limit), aborted: left.aborted || right.aborted };
  if (left.truncated || right.truncated || issues.length > limit) combined.truncated = true;
  if (!halted(combined)) combined.value = mergeValues(left.value, right.value, depth);
  return combined;
}

const MESSAGE_LIMIT = Symbol('schema error message limit');

function formatErrorMessage(issues, truncated) {
  let remaining = MAX_ERROR_MESSAGE_CHARS - 4;
  const lines = [];
  for (const entry of issues.slice(0, MAX_MESSAGE_ISSUES)) {
    let scanRemaining = remaining;
    let json;
    try {
      json = JSON.stringify(entry, (key, value) => {
        const text = typeof value === 'bigint' ? value.toString() : value;
        scanRemaining -= key.length + (typeof text === 'string' ? text.length : 0) + 1;
        if (scanRemaining < 0) throw MESSAGE_LIMIT;
        return text;
      }, 2);
    } catch (error) {
      if (error !== MESSAGE_LIMIT) throw error;
      break;
    }
    const line = json.replace(/^/gm, '  ');
    if (line.length + 2 > remaining) break;
    lines.push(line);
    remaining -= line.length + 2;
  }
  const omitted = truncated || lines.length < issues.length;
  const rendered = lines.length ? '[\n' + lines.join(',\n') + '\n]' : '[]';
  return omitted ? rendered + '\nAdditional validation details omitted.' : rendered;
}

export function ZodError(issues, truncated = false) {
  const error = new Error();
  Object.setPrototypeOf(error, ZodError.prototype);
  let message;
  Object.defineProperties(error, {
    name: { value: 'ZodError', enumerable: true },
    issues: { value: issues },
    ...(truncated && { truncated: { value: true } }),
    message: {
      configurable: true,
      get: () => message ??= formatErrorMessage(issues, truncated),
      set: value => { message = value; },
    },
  });
  return error;
}

ZodError.prototype = Object.create(Error.prototype, {
  constructor: { value: ZodError, writable: true, configurable: true },
});

const copy = value => {
  if (Array.isArray(value)) return value.slice();
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) return { ...value };
  return value;
};
const fallback = value => typeof value === 'function' ? sync(value()) : copy(value);

function parsePrimitive(def, input) {
  const { type, params } = def;
  let value = input;
  if (def.coerce) {
    try { value = type === 'string' ? String(input) : Number(input); } catch { /* Invalid values fail the type check. */ }
  }
  if (type === 'null' ? value === null : typeof value === type && (type !== 'number' || Number.isFinite(value))) return result(value);
  return wrongType(value, type, params);
}

function parseLiteral(def, input, values) {
  return values.includes(input) ? result(input) : result(input, [issue(input, { code: 'invalid_value', values }, def.params)]);
}

function parsePipe(def, input, depth, limit) {
  const left = run(def.in, input, depth, limit);
  if (left.aborted || left.issues.some(error => error.code !== 'unrecognized_keys')) return { ...left, aborted: true };
  if (!hasIssueRoom(left, limit)) return left;
  const right = run(def.out, left.value, depth, limit - left.issues.length);
  return { ...right, issues: [...left.issues, ...right.issues], truncated: left.truncated || right.truncated };
}

function parseBase(def, input, depth, limit) {
  const inner = def.innerType;
  switch (def.type) {
    case 'string': case 'number': case 'boolean': case 'null': return parsePrimitive(def, input);
    case 'any': case 'unknown': return result(input);
    case 'never': return wrongType(input, 'never', def.params);
    case 'enum': return parseLiteral(def, input, Object.values(def.entries));
    case 'literal': return parseLiteral(def, input, def.values);
    case 'array': return parseArray(def, input, depth, limit);
    case 'object': return parseObject(def, input, depth, limit);
    case 'tuple': return parseTuple(def, input, depth, limit);
    case 'record': return parseRecord(def, input, depth, limit);
    case 'union': return parseUnion(def, input, depth, limit);
    case 'intersection': return parseIntersection(def, input, depth, limit);
    case 'optional': {
      if (input !== undefined) return run(inner, input, depth, limit);
      if (optionality(inner, 'in') !== 'defaulted') return result(input);
      const parsed = run(inner, input, depth, limit);
      return parsed.issues.length ? result(input) : parsed;
    }
    case 'nullable': return input === null ? result(input) : run(inner, input, depth, limit);
    case 'nonoptional': {
      const parsed = run(inner, input, depth, limit);
      if (!parsed.issues.length && parsed.value === undefined) return wrongType(parsed.value, 'nonoptional', def.params);
      return parsed;
    }
    case 'default': {
      if (input === undefined) return result(fallback(def.defaultValue));
      const parsed = run(inner, input, depth, limit);
      if (parsed.value === undefined) parsed.value = fallback(def.defaultValue);
      return parsed;
    }
    case 'prefault': return run(inner, input === undefined ? fallback(def.defaultValue) : input, depth, limit);
    case 'catch': {
      const parsed = run(inner, input, depth, limit);
      if (!parsed.issues.length) return parsed;
      const catchValue = typeof def.catchValue === 'function'
        ? sync(def.catchValue({ value: input, input, error: { issues: publicIssues(parsed.issues) } }))
        : def.catchValue;
      return result(catchValue);
    }
    case 'pipe': return parsePipe(def, input, depth, limit);
    case 'transform': {
      const parsed = result(input);
      const transformed = sync(def.transform(input, context(parsed, limit, false)));
      if (transformed !== NEVER) parsed.value = transformed;
      if (parsed.issues.length) parsed.aborted = true;
      return parsed;
    }
    case 'lazy': {
      const resolved = def.getter();
      return def.json ? parseJson(resolved.def, input, depth, limit) : run(resolved, input, depth, limit);
    }
    case 'custom': return result(input);
    default: throw new Error('Unsupported schema type: ' + def.type);
  }
}

// Abort the entire parse at the depth limit, even inside a union or catch.
const MAX_PARSE_DEPTH = 1_000;
const DEPTH_LIMIT = Symbol('schema depth limit');

function run(schema, input, depth, limit) {
  if (depth > MAX_PARSE_DEPTH) throw DEPTH_LIMIT;
  const { def } = schema;
  if (def.type === 'array' && Array.isArray(input)) {
    // Limit oversized input before visiting its items. A later check might
    // affect the parsed value, so only size checks at the front can cap it.
    for (const check of def.checks ?? []) {
      if (check.measure !== 'length') break;
      if (check.kind === 'min' || check.value < 0 || input.length <= check.value) continue;
      const parsed = applyChecks(result(input), [check], def.params, limit);
      return { ...parsed, aborted: true, issues: parsed.issues.map(entry => ({ ...entry, continue: false })) };
    }
  }
  return applyChecks(parseBase(def, input, depth + 1, limit), def.checks, def.params, limit);
}

function parse(schema, input) {
  try {
    const parsed = run(schema, input, 0, MAX_ISSUES);
    if (!parsed.issues.length) return { success: true, data: parsed.value };
    return { success: false, error: new ZodError(publicIssues(parsed.issues), parsed.truncated) };
  } catch (error) {
    if (error !== DEPTH_LIMIT) throw error;
    return { success: false, error: new ZodError([{ code: 'custom', path: [], message: 'input is nested too deeply' }]) };
  }
}

const wrapper = (type, innerType, extra) => schema({ type, innerType, ...extra });
const optionList = entries => Array.isArray(entries) ? entries : Object.values(entries);
const enumEntries = entries => Array.isArray(entries) ? Object.fromEntries(entries.map(value => [value, value]))
  : Object.fromEntries(Object.entries(entries).filter(([key]) => Number.isNaN(Number.parseInt(key, 10))));

function objectMethods(def) {
  const derive = (shape, extra) => schema({ ...def, shape: Object.freeze(shape), ...extra });
  const selected = (mask, key) => !mask || Object.hasOwn(mask, key) && Boolean(mask[key]);
  const mapped = (mask, apply) => Object.fromEntries(Object.entries(def.shape).map(([key, field]) => [key, selected(mask, key) ? apply(field) : field]));
  const pickShape = mask => Object.fromEntries(Object.keys(mask).filter(key => selected(mask, key) && Object.hasOwn(def.shape, key)).map(key => [key, def.shape[key]]));
  const omitShape = mask => Object.fromEntries(Object.entries(def.shape).filter(([key]) => !selected(mask, key)));
  return {
    shape: def.shape,
    strict: () => derive(def.shape, { catchall: never() }),
    strip: () => derive(def.shape, { catchall: undefined }),
    passthrough: () => derive(def.shape, { catchall: unknown() }),
    catchall: catchall => derive(def.shape, { catchall }),
    extend: fields => {
      if (def.checks?.length) throw new Error('Use .safeExtend() to extend an object with refinements');
      return derive({ ...def.shape, ...fields });
    },
    safeExtend: fields => derive({ ...def.shape, ...fields }),
    merge: other => derive({ ...def.shape, ...other.shape }, { catchall: other.def.catchall, checks: undefined }),
    pick: mask => derive(pickShape(mask), { checks: undefined }),
    omit: mask => derive(omitShape(mask), { checks: undefined }),
    partial: mask => derive(mapped(mask, field => field.optional()), { checks: undefined }),
    required: mask => derive(mapped(mask, field => wrapper('nonoptional', field))),
  };
}

const boundMethods = (check, measure) => ({
  min: (value, params) => check({ kind: 'min', value, params, measure }),
  max: (value, params) => check({ kind: 'max', value, params, measure }),
  length: (value, params) => check({ kind: 'length', value, params, measure }),
});

function schema(definition) {
  const def = Object.freeze(definition);
  const check = entry => schema({ ...def, checks: Object.freeze([...(def.checks ?? []), Object.freeze(entry)]) });
  const typed = {};
  if (def.type === 'object') Object.assign(typed, objectMethods(def));
  if (['string', 'number', 'array', 'tuple'].includes(def.type)) Object.assign(typed, boundMethods(check, def.type === 'number' ? 'number' : 'length'));
  if (def.type === 'string') {
    Object.assign(typed, {
      trim: () => check({ kind: 'overwrite', apply: value => value.trim() }),
      toLowerCase: () => check({ kind: 'overwrite', apply: value => value.toLowerCase() }),
      startsWith: (value, params) => check({ kind: 'startsWith', value, params }),
      regex: (pattern, params) => check({ kind: 'format', format: 'regex', pattern, params }),
    });
    for (const format of ['email', 'url', 'guid', 'uuid', 'datetime']) {
      typed[format] = params => check(formatCheck(format, params));
    }
  }
  if (def.type === 'number') {
    Object.assign(typed, {
      int: params => check({ kind: 'int', params }),
      safe: params => check({ kind: 'int', params }),
      finite: () => self,
      positive: params => check({ kind: 'min', value: 0, inclusive: false, params }),
      nonnegative: params => check({ kind: 'min', value: 0, params }),
      gt: (value, params) => check({ kind: 'min', value, inclusive: false, params }),
      lt: (value, params) => check({ kind: 'max', value, inclusive: false, params }),
      multipleOf: (value, params) => check({ kind: 'multipleOf', value, params }),
    });
  }
  if (def.type === 'enum') {
    const options = Object.freeze(optionList(def.entries));
    typed.options = options;
    typed.enum = def.entries;
    typed.exclude = excluded => enumType(options.filter(value => !excluded.includes(value)), def.params);
  }
  if (def.type === 'array') typed.element = def.element;
  if (def.type === 'union') typed.options = def.options;
  if (def.innerType) typed.unwrap = () => def.innerType;

  const self = Object.freeze({
    def,
    type: def.type,
    description: def.description,
    safeParse: input => parse(self, input),
    parse: input => {
      const parsed = parse(self, input);
      if (!parsed.success) throw parsed.error;
      return parsed.data;
    },
    optional: () => wrapper('optional', self),
    nullable: () => wrapper('nullable', self),
    nullish: () => self.nullable().optional(),
    default: value => wrapper('default', self, { defaultValue: value }),
    prefault: value => wrapper('prefault', self, { defaultValue: value }),
    catch: value => wrapper('catch', self, { catchValue: value }),
    describe: description => schema({ ...def, description }),
    refine: (apply, params) => check({ kind: 'refine', apply, params }),
    superRefine: apply => check({ kind: 'superRefine', apply }),
    transform: (transform, params) => pipe(self, schema({ type: 'transform', transform, params })),
    pipe: target => pipe(self, target),
    or: target => union([self, target]),
    ...typed,
  });
  return self;
}

const primitive = type => params => schema({ type, params });
const unknown = primitive('unknown');
const never = primitive('never');
const string = primitive('string');
const number = primitive('number');
const boolean = primitive('boolean');
const nullType = primitive('null');
const enumType = (entries, params) => schema({ type: 'enum', entries: Object.freeze(enumEntries(entries)), params });
const literal = (values, params) => schema({ type: 'literal', values: Object.freeze(Array.isArray(values) ? [...values] : [values]), params });
const array = (element, params) => schema({ type: 'array', element, params });
const object = (shape, params) => schema({ type: 'object', shape: Object.freeze({ ...shape }), params });
const objectWithCatchall = (shape, catchall, params) => schema({ type: 'object', shape: Object.freeze({ ...shape }), catchall, params });
const union = (options, params) => schema({ type: 'union', options: Object.freeze([...options]), params });
const discriminatedUnion = (discriminator, options, params) => schema({ type: 'union', options: Object.freeze([...options]), discriminator, params });
const record = (keyType, valueType, params) => valueType?.def
  ? schema({ type: 'record', keyType, valueType, params })
  : schema({ type: 'record', keyType: string(), valueType: keyType, params: valueType });
const partialRecord = (keyType, valueType, params) => schema({ type: 'record', keyType, valueType, params, partial: true });
const pipe = (input, output) => schema({ type: 'pipe', in: input, out: output });
const preprocess = (transform, output, params) => pipe(schema({ type: 'transform', transform, params }), output);
const intersection = (left, right, params) => schema({ type: 'intersection', left, right, params });
const tuple = (items, restOrParams, params) => schema({ type: 'tuple', items: Object.freeze([...items]), rest: restOrParams?.def ? restOrParams : undefined, params: restOrParams?.def ? params : restOrParams });
const xor = (options, params) => schema({ type: 'union', options: Object.freeze([...options]), params, exclusive: true });
const custom = (apply, params) => schema({ type: 'custom', params }).refine(apply, typeof params === 'string' ? { message: params, abort: true } : { abort: true, ...params });
const stringFormat = format => params => schema({ type: 'string', params, checks: Object.freeze([Object.freeze(formatCheck(format, params))]) });

function lazy(resolve, json = false) {
  let inner;
  return schema({ type: 'lazy', json, getter: () => inner ??= resolve() });
}

const json = () => {
  const node = lazy(() => union([string(), number(), boolean(), nullType(), array(node), record(string(), node)]), true);
  return node;
};

export const z = Object.freeze({
  string, number, boolean, unknown, any: primitive('any'), never, null: nullType,
  array, object, strictObject: (shape, params) => objectWithCatchall(shape, never(), params),
  looseObject: (shape, params) => objectWithCatchall(shape, unknown(), params),
  enum: enumType, literal, tuple, record, partialRecord, union, discriminatedUnion, intersection,
  preprocess, custom, lazy, json, uuid: stringFormat('uuid'), url: stringFormat('url'),
  iso: Object.freeze({ date: stringFormat('date'), datetime: stringFormat('datetime') }),
  coerce: Object.freeze({
    number: params => schema({ type: 'number', params, coerce: true }),
    string: params => schema({ type: 'string', params, coerce: true }),
  }),
  ZodIssueCode: Object.freeze(Object.fromEntries([
    'invalid_type', 'too_big', 'too_small', 'invalid_format', 'not_multiple_of', 'unrecognized_keys',
    'invalid_union', 'invalid_key', 'invalid_element', 'invalid_value', 'custom',
  ].map(code => [code, code]))),
  NEVER, ZodError, xor,
});
