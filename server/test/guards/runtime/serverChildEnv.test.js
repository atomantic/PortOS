import { expect, it } from 'vitest';
import { guardCorpus, parseGuardSource, walkBabelAst } from '../../../../scripts/lib/guardCorpus.js';
import { collectServerSources, readServerSource } from '../../guardSources.js';

const CHILD_CALLS = new Set([
  'spawn', 'spawnSync', 'spawnImpl', 'fork', 'exec', 'execSync', 'execAsync',
  'execFile', 'execFileSync', 'execFileAsync', 'safeChildProcessOptions',
  'bufferedSpawn', 'bufferedSpawnOrThrow', 'runStreamingCommand', 'runCliBounded',
  'spawnDetached', 'spawnDetachedWithReservation', 'startGit', 'execGit', 'execGitSafe',
  'commandOutput', 'execGh', 'execGlab', 'runGitHubCli', 'runFfmpegProcess',
  'runInstallSteps', 'runGenerateSubprocess', 'execPm2', 'spawnPm2', 'runPm2Command',
]);

const name = (node) => node?.name ?? node?.value ?? node?.property?.name;
const rawProcessEnv = (node) => (
  node?.type === 'MemberExpression' && node.object.name === 'process' && name(node.property) === 'env'
);

const isFunction = (node) => ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node?.type);

/** What a function returns itself, not what the functions nested in it return. */
function returnedValues(fn) {
  if (fn.body.type !== 'BlockStatement') return [fn.body];
  const values = [];
  walkBabelAst(fn.body, (node) => {
    if (node.params) return false;
    if (node.type === 'ReturnStatement' && node.argument) values.push(node.argument);
  });
  return values;
}

const RAW_ENV_EXCEPTIONS = new Map([
  // This supervisor receives the scanner's already projected env over its own launch boundary.
  ['cos-runner/securityScanChild.js: withSpawnCwdEnv(process.env, cwd || process.cwd())', 'Forward the dedicated scanner launch environment.'],
  ['lib/detachedLauncher.js: { ...process.env, PORTOS_DATA_ROOT: PATHS.installRoot }', 'Start the fixed PortOS database transfer coordinator with its server configuration.'],
  ['services/autonomousJobs/execution.js: childEnv', 'Honor user-configured shell jobs that can invoke local tools and AI CLIs with ambient credentials.'],
  ['services/pm2.js: ecosystemEnv', 'Evaluate the local ecosystem with the configuration of the PortOS process it restarts.'],
  ['services/databaseMaintenanceCutover.js: env', 'Evaluate the local ecosystem with the same configuration as the replacement PortOS process.'],
]);

const TEST_SOURCE = /\.test[./]|\.testFixtures\./;
// Sidecars run beside the server under the same ambient environment, so their production sources are scanned too.
const SIDECAR_ROOTS = ['browser', 'autofixer'];

// Keys are server-relative for server/ and repo-relative for the sidecars.
function productionSources() {
  const server = collectServerSources()
    .filter((file) => !file.startsWith('test/') && !TEST_SOURCE.test(file))
    .map((file) => ({ key: file, source: readServerSource(file) }));
  const sidecars = guardCorpus().tracked(SIDECAR_ROOTS)
    .filter((file) => /\.m?js$/.test(file) && !file.split('/').includes('node_modules') && !TEST_SOURCE.test(file))
    .map((file) => ({ key: file, source: guardCorpus().read(file) }));
  return [...server, ...sidecars];
}

