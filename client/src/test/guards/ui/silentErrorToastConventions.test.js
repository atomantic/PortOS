import { join } from 'node:path';
import { trackedSourceFiles } from '../../trackedFiles.js';
import { parseSync } from 'vite';
import { describe, expect, it } from 'vitest';
import { guardCorpus, REPO_ROOT, walkBabelAst as walkAst } from '../../../../../scripts/lib/guardCorpus.js';

const isFunction = ({ type }) => /Function(?:Expression|Declaration)$|Method$/.test(type);
const isMember = (node, name) => node?.type === 'MemberExpression' && !node.computed
  && node.property.name === name;

const isNullish = (node) => (node?.type === 'Literal' && (node.value === null || node.value === false))
  || (node?.type === 'Identifier' && node.name === 'undefined')
  || (node?.type === 'UnaryExpression' && node.operator === 'void');

// Shapes 1: a catch that returns null / false / undefined (or nothing) swallows the server's reason.
function swallowsError(handler) {
  if (!handler || !isFunction(handler)) return false;
  const { body } = handler;
  if (body.type !== 'BlockStatement') return isNullish(body);
  if (body.body.length === 0) return true;
  if (body.body.length !== 1 || body.body[0].type !== 'ReturnStatement') return false;
  const { argument } = body.body[0];
  return argument === null || isNullish(argument);
}

const propName = (prop) => prop.type === 'Property' && !prop.computed && (prop.key.name ?? prop.key.value);

// Shape 2: a module-scope `const silent = { silent: true }` is still a silent call. Names are
// collected file-wide (not scope-resolved): a shadowing non-silent binding of the same name is
// not a pattern this codebase uses, and a false match only widens the toast check.
const hasSilentTrue = (object) => object.type === 'ObjectExpression' && object.properties.some((prop) =>
  propName(prop) === 'silent' && prop.value.type === 'Literal' && prop.value.value === true);

function silentConstants(ast) {
  const names = new Set();
  walkAst(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init
      && hasSilentTrue(node.init)) names.add(node.id.name);
  });
  return names;
}

const isSilentArg = (arg, silentNames) => hasSilentTrue(arg)
  || (arg.type === 'Identifier' && silentNames.has(arg.name));

const isCatchCall = (node) => node.type === 'CallExpression' && isMember(node.callee, 'catch');

function isSilentCatch(node, silentNames) {
  if (!isCatchCall(node) || !swallowsError(node.arguments[0])) return false;
  const request = node.callee.object;
  return request.type === 'CallExpression' && request.arguments.some((arg) => isSilentArg(arg, silentNames));
}

// Shape 3: `.catch(() => ({ ok: false, error: 'Setup check failed' }))` replaces the server's reason.
function isFixedString(node) {
  if (node?.type === 'Literal') return typeof node.value === 'string';
  if (node?.type !== 'TemplateLiteral') return false;
  let includesError = false;
  for (const expression of node.expressions) {
    walkAst(expression, (part) => {
      if (isErrorReference(part)) includesError = true;
    });
  }
  return !includesError;
}

function isErrorReference(part) {
  return (part.type === 'Identifier' && /^(?:err|error|reason|failure)(?:Message)?$/i.test(part.name))
    || (part.type === 'MemberExpression' && /^(?:message|error)$/.test(part.property.name ?? part.property.value));
}

function isFixedErrorObjectCatch(node) {
  if (!isCatchCall(node)) return false;
  const [handler] = node.arguments;
  if (!handler || !isFunction(handler)) return false;
  let result = handler.body;
  if (result.type === 'BlockStatement') {
    const last = result.body.at(-1);
    result = last?.type === 'ReturnStatement' ? last.argument : null;
  }
  while (result?.type === 'ParenthesizedExpression') result = result.expression;
  return result?.type === 'ObjectExpression' && result.properties.some((prop) =>
    /^(?:error|message)$/.test(propName(prop)) && isFixedString(prop.value));
}

function isFixedToast(node) {
  if (node.type !== 'CallExpression' || !isMember(node.callee, 'error')
    || node.callee.object.name !== 'toast') return false;
  return isFixedString(node.arguments[0]);
}

const lineAt = (source, offset) => source.slice(0, offset).split('\n').length;
const DOUBLE_TOAST_WINDOW = 4;

