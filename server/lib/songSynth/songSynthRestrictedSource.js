/** Interpret the declarative Synth subset without executing source as JavaScript. */
import { parse } from '@babel/parser';
import { SYNTH_SAMPLE_RATE } from './songSynthSample.js';
import { SONG_SYNTH_API, SONG_SYNTH_LIMITS, SONG_SYNTH_MODULE_NAMES } from './songSynthLanguage.js';

const modules = new Set(SONG_SYNTH_MODULE_NAMES);
const baseCalls = new Set(['note', 'sound', 'chord', 'stack']);
const arithmetic = {
  '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b,
  '/': (a, b) => a / b, '%': (a, b) => a % b,
};

export const LOCAL_SYNTH_MAX_SECONDS = 90;
export const LOCAL_SYNTH_MAX_SOURCE_BYTES = 32 * 1024;
export const LOCAL_SYNTH_SAMPLE_RATE = SYNTH_SAMPLE_RATE;

function reject(node, message) {
  throw new Error(`Line ${node?.loc?.start?.line ?? 1}: ${message}`);
}

function numeric(node, value) {
  if (!Number.isFinite(value)) reject(node, 'Expected a finite number.');
  return value;
}

function keyOf(node) {
  const key = node.type === 'Identifier' ? node.name : ['StringLiteral', 'NumericLiteral'].includes(node.type) ? String(node.value) : null;
  if (key === null || key.startsWith('__') || key === 'constructor' || key === 'prototype') {
    reject(node, 'Unsupported Synth property.');
  }
  return key;
}

/** Compile restricted source to a raw score. The defaults are a sketch's limits; a DAW lane passes its own. */
export function compileRestrictedSongSynth(source, { maxSeconds = LOCAL_SYNTH_MAX_SECONDS, maxOperations = 4096 } = {}) {
  const { program } = parse(source, { sourceType: 'module' });
  if (program.directives.length) reject(program.directives[0], 'Directives are not supported.');
  const bindings = new Map(Object.entries(SONG_SYNTH_API).filter(([, value]) => typeof value !== 'function'));
  const callables = new Map([...baseCalls, 'song'].map(name => [name, name]));
  const receivers = new WeakSet(bindings.values());
  let operations = 0;

  function readExpression(node, depth = 0) {
    if (!node || depth > 64 || ++operations > maxOperations) reject(node, 'Synth source is too complex.');
    const nested = (child) => readExpression(child, depth + 1);
    switch (node.type) {
      case 'StringLiteral':
      case 'BooleanLiteral': return node.value;
      case 'NumericLiteral': return numeric(node, node.value);
      case 'NullLiteral': return null;
      case 'Identifier':
        if (!bindings.has(node.name)) reject(node, 'Unknown Synth name.');
        return bindings.get(node.name);
      case 'ArrayExpression': return node.elements.map(nested);
      case 'ObjectExpression': {
        const object = Object.create(null);
        for (const prop of node.properties) {
          if (prop.type !== 'ObjectProperty' || prop.computed) reject(prop, 'Use plain named properties.');
          const key = keyOf(prop.key);
          if (Object.hasOwn(object, key)) reject(prop, 'Duplicate Synth property.');
          object[key] = nested(prop.value);
        }
        return object;
      }
      case 'UnaryExpression': {
        if (node.operator !== '-' && node.operator !== '+') reject(node, 'Only numeric arithmetic is supported.');
        const value = numeric(node, nested(node.argument));
        return node.operator === '-' ? -value : value;
      }
      case 'BinaryExpression': {
        if (!Object.hasOwn(arithmetic, node.operator)) reject(node, 'Only numeric arithmetic is supported.');
        return numeric(node, arithmetic[node.operator](numeric(node, nested(node.left)), numeric(node, nested(node.right))));
      }
      case 'CallExpression': {
        const { callee } = node;
        let method;
        if (callee.type === 'Identifier' && baseCalls.has(callables.get(callee.name))) {
          method = SONG_SYNTH_API[callables.get(callee.name)];
        } else if (callee.type === 'MemberExpression' && !callee.computed) {
          const receiver = nested(callee.object);
          const key = keyOf(callee.property);
          if (!receivers.has(receiver) || !Object.hasOwn(receiver, key) || typeof receiver[key] !== 'function') {
            reject(callee, 'Only built-in part and signal methods are supported.');
          }
          method = receiver[key].bind(receiver);
        } else {
          reject(callee, 'Only built-in Synth calls are supported.');
        }
        const result = method(...node.arguments.map(nested));
        if (result?.__part?.length > SONG_SYNTH_LIMITS.layers) reject(node, 'Too many layers in a Synth part.');
        if (result && typeof result === 'object') receivers.add(result);
        return result;
      }
      default: reject(node, 'Unsupported Synth expression. Use literals, named parts or built-in calls.');
    }
  }

  for (const [index, node] of program.body.entries()) {
    if (node.type === 'ImportDeclaration' && modules.has(node.source.value) && index === 0) {
      for (const spec of node.specifiers) {
        if (spec.type !== 'ImportSpecifier' || !Object.hasOwn(SONG_SYNTH_API, spec.imported.name)) {
          reject(spec, 'Only named Synth imports are supported.');
        }
        const builtin = spec.imported.name;
        if (spec.local.name === builtin) continue;
        if (callables.has(spec.local.name) || bindings.has(spec.local.name)) reject(spec, 'Duplicate Synth name.');
        if (callables.has(builtin)) callables.set(spec.local.name, builtin);
        else bindings.set(spec.local.name, bindings.get(builtin));
      }
    } else if (node.type === 'VariableDeclaration' && node.kind === 'const') {
      for (const { id, init } of node.declarations) {
        if (id.type !== 'Identifier' || callables.has(id.name) || bindings.has(id.name)) reject(id, 'Use a unique const name.');
        bindings.set(id.name, readExpression(init));
      }
    } else if (node.type === 'ExportDefaultDeclaration' && index === program.body.length - 1) {
      const call = node.declaration;
      if (call.type !== 'CallExpression' || call.callee.type !== 'Identifier' || callables.get(call.callee.name) !== 'song' || call.arguments.length !== 2) {
        reject(node, 'The final statement must be export default song(settings, tracks).');
      }
      const [settings, tracks] = call.arguments.map(arg => readExpression(arg));
      // Reject an oversized song before the language expands its notes.
      const seconds = settings?.bars * (60 / settings?.bpm) * (settings?.beats ?? 4);
      if (seconds > maxSeconds) reject(node, `The song must be at most ${maxSeconds} seconds.`);
      return SONG_SYNTH_API.song(settings, tracks);
    } else {
      reject(node, 'Use an optional Synth import, const parts, and a final export default song(...).');
    }
  }
  reject(program, 'The final statement must be export default song(settings, tracks).');
}