function rawChildEnvs(source) {
  const calls = [];
  const scopes = [];
  const bindings = new Map();
  const within = (node, scope) => node.start >= scope.start && node.end <= scope.end;
  const bind = (node, target, value) => {
    const values = bindings.get(target.name) ?? [];
    values.push({ scope: scopes.findLast(scope => within(node, scope)), value });
    bindings.set(target.name, values);
  };
  walkBabelAst(parseGuardSource(source), (node) => {
    // Bound before its own scope opens: the name belongs to the enclosing one.
    if (node.type === 'FunctionDeclaration' && node.id) bind(node, node.id, node);
    if (node.type === 'Program' || node.type === 'BlockStatement' || node.params) scopes.push(node);
    if (node.type === 'VariableDeclarator' && node.init) {
      // A rest element keeps every key the pattern did not name, so `{ TZ, ...env } = process.env` binds the whole environment.
      const targets = node.id.type === 'ObjectPattern'
        ? node.id.properties.filter(property => property.type === 'RestElement').map(property => property.argument)
        : [node.id];
      for (const target of targets.filter(id => id.type === 'Identifier')) bind(node, target, node.init);
    }
    // Parameter and destructuring defaults: `(env = process.env)`, `({ env = process.env } = {})`.
    if (node.type === 'AssignmentPattern' && node.left.type === 'Identifier') bind(node, node.left, node.right);
    if (node.type === 'CallExpression') calls.push(node);
  });

  // Follow local aliases, defaults and helpers. Leave caller-supplied parameters and
  // imported helpers to the corresponding helper's child call or options builder.
  // A function can be called above its definition, so only other values must precede their use.
  const resolve = (node) => {
    const visible = bindings.get(node.name)?.filter(({ scope, value }) => (
      within(node, scope) && (isFunction(value) || value.end < node.start)
    ));
    return visible?.sort((a, b) => a.scope.start - b.scope.start).at(-1)?.value;
  };

  // A child runner by name, or a local alias, default or function that ends in one.
  const runners = new Map();
  const isChildRunner = (node) => {
    if (!node) return false;
    if (CHILD_CALLS.has(name(node))) return true;
    if (node.type === 'Identifier') return isChildRunner(resolve(node));
    if (node.type === 'CallExpression') return name(node.callee) === 'promisify' && isChildRunner(node.arguments[0]);
    if (!isFunction(node)) return false;
    if (!runners.has(node)) {
      runners.set(node, false); // Ends recursion between functions that call each other.
      runners.set(node, calls.some(call => within(call, node.body) && isChildRunner(call.callee)));
    }
    return runners.get(node);
  };

  const evaluating = new Set();
  // `given` holds, by parameter name, whether the helper call under evaluation received a raw environment.
  const returnsRawEnvironment = (fn, args, given) => {
    if (evaluating.has(fn)) return false;
    const received = new Map(fn.params.flatMap((param, index) => {
      const target = param.type === 'AssignmentPattern' ? param.left : param;
      return target.type === 'Identifier' && args[index] ? [[target.name, isRawEnvironment(args[index], given)]] : [];
    }));
    evaluating.add(fn);
    const raw = returnedValues(fn).some(value => isRawEnvironment(value, received));
    evaluating.delete(fn);
    return raw;
  };

  const isRawEnvironment = (node, given = new Map()) => {
    if (rawProcessEnv(node)) return true;
    if (node?.type === 'Identifier') return given.get(node.name) ?? isRawEnvironment(resolve(node), given);
    if (node?.type === 'ObjectExpression') {
      return node.properties.some(property => property.type === 'SpreadElement' && isRawEnvironment(property.argument, given));
    }
    if (node?.type === 'LogicalExpression') return isRawEnvironment(node.left, given) || isRawEnvironment(node.right, given);
    if (node?.type === 'ConditionalExpression') return isRawEnvironment(node.consequent, given) || isRawEnvironment(node.alternate, given);
    if (node?.type === 'AwaitExpression') return isRawEnvironment(node.argument, given);
    if (node?.type !== 'CallExpression') return false;
    if (['withSpawnCwdEnv', 'applyOwnedTemp'].includes(name(node.callee))) return isRawEnvironment(node.arguments[0], given);
    const helper = node.callee.type === 'Identifier' ? resolve(node.callee) : node.callee;
    return isFunction(helper) && returnsRawEnvironment(helper, node.arguments, given);
  };

  const exposedEnvs = (node) => {
    if (node?.type === 'Identifier') return exposedEnvs(resolve(node));
    // A conditional spread such as `...(cond ? { env } : {})` or `...(cond && { env })` exposes its env.
    if (node?.type === 'ConditionalExpression') return [...exposedEnvs(node.consequent), ...exposedEnvs(node.alternate)];
    if (node?.type === 'LogicalExpression') return [...exposedEnvs(node.left), ...exposedEnvs(node.right)];
    if (node?.type !== 'ObjectExpression') return [];
    return node.properties.flatMap((property) => {
      if (property.type === 'SpreadElement') return exposedEnvs(property.argument);
      return name(property.key) === 'env' && isRawEnvironment(property.value) ? [property.value] : [];
    });
  };

  return [...new Set(calls.filter(call => isChildRunner(call.callee)).flatMap(call => call.arguments.flatMap(exposedEnvs)))].map((node) => ({
    line: source.slice(0, node.start).split('\n').length,
    expression: source.slice(node.start, node.end).replace(/\s+/g, ' '),
  }));
}

