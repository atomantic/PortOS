/** Non-executing inspection for a single, explicitly supported managed web process's private bind. */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const parse = (source, typescript = false) => require('@babel/parser').parse(source, {
  sourceType: 'unambiguous', ...(typescript ? { plugins: ['typescript'] } : {}),
}).program;
const key = node => node?.type === 'Identifier' ? node.name : node?.type === 'StringLiteral' ? node.value : null;
const fields = node => {
  if (node?.type !== 'ObjectExpression') throw new Error('Nonliteral configuration');
  const result = new Map();
  for (const prop of node.properties) {
    const name = !prop.computed && prop.type === 'ObjectProperty' ? key(prop.key) : null;
    if (!name || result.has(name)) throw new Error('Ambiguous configuration');
    result.set(name, prop.value);
  }
  return result;
};
const string = node => node?.type === 'StringLiteral' ? node.value : null;
const member = (node, name) => node?.type === 'MemberExpression' && !node.computed && key(node.property) === name;
const envVar = (node, name) => member(node, name) && member(node.object, 'env') && node.object.object?.name === 'process';
const hostExpr = node => node?.type === 'LogicalExpression' && ['||', '??'].includes(node.operator)
  && envVar(node.left, 'HOST') && ['127.0.0.1', 'localhost'].includes(string(node.right));

/** Literal, single-process ecosystem only. Never load or execute repository configuration. */
export function inspectPrivateEcosystem(source) {
  try {
    const statements = parse(source).body.filter(node => node.type !== 'EmptyStatement');
    const assignment = statements.length === 1 && statements[0].type === 'ExpressionStatement' && statements[0].expression;
    if (assignment?.type !== 'AssignmentExpression' || assignment.operator !== '='
      || !member(assignment.left, 'exports') || assignment.left.object?.name !== 'module') return null;
    const list = fields(assignment.right).get('apps');
    if (list?.type !== 'ArrayExpression' || list.elements.length !== 1) return null;
    const app = fields(list.elements[0]);
    const name = string(app.get('name'));
    const cwd = app.has('cwd') ? string(app.get('cwd')) : '.';
    const script = string(app.get('script'));
    if (app.has('instances') && app.get('instances')?.value !== 1) return null;
    if (app.has('exec_mode') && !['fork', 'fork_mode'].includes(string(app.get('exec_mode')))) return null;
    if (app.has('increment_var') || app.has('force')) return null;
    const argsNode = app.get('args');
    const args = argsNode?.type === 'ArrayExpression'
      ? argsNode.elements.map(string)
      : argsNode ? string(argsNode)?.trim().split(/\s+/).filter(Boolean) : [];
    if (!name || !cwd || !script || !args || args.some(token => typeof token !== 'string')) return null;
    // Explicit user/prod env or arbitrary interpreters can override HOST.
    // Preserve these settings and ask for manual inspection.
    if (app.has('interpreter') && !['none', 'node'].includes(string(app.get('interpreter')))) return null;
    if (app.has('node_args') || app.has('interpreter_args')) return null;
    let port = null;
    for (const [name, value] of app) {
      if (!/^env(?:_.+)?$/.test(name)) continue;
      const env = fields(value);
      if (env.has('HOST') || env.has('__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS') || env.has('NODE_OPTIONS') || env.has('PORTOS_DATA_ROOT')) return null;
      if (name === 'env' && env.has('PORT')) {
        const value = env.get('PORT');
        port = value.type === 'NumericLiteral' ? value.value : Number(string(value));
        if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
      }
    }
    return { name, cwd, script, args, port };
  } catch { return null; }
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (node.type) visit(node);
  for (const [name, value] of Object.entries(node)) {
    if (['loc', 'extra', 'comments', 'tokens'].includes(name)) continue;
    if (Array.isArray(value)) value.forEach(child => walk(child, visit));
    else if (value && typeof value === 'object') walk(value, visit);
  }
}

/** Recognize exactly one explicit listen call using a const HOST env fallback. */
const portEnvExpr = node => envVar(node, 'PORT') || (node?.type === 'CallExpression'
  && ['Number', 'parseInt'].includes(node.callee?.name) && envVar(node.arguments[0], 'PORT'));
const portExpr = node => portEnvExpr(node) || (node?.type === 'LogicalExpression'
  && ['||', '??'].includes(node.operator) && portEnvExpr(node.left) && node.right?.type === 'NumericLiteral');

