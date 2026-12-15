import { expect, it } from 'vitest';
import { guardCorpus, parseGuardSource, walkBabelAst } from '../../../../scripts/lib/guardCorpus.js';

const transports = new Set(['request', 'rawFetch']);
// These wrappers accept already-built routes. Their API-module call sites are
// checked separately, including the route callback passed to the film factory.
const routeInputs = new Set(['fetchByIds', 'createBlenderFilmApi']);
const apiMethods = new Set(['get', 'post', 'put', 'patch', 'delete']);
const functions = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);

function unsafeInterpolations(ast, file) {
  const bindings = [];
  const scopes = [];
  const calls = [];
  walkBabelAst(ast, node => {
    if (functions.has(node.type) || node.type === 'BlockStatement' || node.type === 'Program') scopes.push(node);
    if (node.type === 'VariableDeclaration' && node.kind === 'const') {
      for (const { id, init } of node.declarations) {
        if (id.type === 'Identifier') bindings.push([id, init]);
      }
    }
    if (node.type === 'FunctionDeclaration') bindings.push([node.id, node]);
    if (node.type === 'CallExpression' && ((transports.has(node.callee.name) || routeInputs.has(node.callee.name))
      || (node.callee.object?.name === 'api' && apiMethods.has(node.callee.property?.name)))) {
      calls.push(node);
    }
  });

  // Resolve local URL fragments through their closest enclosing declaration.
  const contains = (scope, node) => scope.start <= node.start && scope.end >= node.end;
  const lookup = (name, from) => bindings.findLast(([id]) => id.name === name
    && contains(scopes.findLast(scope => contains(scope, id) && scope.id !== id), from))?.[1];

  function check(node, interpolated = false, seen = new Set(), parameters = new Map()) {
    if (!node) return [];
    if (seen.has(node)) return interpolated ? [node] : [];
    const visit = (child, inside = interpolated, args = parameters) =>
      check(child, inside, new Set([...seen, node]), args);
    switch (node.type) {
      case 'TemplateLiteral':
        return node.expressions.flatMap(expression => visit(expression, true));
      case 'ConditionalExpression':
        return [...visit(node.consequent), ...visit(node.alternate)];
      case 'LogicalExpression':
        return [...(node.operator === '&&' ? [] : visit(node.left)), ...visit(node.right)];
      case 'BinaryExpression':
        if (node.operator === '+') return [...visit(node.left, true), ...visit(node.right, true)];
        break;
      case 'StringLiteral':
      case 'NumericLiteral':
        return [];
      case 'Identifier': {
        if (node.name === 'API_BASE') return [];
        const scope = scopes.findLast(scope => contains(scope, node) && scope.params?.some(param =>
          (param.type === 'AssignmentPattern' ? param.left : param).name === node.name));
        if (scope) {
          const param = scope.params.find(item => (item.type === 'AssignmentPattern' ? item.left : item).name === node.name);
          const arg = parameters.get(param);
          if (arg) return visit(arg);
        }
        // The batch helper receives a complete route from its callers.
        if (file === 'apiBatch.js' && node.name === 'path') return [];
        const init = lookup(node.name, node);
        if (init) return visit(init);
        break;
      }
      case 'NewExpression':
        if (node.callee.name === 'URLSearchParams') return [];
        break;
      case 'CallExpression': {
        const { callee } = node;
        const helper = lookup(callee.name, node);
        if (['encodeURIComponent', 'queryString'].includes(callee.name) || helper?.name === 'encodeURIComponent') return [];
        if (file === 'apiBlenderFilm.js' && callee.name === 'pathOf') return [];
        if (callee.property?.name === 'toString' && node.arguments.length === 0) return visit(callee.object);
        // Wildcard subpaths preserve separators after encoding each segment.
        const map = callee.object;
        if (callee.property?.name === 'join' && node.arguments[0]?.value === '/'
          && map?.callee?.property?.name === 'map' && map.arguments[0]?.name === 'encodeURIComponent'
          && map.callee.object?.callee?.property?.name === 'split' && map.callee.object.arguments[0]?.value === '/') return [];
        if (functions.has(helper?.type)) {
          const args = new Map(parameters);
          helper.params.forEach((param, index) => args.set(param,
            node.arguments[index] ?? (param.type === 'AssignmentPattern' ? param.right : undefined)));
          return checkReturn(helper, child => visit(child, interpolated, args));
        }
        break;
      }
      default:
        break;
    }
    return interpolated ? [node] : [];
  }

  function checkReturn(helper, visit) {
    if (helper.body.type !== 'BlockStatement') return visit(helper.body);
    const violations = [];
    walkBabelAst(helper.body, child => {
      if (functions.has(child.type)) return false;
      if (child.type === 'ReturnStatement') violations.push(...visit(child.argument));
    });
    return violations;
  }

  return [...new Set(calls.flatMap(call => {
    const [url] = call.arguments;
    return call.callee.name === 'createBlenderFilmApi' && functions.has(url?.type)
      ? checkReturn(url, expression => check(expression))
      : check(url);
  }))];
}

it.each([
  'request(`/foo/${id}`)',
  'rawFetch(\n`/foo${filter ? `?q=${filter}` : ""}`, { silent: true })',
  'const route = (id) => `/foo/${id}`; request(route(id))',
  'const route = `/foo/${id}`; api.get(route)',
  "request('/foo/' + id)",
  'request(`/foo?${query}`)',
])('flags raw interpolation in %s', source => {
  expect(unsafeInterpolations(parseGuardSource(source))).toHaveLength(1);
});

it('accepts encoded segments, serialized query parameters and dynamic request bodies', () => {
  const source = 'const base = (id) => `/foo/${encodeURIComponent(id)}`;'
    + 'request(`${base(id)}?${new URLSearchParams({ q })}`, { body: `value=${value}` })';
  expect(unsafeInterpolations(parseGuardSource(source))).toEqual([]);
});

it('encodes interpolated path segments and query values in client API URLs', () => {
  const corpus = guardCorpus();
  const files = corpus.workingTree(['client/src/services'])
    .filter(file => /\/services\/api[^/]*\.js$/.test(file) && !file.endsWith('.test.js'));
  expect(files).toContain('client/src/services/apiCore.js');
  const violations = files.flatMap(file => {
    const source = corpus.read(file);
    return unsafeInterpolations(corpus.parseAst(file), file.split('/').at(-1)).map(node => {
      const line = source.slice(0, node.start).split('\n').length;
      return `${file}:${line}: ${source.slice(node.start, node.end)}`;
    });
  });
  expect(violations).toEqual([]);
});