it('rejects raw process.env when passed to a child', () => {
  const source = [
    "spawn('tool', [], { env: process.env });",
    "execFile('tool', [], { env: { ...process['env'], LC_ALL: 'C' } });",
    "const env = { ...process.env, MODE: 'batch' };",
    "const options = { env };",
    "bufferedSpawn('tool', [], options);",
    "spawn('tool', [], { env: withSpawnCwdEnv(process.env, cwd) });",
    "spawn('tool', [], { env: withoutServerSecretsEnv(process.env) });",
    "spawn('tool', [], { env: { PGPASSWORD: process.env.PGPASSWORD } });",
    "lookup({ env: process.env });",
  ].join('\n');
  expect(rawChildEnvs(source).map(({ line }) => line)).toEqual([1, 2, 4, 6]);
});

it('binds the rest element of a destructured process.env', () => {
  const source = [
    "const { TZ: _processZone, ...env } = process.env;",
    "spawn('tool', [], { env });",
    "const { TZ: _scrubbedZone, ...scrubbed } = withoutServerSecretsEnv();",
    "spawn('tool', [], { env: scrubbed });",
  ].join('\n');
  expect(rawChildEnvs(source)).toEqual([{ line: 2, expression: 'env' }]);
});

it('rejects a raw environment threaded through applyOwnedTemp inside a conditional spread', () => {
  const source = [
    "spawn(browser, args, safeChildProcessOptions({ ...(temp ? { env: applyOwnedTemp(process.env, temp) } : {}) }));",
    "spawn(browser, args, safeChildProcessOptions({ ...(temp ? { env: applyOwnedTemp(withoutServerSecretsEnv(), temp) } : {}) }));",
  ].join('\n');
  expect(rawChildEnvs(source)).toEqual([{ line: 1, expression: 'applyOwnedTemp(process.env, temp)' }]);
});

it.each([
  ["runInstallSteps({ env: { ...process.env } });", '{ ...process.env }'],
  ["runGenerateSubprocess({ command, env: process.env });", 'process.env'],
  ["const execute = promisify(execFile); execute('tool', [], { env: { ...process.env } });", '{ ...process.env }'],
  ["const execute = util.promisify(exec); execute('tool', { env: process.env });", 'process.env'],
  ["commandOutput('tool', [], { env: { ...process.env } });", '{ ...process.env }'],
  ["execGh(['api'], 1000, { env: { ...process.env, GH_HOST: 'github.com' } });", "{ ...process.env, GH_HOST: 'github.com' }"],
  ["execGlab(['api'], cwd, 1000, { env: process.env });", 'process.env'],
  ["runGitHubCli(['api'], 1000, { env: { ...process.env } });", '{ ...process.env }'],
])('rejects raw child environments in %s', (source, expression) => {
  expect(rawChildEnvs(source)).toEqual([{ line: 1, expression }]);
});