export function nodeSupportsPrivateHost(source, envPort, intendedPort) {
  try {
    const program = parse(source);
    // Require concrete HTTP-server construction, not an opaque TLS/TCP listener.
    const httpModules = new Set();
    const factories = new Set();
    const serverNames = new Set();
    const isHttp = value => ['http', 'node:http'].includes(value);
    const factoryCall = node => node?.type === 'CallExpression' && (factories.has(node.callee?.name)
      || member(node.callee, 'createServer') && httpModules.has(node.callee.object?.name));
    const hostNames = new Set();
    const portNames = new Set();
    for (const statement of program.body) {
      if (statement.type === 'ImportDeclaration' && isHttp(statement.source.value)) {
        for (const spec of statement.specifiers) {
          if (spec.type === 'ImportSpecifier' && spec.imported.name === 'createServer') factories.add(spec.local.name);
          if (['ImportDefaultSpecifier', 'ImportNamespaceSpecifier'].includes(spec.type)) httpModules.add(spec.local.name);
        }
      }
      if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue;
      for (const declaration of statement.declarations) {
        if (declaration.id.type !== 'Identifier') continue;
        if (hostExpr(declaration.init)) hostNames.add(declaration.id.name);
        if (portExpr(declaration.init)) portNames.add(declaration.id.name);
        const value = declaration.init;
        if (value?.type === 'CallExpression' && value.callee.name === 'require' && value.arguments.length === 1 && isHttp(string(value.arguments[0]))) httpModules.add(declaration.id.name);
        if (factoryCall(value)) serverNames.add(declaration.id.name);
      }
    }
    const listeners = [];
    let hostMutation = false;
    walk(program, node => {
      if (node.type === 'CallExpression' && member(node.callee, 'listen')) listeners.push(node);
      if (node.type === 'AssignmentExpression' && (envVar(node.left, 'HOST') || envVar(node.left, 'PORT') || hostNames.has(node.left?.name) || portNames.has(node.left?.name))) hostMutation = true;
    });
    // A name match inside a nested scope is not a binding proof. Only the
    // ordinary top-level direct listen expression is supported.
    const listener = listeners[0];
    if (!program.body.some(statement => statement.type === 'ExpressionStatement' && statement.expression === listener)) return false;
    const portArgument = listener.arguments[0];
    const explicitPort = portArgument?.type === 'NumericLiteral' && portArgument.value === intendedPort;
    const envPortMatches = envPort === intendedPort && (portNames.has(portArgument?.name) || portExpr(portArgument));
    return (explicitPort || envPortMatches) && !hostMutation && listeners.length === 1 && (serverNames.has(listeners[0].callee.object?.name) || factoryCall(listeners[0].callee.object)) && (hostNames.has(listeners[0].arguments[1]?.name) || hostExpr(listeners[0].arguments[1]));
  } catch { return false; }
}

/** Vite supports HOST only when the app actually maps it into server.host.
 * Reject dynamic config and allow-all guards; do not edit or execute them. */
export function viteSupportsPrivateHost(source, typescript = false, envPort, intendedPort) {
  try {
    const statements = parse(source, typescript).body.filter(node => node.type !== 'EmptyStatement');
    if (statements.some(node => !['ImportDeclaration', 'ExportDefaultDeclaration'].includes(node.type))) return false;
    const exported = statements.find(node => node.type === 'ExportDefaultDeclaration')?.declaration;
    let config = exported;
    if (exported?.type === 'CallExpression' && exported.callee?.name === 'defineConfig' && exported.arguments.length === 1) {
      const viteImport = statements.some(node => node.type === 'ImportDeclaration' && node.source.value === 'vite'
        && node.specifiers.some(spec => spec.type === 'ImportSpecifier' && spec.imported.name === 'defineConfig' && spec.local.name === 'defineConfig'));
      if (!viteImport) return false;
      config = exported.arguments[0];
    }
    const configFields = fields(config);
    if (configFields.has('plugins')) return false;
    const server = fields(configFields.get('server'));
    const allowed = server.get('allowedHosts');
    if (allowed && !(allowed.type === 'ArrayExpression' && allowed.elements.every(element => string(element) !== null))) return false;
    if (['https', 'proxy', 'fs', 'middlewareMode'].some(field => server.has(field))) return false;
    const port = server.get('port');
    const matchingPort = port?.type === 'NumericLiteral' && port.value === intendedPort
      || envPort === intendedPort && portExpr(port);
    return hostExpr(server.get('host')) && matchingPort && server.get('strictPort')?.value === true;
  } catch { return false; }
}

export function privateLauncher(command, args, packageJson) {
  if (command === 'node' && args.length === 1 && /\.(?:js|cjs|mjs)$/.test(args[0])) return { kind: 'node', file: args[0] };
  if (/\.(?:js|cjs|mjs)$/.test(command) && args.length === 0) return { kind: 'node', file: command };
  if (command === 'vite' && args.length === 0) return { kind: 'vite' };
  if (command === 'npm' && (args.length === 1 && args[0] === 'start' || args.length === 2 && args[0] === 'run')) {
    const name = args.at(-1);
    if (!/^[a-zA-Z0-9:_-]+$/.test(name) || packageJson?.scripts?.['pre' + name] || packageJson?.scripts?.['post' + name]) return null;
    const script = packageJson?.scripts?.[name];
    if (typeof script !== 'string' || /[;&|$\x60<>()]/.test(script)) return null;
    const [next, ...tokens] = script.trim().split(/\s+/);
    if (!['node', 'vite'].includes(next)) return null;
    return privateLauncher(next, tokens, null);
  }
  return null;
}