// Returns the source offsets of offending nodes. Per function body (nested functions excluded).
function violations(ast, source) {
  const hasToast = /toast\s*\.\s*error\b/.test(source);
  const silentNames = hasToast && source.includes('silent') ? silentConstants(ast) : new Set();
  const offsets = [];
  walkAst(ast, (node) => {
    if (isFixedErrorObjectCatch(node)) offsets.push(node.start);
    if (!hasToast || !isFunction(node)) return;
    let silentSwallow = false;
    const toasts = [];
    const loudSwallowLines = [];
    walkAst(node.body, (inner) => {
      if (isFunction(inner)) return false;
      if (isSilentCatch(inner, silentNames)) silentSwallow = true;
      else if (isCatchCall(inner) && swallowsError(inner.arguments[0])) loudSwallowLines.push(lineAt(source, inner.end));
      if (isFixedToast(inner)) toasts.push(inner.start);
    });
    // Shapes 1 and 2: a silent request swallowed here, so a fixed toast replaces the server's reason.
    if (silentSwallow) offsets.push(...toasts);
    // Shape 4: the request already toasted its own error; a fixed toast right after doubles it.
    for (const from of loudSwallowLines) {
      for (const toastAt of toasts) {
        const line = lineAt(source, toastAt);
        if (line >= from && line <= from + DOUBLE_TOAST_WINDOW) offsets.push(toastAt);
      }
    }
  });
  return [...new Set(offsets)];
}

describe('silent request error toasts', () => {
  const reported = (source) => {
    const { program, errors } = parseSync('fixture.jsx', source);
    expect(errors).toEqual([]);
    return violations(program, source).map((offset) => lineAt(source, offset));
  };

  it('reports fixed error messages in the function that swallowed the request error', () => {
    expect(reported(`
async function broken(id) {
  const first = await request(id, { silent: true }).catch(() => null);
  if (!first) toast.error('Could not update');
  toast.error(\`Could not update \${id}\`);
}
const alsoBroken = async () => {
  await request({ silent: true }).catch(() => {});
  toast.error(\`Could not update\`);
};
const withDetails = async (error) => {
  await request({ silent: true }).catch(() => null);
  toast.error(\`Could not update: \${error.message}\`);
};
function enclosing() {
  const read = () => request({ silent: true }).catch(() => null);
  toast.error('Unrelated validation');
}
`)).toEqual([4, 5, 9]);
  });

  // Each shape: the bad sample is reported, the fixed sample is not (bypass probe).
  it.each([
    ['catch returning false', 'request(u, { silent: true }).catch(() => false);\ntoast.error("Failed");',
      'request(u, { silent: true }).catch((err) => { toast.error(`Failed: ${err.message}`); });'],
    ['catch returning undefined', 'request(u, { silent: true }).catch(() => undefined);\ntoast.error("Failed");',
      'request(u, { silent: true }).catch((err) => { toast.error(`Failed: ${err.message}`); });'],
    ['catch with a bare return', 'request(u, { silent: true }).catch(() => { return; });\ntoast.error("Failed");',
      'request(u, { silent: true }).catch((err) => { toast.error(`Failed: ${err.message}`); });'],
    ['silent shared constant', 'const quiet = { silent: true };\nrequest(u, quiet).catch(() => null);\ntoast.error("Failed");',
      'const quiet = { silent: true };\nrequest(u, quiet).catch((err) => { toast.error(`Failed: ${err.message}`); });'],
    ['fixed error object from a catch', 'const r = await check().catch(() => ({ ok: false, error: "Setup check failed" }));',
      'const r = await check().catch((err) => ({ ok: false, error: err.message }));'],
    ['fixed error object from a catch block', 'const r = await check().catch(() => { return { ok: false, message: `Setup check failed` }; });',
      'const r = await check().catch((err) => { return { ok: false, message: err.message }; });'],
    ['request toasts and the caller toasts again', 'const r = await dismiss(id).catch(() => null);\nif (!r) toast.error("Failed to dismiss");',
      'const r = await dismiss(id).catch(() => null);\nif (!r) return;'],
  ])('flags %s and accepts the fixed shape', (_name, bad, good) => {
    expect(reported(`async function f(u) {\n${bad}\n}`)).not.toEqual([]);
    expect(reported(`async function f(u) {\n${good}\n}`)).toEqual([]);
  });

  it('does not pair a loud swallowed catch with a distant or unrelated toast', () => {
    expect(reported(`
async function f(u) {
  const r = await load(u).catch(() => null);
  setData(r);
  setA(1);
  setB(2);
  setC(3);
  setD(4);
  toast.error('Unrelated validation');
}
`)).toEqual([]);
  });

  it('preserves actionable errors across client actions', () => {
    const corpus = guardCorpus();
    const failures = [];
    for (const name of trackedSourceFiles(join(REPO_ROOT, 'client'))) {
      const path = `client/${name.replaceAll('\\', '/')}`;
      const source = corpus.read(path);
      // Every violation requires `.catch(...)` paired with either `toast.error(...)`
      // or a fixed-string `{ error: ..., message: ... }` property literal.
      if (!/\.\s*catch\b/.test(source)) continue;
      if (!/toast\s*\.\s*error\b/.test(source) && !/['"]?(?:error|message)['"]?\s*:/.test(source)) continue;
      const { program, errors } = parseSync(path, source);
      expect(errors, path).toEqual([]);
      for (const offset of violations(program, source)) {
        failures.push(`${path}:${source.slice(0, offset).split('\n').length}`);
      }
    }
    expect(failures, 'Let the request toast, or display the caught error message.').toEqual([]);
  });
});