it.each([
  ["spawn('tool', [], { ...(process.env.DEBUG && { env: process.env }) });", 'process.env'],
  ["const env = flag ? { ...process.env } : undefined; spawn('tool', [], { shell: false, ...(env && { env }) });", 'env'],
  ["spawn('tool', [], { ...(flag ? { env: process.env } : {}) });", 'process.env'],
  ["function run(cmd, env = process.env) { return execFile(cmd, [], { env }); }", 'env'],
  ["const run = ({ env = process.env } = {}) => spawn('tool', [], { env: { ...env } });", '{ ...env }'],
])('rejects a conditional or defaulted raw environment in %s', (source, expression) => {
  expect(rawChildEnvs(source)).toEqual([{ line: 1, expression }]);
});

it.each([
  ["const probe = ({ run = (...args) => execFileSync(...args) } = {}) => run('ps', [], { env: { ...process.env, LC_ALL: 'C' } });", "{ ...process.env, LC_ALL: 'C' }"],
  ["const probeAsync = promisify(execFile); async function read({ run = probeAsync } = {}) { const options = { env: { ...process.env } }; return run('ps', [], options); }", '{ ...process.env }'],
  ["function report(file, args, options) { return execFile(file, args, { ...options, timeout: 1 }); } report('tool', [], { env: { ...process.env } });", '{ ...process.env }'],
])('rejects a raw environment passed to an injected or wrapped runner in %s', (source, expression) => {
  expect(rawChildEnvs(source)).toEqual([{ line: 1, expression }]);
});

it.each([
  ["const childEnv = () => { const env = { ...process.env }; delete env.TOKEN; return env; }; spawn('gh', [], { env: childEnv() });", 'childEnv()'],
  ["spawn('gh', [], { env: childEnv() }); function childEnv() { return { ...process.env, MODE: 'batch' }; }", 'childEnv()'],
  ["async function childEnv() { return { ...process.env }; } spawn('gh', [], { env: await childEnv() });", 'await childEnv()'],
  ["const inner = () => process.env; const outer = () => ({ ...inner() }); spawn('gh', [], { env: outer() });", 'outer()'],
  ["function clean(env) { const copy = { ...env }; delete copy.watch; return copy; } spawn('pm2', [], { env: clean(options.env || process.env) });", 'clean(options.env || process.env)'],
  ["execPm2(['save'], { env: { ...process.env } });", '{ ...process.env }'],
])('rejects a raw environment returned by a local helper in %s', (source, expression) => {
  expect(rawChildEnvs(source)).toEqual([{ line: 1, expression }]);
});

it.each([
  "const childEnv = () => ({ ...withoutServerSecretsEnv(), MODE: 'batch' }); spawn('gh', [], { env: childEnv() });",
  "function clean(env = process.env) { return { ...env }; } spawn('pm2', [], { env: clean(withoutServerSecretsEnv()) });",
  "const childEnv = () => { const names = list.map(() => { return process.env; }); return { NAMES: names.length }; }; spawn('gh', [], { env: childEnv() });",
  "const read = ({ run = lookup } = {}) => run('ps', [], { env: process.env });",
  "function again(env) { return again(env); } spawn('gh', [], { env: again(options.env) });",
])('accepts %s', (source) => {
  expect(rawChildEnvs(source)).toEqual([]);
});

it('requires subprocesses to use the scrubbed default or a purpose-built environment', () => {
  const offenders = productionSources().flatMap(({ key, source }) => {
    if (!/\bprocess\s*(?:\.\s*env|\[\s*['"]env['"]\s*\])/.test(source)) return [];
    return rawChildEnvs(source)
      .filter(({ expression }) => !RAW_ENV_EXCEPTIONS.has(`${key}: ${expression}`))
      .map(({ line, expression }) => `${key}:${line} ${expression}`);
  });
  expect(offenders, 'Remove ambient server secrets before supplying a child environment').toEqual([]);
});
